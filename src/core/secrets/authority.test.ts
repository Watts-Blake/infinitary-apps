import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { accessOf, evaluateRules, liveGrants, ProtectedAuthority, type Rule } from "./authority";
import { RootKeys, sha256 } from "./custody";

// Intent: INF-1085's saved settings (new policy Ask; Never overrides Ask, then
// Allow; every required secret evaluated) and INF-1105's protected rules: an
// agent-written, edited or rolled-back authority record grants nothing.
const DEPLOY = sha256("operation: /bin/sh scripts/deploy-staging.sh");
const MIGRATE = sha256("operation: /usr/bin/env node scripts/migrate.mjs");

describe("rule evaluation", () => {
  const rules: Rule[] = [
    { id: "allow-deploy", effect: "allow", secret: "staging-deploy", operation: DEPLOY },
    { id: "allow-db", effect: "allow", secret: "staging-db", operation: DEPLOY },
    { id: "ask-db-migrate", effect: "ask", secret: "staging-db", operation: MIGRATE },
    { id: "allow-db-migrate", effect: "allow", secret: "staging-db", operation: MIGRATE },
    { id: "never-prod", effect: "never", secret: "prod-deploy" },
    { id: "allow-prod", effect: "allow", secret: "prod-deploy", operation: DEPLOY },
  ];

  it("allows only when every secret has a matching Allow", () => {
    expect(evaluateRules(rules, ["staging-db", "staging-deploy"], DEPLOY)).toEqual({
      effect: "allow",
      matched: ["allow-db", "allow-deploy"],
    });
    expect(evaluateRules(rules, ["staging-deploy", "staging-api"], DEPLOY).effect).toBe("ask");
    expect(evaluateRules(rules, ["staging-deploy"], MIGRATE)).toEqual({
      effect: "ask",
      matched: [],
    });
  });

  it("puts Never before Ask and Ask before Allow", () => {
    expect(evaluateRules(rules, ["staging-deploy", "prod-deploy"], DEPLOY)).toEqual({
      effect: "never",
      matched: ["allow-deploy", "never-prod"],
    });
    expect(evaluateRules(rules, ["staging-db"], MIGRATE)).toEqual({
      effect: "ask",
      matched: ["ask-db-migrate"],
    });
  });

  // INF-7339's plan, piece 5: a run inside a task's working copy answers to
  // its project key and the folder-bound key a decision saved before named,
  // so an Ask saved on either one still outranks an Allow on the other.
  it("meets a rule naming any of a run's keys, Ask before Allow across them", () => {
    const PROJECT = sha256("operation: /bin/sh deploy-staging.sh in repo-website");
    const across: Rule[] = [
      { id: "allow-project", effect: "allow", secret: "staging-deploy", operation: PROJECT },
      { id: "ask-folder", effect: "ask", secret: "staging-deploy", operation: DEPLOY },
    ];
    expect(evaluateRules(across, ["staging-deploy"], [PROJECT, DEPLOY])).toEqual({
      effect: "ask",
      matched: ["ask-folder"],
    });
    expect(evaluateRules(across, ["staging-deploy"], [PROJECT])).toEqual({
      effect: "allow",
      matched: ["allow-project"],
    });
  });
});

async function owner(dir: string, custody = disposableCustody()) {
  const keys = await RootKeys.open(custody, { initialize: true, hasRecords: false });
  if (typeof keys === "string") throw new Error(keys);
  return { keys, custody, load: () => ProtectedAuthority.load(dir, keys, custody) };
}

async function loaded(load: () => ReturnType<typeof ProtectedAuthority.load>) {
  const authority = await load();
  if (typeof authority === "string") throw new Error(authority);
  return authority;
}

const allowDeploy: Rule = {
  id: "allow-deploy",
  effect: "allow",
  secret: "staging-deploy",
  operation: DEPLOY,
};

