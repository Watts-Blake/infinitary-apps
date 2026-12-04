import { randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import * as m from "@shared/i18n/messages.generated";
import type { SecretComputers } from "@shared/secrets";
import { describe, expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { model, placedWorldHooks, world } from "../../../tests/helpers/placedWorld";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { SecretUsesThere } from "../helper/secretUses";
import { ProtectedSecrets } from "../secrets/protected";
import { SecretsSettings } from "../secrets/settings";

type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;

// Intent: the captain's follow-up on PR #447, "allow always on certain or all
// computers", proved over the authenticated work route (INA-9's review of the
// proof): each computer below is a real paired computer whose requests reach
// the home as `inf:work:secret-use` and `inf:work:secret-take`, so its identity
// comes from the pairing, never from the test. The home's Secrets are the real
// controller over disposable custody; each program is a real /bin/sh run.
vi.setConfig({ testTimeout: 60_000 });
placedWorldHooks({ now: () => Date.now(), reset: () => {} });

const TOKEN = "ghp_invented-scope-token";
const OTHER = "ghp_invented-other-token";

type Paired = Awaited<ReturnType<typeof world>>;

/** The home's Secrets, with a confirmation that remembers what it was asked. */
function secretsHome() {
  const custody = disposableCustody();
  const dir = scratchDir("secrets-scope-home-");
  const cards: Raised[] = [];
  const reasons: string[] = [];
  const listed: { id: string; label: string }[] = [];
  let owner: ProtectedSecrets | undefined;
  const settings = new SecretsSettings({
    open: async (initialize) => {
      owner = await ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        authentication: {
          available: async () => true,
          confirm: async (reason) => {
            reasons.push(reason);
            return true;
          },
        },
      });
      return owner;
    },
    raise: (card) => {
      cards.push(card);
    },
    withdraw: () => {},
    changed: () => {},
    taskTitle: () => "Deploy the site",
    workComputers: () => listed,
  });
  const route = {
    forTask: () => ({
      list: async () => [],
      receipts: () => [],
      check: async () => ({ problem: "unavailable" as const }),
      inject: async (input: { id: string }) => ({
        request: input.id,
        state: "unavailable" as const,
      }),
      cancel: async () => undefined,
      status: () => undefined,
    }),
    elsewhere: (task: string) => ({
      use: (computer: { id: string; label: string }, input: never) =>
        settings.elsewhere({ task, computer }, structuredClone(input)),
      take: (computer: { id: string; label: string }, request: string, call: string) =>
        settings.take({ task, computer }, request, call),
      gone: () => {},
    }),
  };
  const put = (ref: string, value: string) =>
    settings.put({
      ref,
      label: ref,
      value,
      expectedVersion: 0,
      expectedRevision: null,
      environment: "Production",
    });
  const choose = async (computers: SecretComputers | undefined, ref = "deploy-token") => {
    const row = (await settings.view()).entries.find((one) => one.ref === ref);
    if (!row) throw new Error("No secret row.");
    const asked = (
      await settings.action({
        kind: "set-access",
        ref,
        revision: row.revision,
        mode: "any",
        ...(computers ? { computers } : {}),
      })
    ).question;
    if (!asked) throw new Error("No question.");
    await settings.action({ kind: "answer", pass: asked.confirm.pass });
    return asked;
  };
  const endAccess = async (ref = "deploy-token") => {
    const row = (await settings.view()).entries.find((one) => one.ref === ref);
    if (!row) throw new Error("No secret row.");
    const asked = (
      await settings.action({ kind: "set-access", ref, revision: row.revision, mode: "current" })
    ).question;
    if (!asked) throw new Error("No question.");
    await settings.action({ kind: "answer", pass: asked.confirm.pass });
  };
  const save = async (rules: { id: string; effect: "never" | "ask"; secret: string }[]) => {
    const current = owner?.authority();
    const proposal = owner?.proposeAuthority({
      rules: [...(current?.rules ?? []), ...rules],
      devices: current?.devices ?? [],
    });
    if (!owner || !proposal) throw new Error("No authority.");
    const proof = await owner.confirmAuthority(proposal.digest, Date.now() + 300_000, "Save rule");
    expect(await owner.saveAuthority(proposal.authority, proof)).toBe("stored");
  };
  return { settings, cards, reasons, listed, route, put, choose, endAccess, save };
}

/** A paired computer running one task, whose Secrets requests ride the work route. */
async function pair(name: string, route: ReturnType<typeof secretsHome>["route"]) {
  const at = await world(undefined, { taskChannel: await bundleAxiProcess(), secrets: route });
  const task = `t-${name}`;
  model([{ text: "Waiting." }]);
  await at.start(task);
  await vi.waitFor(() => expect(at.home().tasks.get(task)?.activity).toBe("idle"));
  expect(at.home().placed.takesSecretUses(at.deviceId)).toBe(true);
  return { at, task, label: `Computer ${name}` };
}

