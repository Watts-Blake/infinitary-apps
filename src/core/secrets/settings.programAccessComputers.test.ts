import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import type { DeviceKind } from "@shared/devices";
import * as m from "@shared/i18n/messages.generated";
import { SECRETS_WORDS, type SecretComputers } from "@shared/secrets";
import { describe, expect, it, vi } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { SecretUsesThere } from "../helper/secretUses";
import { ProtectedSecrets } from "./protected";
import { SecretsSettings } from "./settings";
import { workComputerRoster } from "./wiring";

type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;

// Intent: Program access (docs/secrets.md): Allow any program can also cover the
// computers that run work, every one or a chosen few, and nothing else changes.
const TOKEN = "ghp_invented-computers-token";
const BUILD_MAC = { id: "work-mac-1", label: "Build Mac" };
const STUDIO_MAC = { id: "work-mac-2", label: "Studio Mac" };
const LATER_MAC = { id: "work-mac-3", label: "Later Mac" };
const VIEW_PHONE = { id: "a-phone", label: "A phone" };
const TASK = "deploy-task";

/** The real controller over disposable custody; the paired devices are the list it is lent, read through the production roster. */
function home() {
  const custody = disposableCustody();
  const dir = scratchDir("secrets-access-computers-");
  const cards: Raised[] = [];
  const devices: { id: string; name: string; kind: DeviceKind }[] = [
    { id: BUILD_MAC.id, name: BUILD_MAC.label, kind: "work" },
    { id: STUDIO_MAC.id, name: STUDIO_MAC.label, kind: "work" },
    { id: VIEW_PHONE.id, name: VIEW_PHONE.label, kind: "view" },
  ];
  const owners: ProtectedSecrets[] = [];
  const settings = new SecretsSettings({
    open: async (initialize) => {
      const owner = await ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        authentication: { available: async () => true, confirm: async () => true },
      });
      owners.push(owner);
      return owner;
    },
    raise: (card) => {
      cards.push(card);
    },
    withdraw: () => {},
    changed: () => {},
    taskTitle: () => "Deploy the site",
    workComputers: workComputerRoster({ list: () => devices }),
  });
  return { settings, cards, devices, owners };
}

/** A computer that runs work, reaching the home only through its two work requests. */
function workComputer(settings: SecretsSettings, computer: typeof BUILD_MAC) {
  const context = { task: TASK, computer };
  let calls = 0;
  return new SecretUsesThere({
    home: {
      list: async () => [],
      use: (input) => settings.elsewhere(context, structuredClone(input)),
      take: (request) => {
        calls += 1;
        return settings.take(context, request, `take-${calls}`);
      },
    },
    runsDir: scratchDir("secrets-access-computers-runs-"),
    environment: () => ({ PATH: "/usr/bin:/bin" }),
  });
}

async function program() {
  const cwd = await realpath(scratchDir("secrets-access-computers-task-"));
  const out = join(cwd, "received.txt");
  const script = join(cwd, "deploy.sh");
  await writeFile(script, `printf '%s\\n' "$DEPLOY_TOKEN" >> '${out}'\n`);
  return {
    use: (id: string, env: Record<string, string> = { DEPLOY_TOKEN: "deploy-token" }) => ({
      id,
      reason: "Deploy the site",
      cwd,
      argv: ["/bin/sh", script],
      env,
    }),
    lines: async () => (await readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean),
  };
}

async function setup() {
  const h = home();
  await h.settings.put({
    ref: "deploy-token",
    label: "Deploy token",
    value: TOKEN,
    expectedVersion: 0,
    expectedRevision: null,
    environment: "Production",
  });
  const choose = async (computers: SecretComputers | undefined) => {
    const row = (await h.settings.view()).entries[0];
    if (!row) throw new Error("No secret row.");
    const asked = (
      await h.settings.action({
        kind: "set-access",
        ref: row.ref,
        revision: row.revision,
        mode: "any",
        ...(computers ? { computers } : {}),
      })
    ).question;
    const pass = asked?.confirm.pass;
    if (!pass) return h.settings.view();
    return h.settings.action({ kind: "answer", pass });
  };
  return { ...h, choose, run: await program() };
}