describe("protected authority record", () => {
  it("refuses an edited record, an older valid one and one written without a head", async () => {
    const dir = scratchDir("secrets-authority-");
    const { load } = await owner(dir);
    const authority = await loaded(load);
    expect(
      await authority.save(authority.proposal({ rules: [allowDeploy], devices: [] }).authority),
    ).toBe("stored");
    const file = join(dir, "authority.json");
    copyFileSync(file, `${file}.revision-1`);
    expect(await authority.save(authority.proposal({ rules: [], devices: [] }).authority)).toBe(
      "stored",
    );
    expect((await loaded(load)).evaluate(["staging-deploy"], DEPLOY).effect).toBe("ask");

    // Rolled back: a genuine earlier revision, put back by a same-user program.
    copyFileSync(`${file}.revision-1`, file);
    expect(await load()).toBe("tampered");

    // Edited: the current record with an Allow added and the old check left in place.
    const fresh = scratchDir("secrets-authority-");
    const second = await owner(fresh);
    await loaded(second.load);
    const record = JSON.parse(readFileSync(join(fresh, "authority.json"), "utf8"));
    record.authority.rules.push(allowDeploy);
    writeFileSync(join(fresh, "authority.json"), JSON.stringify(record));
    expect(await second.load()).toBe("tampered");

    // Written by an agent into an owner that never stored a head.
    const planted = scratchDir("secrets-authority-");
    writeFileSync(join(planted, "authority.json"), JSON.stringify(record));
    expect(await (await owner(planted)).load()).toBe("tampered");
  });

  it("refuses an Allow that names no operation", async () => {
    const dir = scratchDir("secrets-authority-");
    const authority = await loaded((await owner(dir)).load);
    const wildcard = { id: "allow-any", effect: "allow" as const, secret: "staging-deploy" };
    expect(
      await authority.save(authority.proposal({ rules: [wildcard], devices: [] }).authority),
    ).toBe("invalid");
  });

  it("finishes a save interrupted after its head moved, and drops one interrupted before", async () => {
    const dir = scratchDir("secrets-authority-");
    const { load, custody } = await owner(dir);
    const authority = await loaded(load);
    const file = join(dir, "authority.json");
    copyFileSync(file, `${file}.revision-0`);
    await authority.save(authority.proposal({ rules: [allowDeploy], devices: [] }).authority);
    // The head moved to revision 1; the rename to the current name never happened.
    renameSync(file, join(dir, "authority.next.json"));
    renameSync(`${file}.revision-0`, file);
    const resumed = await loaded(load);
    expect(resumed.authority.revision).toBe(1);
    expect(existsSync(join(dir, "authority.next.json"))).toBe(false);

    custody.state = "unavailable";
    expect(await resumed.save(resumed.proposal({ rules: [], devices: [] }).authority)).toBe(
      "unavailable",
    );
    custody.state = "open";
    expect((await loaded(load)).authority.revision).toBe(1);
    expect(existsSync(join(dir, "authority.next.json"))).toBe(false);
  });
});