/** The computer's own Secrets command, asking the home through the paired work route. */
function recipient({ at, task }: { at: Paired; task: string }) {
  return new SecretUsesThere({
    home: {
      list: async () => [],
      use: (input) =>
        at.home().placed.answer(at.deviceId, "inf:work:secret-use", {
          task,
          callId: randomUUID(),
          input,
        }) as never,
      take: (request) =>
        at.home().placed.answer(at.deviceId, "inf:work:secret-take", {
          task,
          callId: randomUUID(),
          request,
        }) as never,
    },
    runsDir: scratchDir("secrets-scope-runs-"),
    environment: () => ({ PATH: "/usr/bin:/bin" }),
  });
}

async function program(env: Record<string, string>) {
  const cwd = await realpath(scratchDir("secrets-scope-task-"));
  const out = join(cwd, "received.txt");
  const script = join(cwd, "deploy.sh");
  await writeFile(
    script,
    `printf '%s\\n' ${Object.keys(env)
      .map((name) => `"$${name}"`)
      .join(" ")} >> '${out}'\n`,
  );
  return {
    use: (id: string) => ({ id, reason: "Deploy the site", cwd, argv: ["/bin/sh", script], env }),
    lines: async () => (await readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean),
  };
}

describe("Allow any program on computers that run work, over the paired work route", () => {
  it("delivers to each selected computer, not to a listed one left out or one that does not run work, and names the selected ones when it asks", async () => {
    const home = secretsHome();
    await home.put("deploy-token", TOKEN);
    const run = await program({ DEPLOY_TOKEN: "deploy-token" });
    const [first, second, left, outside] = [
      await pair("a", home.route),
      await pair("b", home.route),
      await pair("c", home.route),
      await pair("d", home.route),
    ];
    for (const one of [first, second, left])
      home.listed.push({ id: one.at.deviceId, label: one.label });
    const asked = await home.choose([first.at.deviceId, second.at.deviceId]);
    expect(asked.lines).toContain(
      m.settingsSecretsAccessAnyNoteChosen({ computers: `${first.label}, ${second.label}` }),
    );
    expect(home.reasons.at(-1)).toContain(first.label);
    expect(home.reasons.at(-1)).toContain(second.label);
    expect(home.reasons.at(-1)).not.toContain(left.label);

    const cards = home.cards.length;
    for (const [index, one] of [first, second].entries()) {
      const there = await recipient(one).inject(run.use(`selected-${index}`));
      expect(there.state).not.toBe("waiting");
    }
    await vi.waitFor(async () => expect(await run.lines()).toEqual([TOKEN, TOKEN]));
    expect(home.cards).toHaveLength(cards);
    for (const [index, one] of [left, outside].entries()) {
      const there = await recipient(one).inject(run.use(`excluded-${index}`));
      expect(there.state).toBe("waiting");
    }
    expect(home.cards).toHaveLength(cards + 2);
    expect(await run.lines()).toEqual([TOKEN, TOKEN]);
  });

  it("covers a computer paired after All, and asks again there once program access ends", async () => {
    const home = secretsHome();
    await home.put("deploy-token", TOKEN);
    const run = await program({ DEPLOY_TOKEN: "deploy-token" });
    const early = await pair("e", home.route);
    home.listed.push({ id: early.at.deviceId, label: early.label });
    const asked = await home.choose("all");
    expect(asked.lines).toContain(m.settingsSecretsAccessAnyNoteAll());

    const later = await pair("f", home.route);
    home.listed.push({ id: later.at.deviceId, label: later.label });
    const cards = home.cards.length;
    expect((await recipient(later).inject(run.use("later-1"))).state).not.toBe("waiting");
    await vi.waitFor(async () => expect(await run.lines()).toEqual([TOKEN]));
    expect(home.cards).toHaveLength(cards);

    await home.endAccess();
    expect((await recipient(later).inject(run.use("later-2"))).state).toBe("waiting");
    expect(home.cards).toHaveLength(cards + 1);
    expect(await run.lines()).toEqual([TOKEN]);
  });

  it("refuses a saved Never and asks for an explicit Ask or an ungranted secret, locally and from a paired computer, delivering nothing", async () => {
    const home = secretsHome();
    for (const ref of ["deploy-token", "blocked-token", "asked-token", "bare-token"])
      await home.put(ref, ref === "deploy-token" ? TOKEN : OTHER);
    await home.save([
      { id: "never-blocked", effect: "never", secret: "blocked-token" },
      { id: "ask-asked", effect: "ask", secret: "asked-token" },
    ]);
    const paired = await pair("g", home.route);
    home.listed.push({ id: paired.at.deviceId, label: paired.label });
    await home.choose("all");
    const there = recipient(paired);
    const combos = [
      { other: "blocked-token", state: "denied", cards: 0 },
      { other: "asked-token", state: "waiting", cards: 1 },
      { other: "bare-token", state: "waiting", cards: 1 },
    ] as const;
    for (const combo of combos) {
      const run = await program({ DEPLOY_TOKEN: "deploy-token", OTHER: combo.other });
      const cards = home.cards.length;
      const local = await home.settings
        .commandFor({ task: "local-task" })
        .inject(run.use(`local-${combo.other}`));
      expect(local.state).toBe(combo.state);
      expect(home.cards).toHaveLength(cards + combo.cards);
      expect((await there.inject(run.use(`paired-${combo.other}`))).state).toBe(combo.state);
      expect(home.cards).toHaveLength(cards + 2 * combo.cards);
      expect(await run.lines()).toEqual([]);
    }
  });
});