describe("Allow any program on computers that run work", () => {
  it("covers every computer that runs work, including one added after, with no card", async () => {
    const h = await setup();
    const saved = await h.choose("all");
    expect(saved.entries[0]).toMatchObject({ access: "any", computers: "all" });
    const cards = h.cards.length;
    const build = h.run.use("all-build");
    const first = await workComputer(h.settings, BUILD_MAC).inject(build);
    expect(first.state).not.toBe("waiting");
    h.devices.push({ id: LATER_MAC.id, name: LATER_MAC.label, kind: "work" });
    const second = await workComputer(h.settings, LATER_MAC).inject(h.run.use("all-later"));
    expect(second.state).not.toBe("waiting");
    expect(h.cards).toHaveLength(cards);
    await vi.waitFor(async () => expect(await h.run.lines()).toEqual([TOKEN, TOKEN]));
    const history = (await h.settings.view()).history;
    expect(history.find((item) => item.computer === BUILD_MAC.label)).toMatchObject({
      anyProgram: true,
    });
  });

  it("covers a chosen computer and still asks on one left out", async () => {
    const h = await setup();
    await h.choose([BUILD_MAC.id]);
    const chosen = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("chosen"));
    expect(chosen.state).not.toBe("waiting");
    const left = await workComputer(h.settings, STUDIO_MAC).inject(h.run.use("left-out"));
    expect(left.state).toBe("waiting");
    expect(h.cards.at(-1)?.body).toContain(STUDIO_MAC.label);
    await vi.waitFor(async () => expect(await h.run.lines()).toEqual([TOKEN]));
    // The one left out never received it, even after the chosen one finished.
    expect(await h.run.lines()).toHaveLength(1);
  });

  it("keeps a grant for this computer alone off every computer that runs work", async () => {
    const h = await setup();
    await h.choose(undefined);
    const there = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("here-only"));
    expect(there.state).toBe("waiting");
    expect(await h.run.lines()).toEqual([]);
  });

  it("refuses a choice that names a computer that does not run work, and shows the list it chooses from", async () => {
    const h = await setup();
    expect((await h.settings.view()).workComputers).toEqual([BUILD_MAC, STUDIO_MAC]);
    const row = (await h.settings.view()).entries[0];
    if (!row) throw new Error("No secret row.");
    const refused = await h.settings.action({
      kind: "set-access",
      ref: row.ref,
      revision: row.revision,
      mode: "any",
      computers: [VIEW_PHONE.id],
    });
    expect(refused.message).toBe(SECRETS_WORDS.stale);
    expect(refused.question ?? null).toBeNull();
    expect((await h.settings.view()).entries[0]?.access).toBe("current");
  });

  it.each([
    ["every computer", "all" as const],
    ["a chosen computer", [BUILD_MAC.id]],
  ])(
    "drops the grant with its computers when the secret is replaced, for %s",
    async (_scope, computers) => {
      const h = await setup();
      await h.choose(computers);
      // The grant is recognised before the replacement: the chosen computer's program runs.
      const known = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("before-replace"));
      expect(known.state).not.toBe("waiting");
      await vi.waitFor(async () => expect(await h.run.lines()).toEqual([TOKEN]));
      const row = (await h.settings.view()).entries[0];
      if (!row) throw new Error("No secret row.");
      await h.settings.put({
        ref: row.ref,
        label: row.label,
        environment: "Production",
        value: "replacement-value",
        expectedVersion: row.version,
        expectedRevision: row.revision,
      });
      expect((await h.settings.view()).entries[0]).toMatchObject({ access: "current" });
      expect((await h.settings.view()).entries[0]?.computers).toBeUndefined();
      const there = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("replaced"));
      expect(there.state).toBe("waiting");
      expect(await h.run.lines()).toEqual([TOKEN]);
    },
  );

  it("a forgotten secret recreated under the same reference keeps neither the grant nor its computers", async () => {
    const h = await setup();
    await h.choose([BUILD_MAC.id]);
    // The grant is recognised before the secret goes: the chosen computer's program runs.
    const known = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("before-forget"));
    expect(known.state).not.toBe("waiting");
    await vi.waitFor(async () => expect(await h.run.lines()).toEqual([TOKEN]));
    const forgotten = await h.settings.action({ kind: "forget", ref: "deploy-token" });
    const pass = forgotten.question?.confirm.pass;
    if (pass) await h.settings.action({ kind: "answer", pass });
    expect((await h.settings.view()).entries).toEqual([]);
    // While the reference is absent, the same program receives nothing.
    const absent = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("while-absent"));
    expect(absent.state).toBe("unavailable");
    expect(await h.run.lines()).toEqual([TOKEN]);
    await h.settings.put({
      ref: "deploy-token",
      label: "Deploy token",
      value: "recreated-value",
      expectedVersion: 0,
      expectedRevision: null,
      environment: "Production",
    });
    expect((await h.settings.view()).entries[0]?.computers).toBeUndefined();
    const there = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("recreated"));
    expect(there.state).toBe("waiting");
    expect(await h.run.lines()).toEqual([TOKEN]);
  });

  it("says the computers in its question and saves them only after confirmation", async () => {
    const h = await setup();
    const row = (await h.settings.view()).entries[0];
    const owner = h.owners.at(-1);
    if (!row || !owner) throw new Error("No secret row.");
    // With the vault read already answered, a save made before confirmation reaches the
    // fresh-sign-in step through promise turns alone, all finished by the next event-loop turn.
    const entries = await owner.metadata();
    const confirm = ProtectedSecrets.prototype.confirmAuthority;
    const reads = vi.spyOn(ProtectedSecrets.prototype, "metadata").mockResolvedValue(entries);
    const confirmations = vi
      .spyOn(ProtectedSecrets.prototype, "confirmAuthority")
      .mockImplementation(function (this: ProtectedSecrets, ...args) {
        return confirm.apply(this, args);
      });
    try {
      const asked = (
        await h.settings.action({
          kind: "set-access",
          ref: row.ref,
          revision: row.revision,
          mode: "any",
          computers: "all",
        })
      ).question;
      expect(asked?.lines).toContain(
        m.settingsSecretsAccessLineAnyAll({ computer: m.placeThisComputer() }),
      );
      await new Promise((done) => setImmediate(done));
      expect(confirmations).not.toHaveBeenCalled();
      expect((await h.settings.view()).entries[0]?.access).toBe("current");
      if (!asked) throw new Error("No question.");
      await h.settings.action({ kind: "answer", pass: asked.confirm.pass });
      expect(confirmations).toHaveBeenCalledTimes(1);
      expect((await h.settings.view()).entries[0]).toMatchObject({
        access: "any",
        computers: "all",
      });
    } finally {
      reads.mockRestore();
      confirmations.mockRestore();
    }
  });

  // Intent: a run needs every secret to pass, and a saved Never must read as a
  // refusal while a secret with no grant reads as a prompt, on the work computer
  // as on this one.
  it("refuses a Never secret outright and only asks for an ungranted one, on a work computer", async () => {
    const h = await setup();
    await h.choose("all");
    for (const ref of ["other-token", "blocked-token"])
      await h.settings.put({
        ref,
        label: ref,
        value: "another-value",
        expectedVersion: 0,
        expectedRevision: null,
        environment: "Production",
      });
    const owner = h.owners.at(-1);
    const proposal = owner?.proposeAuthority({
      rules: [{ id: "never-blocked", effect: "never", secret: "blocked-token" }],
      devices: owner.authority()?.devices ?? [],
      ...(owner.authority()?.any ? { any: owner.authority()?.any } : {}),
    });
    if (!owner || !proposal) throw new Error("No authority.");
    const proof = await owner.confirmAuthority(proposal.digest, Date.now() + 300_000, "Save rule");
    expect(await owner.saveAuthority(proposal.authority, proof)).toBe("stored");
    const cards = h.cards.length;

    const refused = await workComputer(h.settings, BUILD_MAC).inject(
      h.run.use("never-run", { DEPLOY_TOKEN: "deploy-token", BLOCKED: "blocked-token" }),
    );
    expect(refused.state).toBe("denied");
    expect(h.cards).toHaveLength(cards);

    const asked = await workComputer(h.settings, BUILD_MAC).inject(
      h.run.use("ask-run", { DEPLOY_TOKEN: "deploy-token", OTHER: "other-token" }),
    );
    expect(asked.state).toBe("waiting");
    expect(h.cards).toHaveLength(cards + 1);
    expect(await h.run.lines()).toEqual([]);

    // An explicit Ask on the granted secret itself still prompts, and still delivers nothing.
    const current = owner.authority();
    const asking = owner.proposeAuthority({
      rules: [
        ...(current?.rules ?? []),
        { id: "ask-deploy", effect: "ask", secret: "deploy-token" },
      ],
      devices: current?.devices ?? [],
      ...(current?.any ? { any: current.any } : {}),
    });
    if (!asking) throw new Error("No authority.");
    const second = await owner.confirmAuthority(asking.digest, Date.now() + 300_000, "Save rule");
    expect(await owner.saveAuthority(asking.authority, second)).toBe("stored");
    const explicit = await workComputer(h.settings, BUILD_MAC).inject(h.run.use("explicit-ask"));
    expect(explicit.state).toBe("waiting");
    expect(h.cards).toHaveLength(cards + 2);
    expect(await h.run.lines()).toEqual([]);
  });
});