// Intent: the captain's ask for a per-secret setting that makes the app always
// ask or always allow (INA-3's plan, "Program access"): Never and an explicit
// Ask still win, every secret in a run must pass, and a grant names one record.
describe("program access", () => {
  const RECORD = "a".repeat(64);
  const REPLACED = "b".repeat(64);
  const grant = { secret: "staging-deploy", revision: RECORD };
  const revisions = new Map([
    ["staging-deploy", RECORD],
    ["staging-db", RECORD],
  ]);

  async function opened(rules: Rule[], any = [grant]) {
    const authority = await loaded((await owner(scratchDir("secrets-authority-"))).load);
    expect(await authority.save(authority.proposal({ rules, devices: [], any }).authority)).toBe(
      "stored",
    );
    return authority;
  }

  it("allows a run no rule meets only for the record the grant names", async () => {
    const authority = await opened([]);
    expect(authority.evaluate(["staging-deploy"], DEPLOY, revisions)).toEqual({
      effect: "allow",
      matched: [],
      any: ["staging-deploy"],
    });
    expect(authority.evaluate(["staging-deploy"], DEPLOY).effect).toBe("ask");
    const replaced = new Map([["staging-deploy", REPLACED]]);
    expect(authority.evaluate(["staging-deploy"], DEPLOY, replaced).effect).toBe("ask");
  });

  it("keeps Never and an explicit Ask ahead of the grant, and needs every secret to pass", async () => {
    const authority = await opened([
      { id: "never-prod", effect: "never", secret: "staging-deploy", operation: MIGRATE },
      { id: "ask-deploy", effect: "ask", secret: "staging-deploy", operation: DEPLOY },
    ]);
    // Never is a refusal with nothing to approve; Ask offers an approval and delivers nothing yet.
    expect(authority.evaluate(["staging-deploy"], MIGRATE, revisions)).toEqual({
      effect: "never",
      matched: ["never-prod"],
    });
    expect(authority.evaluate(["staging-deploy"], DEPLOY, revisions)).toEqual({
      effect: "ask",
      matched: ["ask-deploy"],
    });
    const other = sha256("operation: another run");
    expect(authority.evaluate(["staging-deploy"], other, revisions).effect).toBe("allow");
    // staging-db has no grant, so the run asks even though staging-deploy is allowed.
    expect(authority.evaluate(["staging-deploy", "staging-db"], other, revisions)).toEqual({
      effect: "ask",
      matched: [],
    });
    // A Never on one secret outranks a grant on another and an ungranted third.
    const mixed = await opened([{ id: "never-db", effect: "never", secret: "staging-db" }]);
    expect(
      mixed.evaluate(["staging-deploy", "staging-db", "staging-web"], other, revisions),
    ).toEqual({ effect: "never", matched: ["never-db"] });
  });

  it("covers a computer that runs work only where the grant names it, all or listed", async () => {
    const BUILD = "work-mac-1";
    const STUDIO = "work-mac-2";
    const on = (computers: "all" | string[] | undefined) =>
      opened([], [{ ...grant, ...(computers ? { computers } : {}) }]);
    const asks = async (computers: "all" | string[] | undefined, at: string | undefined) =>
      (await on(computers)).evaluate(["staging-deploy"], DEPLOY, revisions, at).effect;
    expect(await asks(undefined, undefined)).toBe("allow");
    expect(await asks(undefined, BUILD)).toBe("ask");
    expect(await asks("all", BUILD)).toBe("allow");
    expect(await asks("all", undefined)).toBe("allow");
    expect(await asks([BUILD], BUILD)).toBe("allow");
    expect(await asks([BUILD], STUDIO)).toBe("ask");
    expect(await asks([BUILD], undefined)).toBe("allow");
    const replaced = new Map([["staging-deploy", REPLACED]]);
    expect((await on("all")).evaluate(["staging-deploy"], DEPLOY, replaced, BUILD).effect).toBe(
      "ask",
    );
  });

  it("refuses a grant whose computers are empty, repeated or not device ids", async () => {
    const authority = await loaded((await owner(scratchDir("secrets-authority-"))).load);
    for (const computers of [[], ["work-mac-1", "work-mac-1"], ["not a device id"]]) {
      const next = authority.proposal({
        rules: [],
        devices: [],
        any: [{ ...grant, computers }],
      }).authority;
      expect(await authority.save(next)).toBe("invalid");
    }
  });

  it("keeps a grant and a setting-marked Ask across a reload, and a later save keeps the grant", async () => {
    const dir = scratchDir("secrets-authority-");
    const { load } = await owner(dir);
    const authority = await loaded(load);
    const ask: Rule = { id: "ask-db", effect: "ask", secret: "staging-db", setting: true };
    await authority.save(authority.proposal({ rules: [ask], devices: [], any: [grant] }).authority);
    const next = authority.proposal({ rules: [ask], devices: [] }).authority;
    expect(next.any).toEqual([grant]);
    await authority.save(next);
    const again = await loaded(load);
    expect(again.authority.any).toEqual([grant]);
    expect(accessOf(again.authority, "staging-db", RECORD)).toBe("ask");
    expect(accessOf(again.authority, "staging-deploy", RECORD)).toBe("any");
    expect(accessOf(again.authority, "staging-deploy", REPLACED)).toBe("current");
    expect(again.asksEveryTime(["staging-db"])).toBe(true);
    expect(again.asksEveryTime(["staging-deploy"])).toBe(false);
  });

  it("refuses a grant that is malformed or repeated and a setting that is not a plain Ask", async () => {
    const authority = await loaded((await owner(scratchDir("secrets-authority-"))).load);
    const save = (rules: Rule[], any: { secret: string; revision: string }[]) =>
      authority.save(authority.proposal({ rules, devices: [], any }).authority);
    expect(await save([], [{ secret: "staging-deploy", revision: "short" }])).toBe("invalid");
    expect(await save([], [grant, grant])).toBe("invalid");
    expect(await save([{ ...allowDeploy, setting: true }], [])).toBe("invalid");
    expect(
      await save(
        [{ id: "ask-op", effect: "ask", secret: "staging-db", operation: DEPLOY, setting: true }],
        [],
      ),
    ).toBe("invalid");
  });

  it("drops a grant whose secret was replaced or forgotten", () => {
    const entries = [
      { ref: "staging-deploy", revision: REPLACED },
      { ref: "staging-db", revision: RECORD },
    ];
    expect(
      liveGrants(
        [grant, { secret: "staging-db", revision: RECORD }, { secret: "gone", revision: RECORD }],
        entries,
      ),
    ).toEqual([{ secret: "staging-db", revision: RECORD }]);
  });
});
