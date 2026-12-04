import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import { deviceRunsWork, parsePairingLink } from "@shared/devices";
import * as m from "@shared/i18n/messages.generated";
import type { SecretComputers } from "@shared/secrets";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundleAxiProcess } from "../../../tests/helpers/axiProcessBundle";
import { shown } from "../../../tests/helpers/computersHome";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { api, model, placedWorldHooks, stops, world } from "../../../tests/helpers/placedWorld";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { createKeyIdentity } from "../devices/identity";
import * as hostEnvironment from "../hostEnv";
import { SECRETS_COMMAND } from "../secrets/commandWords";
import { ProtectedSecrets } from "../secrets/protected";
import { SecretsSettings } from "../secrets/settings";
import { NO_PLACED_TASK } from "./placedWork";

type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;

// Intent: the captain's follow-up on PR #447, "allow always on certain or all
// computers". Each computer below is paired to one home through the disposable
// loopback pairing, and a crewmate there runs the real Secrets command in its
// shell: the use crosses the computer's task channel and the authenticated work
// route (`inf:work:secret-use`, `inf:work:secret-take`), so the home learns who
// asked from the pairing and the test never names it. The roster the grant is
// checked against is read from the pairing, as the app does. The home's Secrets
// are the real controller over disposable custody; each program is a /bin/sh run.
vi.setConfig({ testTimeout: 30_000 });
placedWorldHooks({ now: () => Date.now(), reset: () => {} });

// A Mac runs every git below the UI at utility priority, where it yields to a
// loaded machine; this file is about the work route, not that clamp
// (utilityQos.test.ts holds it), so its git runs at this run's own priority.
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

// Each computer has only its fixture's tools, not the runner's task commands:
// hostEnv also appends installer directories, so only the shell's own PATH,
// with git for the working copies, keeps a Secrets command installed on this
// machine from answering in place of the task channel's.
let startupMarker = "";
afterEach(() => {
  expect(existsSync(startupMarker)).toBe(false);
});
beforeEach(() => {
  const bin = scratchDir("secrets-scope-host-bin-");
  startupMarker = join(bin, "startup-ran");
  symlinkSync("/usr/bin/git", join(bin, "git"));
  // The shell is handed an allowlist, never the runner's own environment: only
  // the task channel's own variables (`extra`), this fixture's PATH and a
  // scratch HOME. The inherited names below are poisoned stand-ins, so a shell
  // that reads one of them either runs the startup file (which writes the
  // marker) or points the Secrets command at a dead address and gets no receipt.
  const startup = join(bin, "startup.sh");
  writeFileSync(startup, `: > '${startupMarker}'\n`);
  for (const name of ["BASH_ENV", "ENV"]) vi.stubEnv(name, startup);
  for (const name of ["INFINITARY_AXI_ADDRESS", "INFINITARY_AXI_KEY", "INFINITARY_AXI_VERSION"])
    vi.stubEnv(name, "poisoned-stand-in");
  const environment = vi.spyOn(hostEnvironment, "hostEnv").mockImplementation((extra) => {
    const own = Object.fromEntries(
      Object.entries(extra ?? {}).filter(([name]) => !name.startsWith("BASH_") && name !== "ENV"),
    );
    return { PATH: bin, HOME: bin, TERM: "dumb", ...own };
  });
  stops.push(() => {
    environment.mockRestore();
    vi.unstubAllEnvs();
  });
});

const TOKEN = "ghp_invented-scope-token";
const OTHER = "ghp_invented-other-token";

type Paired = Awaited<ReturnType<typeof world>>;
type Computer = Awaited<ReturnType<Paired["another"]>>;

/** The home's Secrets, with a confirmation that remembers what it was asked. */
function secretsHome() {
  const custody = disposableCustody();
  const dir = scratchDir("secrets-scope-home-");
  const cards: Raised[] = [];
  const reasons: string[] = [];
  let owner: ProtectedSecrets | undefined;
  let paired: Paired | undefined;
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
    // The computers a project may run on, read from the pairing as the app reads them.
    workComputers: () =>
      (paired?.pairing().list() ?? [])
        .filter((device) => deviceRunsWork(device.kind))
        .map((device) => ({ id: device.id, label: device.name })),
  });
  const route = {
    forTask: (task: string) => settings.commandFor({ task }),
    elsewhere: (task: string) => ({
      use: (computer: { id: string; label: string }, input: never) =>
        settings.elsewhere({ task, computer }, input),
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
  const row = async (ref: string) => {
    const found = (await settings.view()).entries.find((one) => one.ref === ref);
    if (!found) throw new Error("No secret row.");
    return found;
  };
  const choose = async (computers: SecretComputers | undefined, ref = "deploy-token") => {
    const asked = (
      await settings.action({
        kind: "set-access",
        ref,
        revision: (await row(ref)).revision,
        mode: "any",
        ...(computers ? { computers } : {}),
      })
    ).question;
    if (!asked) throw new Error("No question.");
    await settings.action({ kind: "answer", pass: asked.confirm.pass });
    return asked;
  };
  const endAccess = async (ref = "deploy-token") => {
    const asked = (
      await settings.action({
        kind: "set-access",
        ref,
        revision: (await row(ref)).revision,
        mode: "current",
      })
    ).question;
    if (!asked) throw new Error("No question.");
    await settings.action({ kind: "answer", pass: asked.confirm.pass });
  };
  const save = async (
    rules: { id: string; effect: "never" | "ask" | "allow"; secret: string }[],
  ) => {
    const current = owner?.authority();
    const proposal = owner?.proposeAuthority({
      rules: [...(current?.rules ?? []), ...rules] as never,
      devices: current?.devices ?? [],
    });
    if (!owner || !proposal) throw new Error("No authority.");
    const proof = await owner.confirmAuthority(proposal.digest, Date.now() + 300_000, "Save rule");
    expect(await owner.saveAuthority(proposal.authority, proof)).toBe("stored");
  };
  /** The first computer paired to this home, then each further one beside it. */
  const pair = async (name: string): Promise<Computer> => {
    const options = {
      name,
      jobs: true,
      taskChannel: await bundleAxiProcess(),
      secretRuns: true,
      secrets: route,
    };
    if (paired) return paired.another(options);
    paired = await world(undefined, options);
    return paired;
  };
  return {
    settings,
    cards,
    reasons,
    route,
    put,
    row,
    choose,
    endAccess,
    save,
    pair,
    owner: () => owner,
  };
}

/** A computer paired to the home, with the crewmate there that runs one program. */
async function computerOf(at: Computer, name: string) {
  expect(at.home().placed.takesSecretUses(at.deviceId)).toBe(true);
  return {
    at,
    name,
    label:
      at
        .pairing()
        .list()
        .find((one) => one.id === at.deviceId)?.name ?? name,
  };
}

function bash(command: string) {
  return { name: "bash", args: { command, description: "Deploy the site" } };
}

/** The bash tool's answer to the model's last command, as its next request carries it. */
function answerOf(request: { body: { messages?: { content?: unknown }[] } } | undefined): string {
  const content = request?.body.messages?.at(-1)?.content;
  if (!Array.isArray(content)) return "";
  const result = (content as { type?: string; content?: unknown }[]).findLast(
    (block) => block.type === "tool_result",
  )?.content;
  if (typeof result === "string") return result;
  return Array.isArray(result)
    ? (result as { text?: string }[]).map((b) => b.text ?? "").join("")
    : "";
}

let runs = 0;

/** A crewmate on the computer runs its Secrets command; answers the state the command printed. */
async function ranThere(at: Computer, command: string): Promise<string> {
  const task = `t-run-${++runs}`;
  model([{ tools: [bash(command)] }, { text: "Ran." }]);
  const requests = api.requests.length;
  await at.start(task);
  await vi.waitFor(() => expect(api.requests.length).toBeGreaterThanOrEqual(requests + 2));
  const printed = answerOf(api.requests[requests + 1]).replace(/^exit \d+\n/, "");
  const reply = decode(printed) as { receipt?: { state?: string } } | null;
  const state = reply?.receipt?.state;
  if (!state)
    throw new Error(`No receipt in the command's ${printed.length} characters of output.`);
  return state;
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
    command: (id: string) =>
      `${SECRETS_COMMAND} inject --env '${JSON.stringify(env)}' --reason 'Deploy the site' --id ${id} -- /bin/sh ${script}`,
    lines: async () => (await readFile(out, "utf8").catch(() => "")).split("\n").filter(Boolean),
  };
}

/** A device that only views, joined to the pairing as a phone is: it runs no work. */
function joinViewOnly(at: Computer) {
  const pairing = at.pairing();
  const joined = pairing.claim(
    {
      code: parsePairingLink(pairing.invite({ kind: "view" }).link).code,
      kind: "view",
      name: "Kun's iPhone",
    },
    shown(createKeyIdentity("Kun's iPhone"), "::ffff:192.168.65.9"),
  );
  if (!joined.ok) throw new Error(joined.reason);
  return joined.grant.deviceId;
}

describe("Allow any program on computers that run work, over the paired work route", () => {
  it("delivers to each selected computer, not to one left out, and not to a device that only views, and names the selected ones when it asks", async () => {
    const home = secretsHome();
    await home.put("deploy-token", TOKEN);
    const run = await program({ DEPLOY_TOKEN: "deploy-token" });
    const first = await computerOf(await home.pair("Studio A"), "a");
    const second = await computerOf(await home.pair("Studio B"), "b");
    const left = await computerOf(await home.pair("Studio C"), "c");
    const viewer = joinViewOnly(first.at);
    expect(
      first.at
        .pairing()
        .list()
        .find((one) => one.id === viewer)?.kind,
    ).toBe("view");
    expect(first.at.home().placed.takesSecretUses(viewer)).toBe(false);

    // A device that only views is no computer to choose.
    const refused = await home.settings.action({
      kind: "set-access",
      ref: "deploy-token",
      revision: (await home.row("deploy-token")).revision,
      mode: "any",
      computers: [viewer],
    });
    expect(refused.question ?? null).toBeNull();

    const asked = await home.choose([first.at.deviceId, second.at.deviceId]);
    expect(asked.lines).toContain(
      m.settingsSecretsAccessAnyNoteChosen({ computers: `${first.label}, ${second.label}` }),
    );
    expect(home.reasons.at(-1)).toContain(first.label);
    expect(home.reasons.at(-1)).toContain(second.label);
    expect(home.reasons.at(-1)).not.toContain(left.label);

    const cards = home.cards.length;
    for (const [index, one] of [first, second].entries())
      expect(await ranThere(one.at, run.command(`selected-${index}`))).not.toBe("waiting");
    await vi.waitFor(async () => expect(await run.lines()).toEqual([TOKEN, TOKEN]));
    expect(home.cards).toHaveLength(cards);
    expect(await ranThere(left.at, run.command("excluded"))).toBe("waiting");
    expect(home.cards).toHaveLength(cards + 1);
    expect(await run.lines()).toEqual([TOKEN, TOKEN]);

    // The connection's own refusal of a view is proved in connection.work.test.ts.
    // This is the second door, the home's work entry: a device that only views,
    // borrowing a computer's task, is refused on task ownership before the
    // Secrets of this home hear of it: no card, nothing delivered.
    const borrowed = `t-run-${runs - 2}`;
    await expect(
      first.at.home().placed.answer(viewer, "inf:work:secret-use", {
        task: borrowed,
        callId: "viewer-use",
        input: { op: "status", request: "viewer-request" },
      }),
    ).rejects.toThrow(NO_PLACED_TASK);
    await expect(
      first.at.home().placed.answer(viewer, "inf:work:secret-take", {
        task: borrowed,
        callId: "viewer-take",
        request: "viewer-request",
      }),
    ).rejects.toThrow(NO_PLACED_TASK);
    expect(home.cards).toHaveLength(cards + 1);
    expect(await run.lines()).toEqual([TOKEN, TOKEN]);
  });

  it("covers a computer paired after All, and asks again there once program access ends", async () => {
    const home = secretsHome();
    await home.put("deploy-token", TOKEN);
    const run = await program({ DEPLOY_TOKEN: "deploy-token" });
    await computerOf(await home.pair("Studio E"), "e");
    const asked = await home.choose("all");
    expect(asked.lines).toContain(m.settingsSecretsAccessAnyNoteAll());

    const later = await computerOf(await home.pair("Studio F"), "f");
    const cards = home.cards.length;
    expect(await ranThere(later.at, run.command("later-1"))).not.toBe("waiting");
    await vi.waitFor(async () => expect(await run.lines()).toEqual([TOKEN]));
    expect(home.cards).toHaveLength(cards);

    await home.endAccess();
    expect(await ranThere(later.at, run.command("later-2"))).toBe("waiting");
    expect(home.cards).toHaveLength(cards + 1);
    expect(await run.lines()).toEqual([TOKEN]);
  });

  it("refuses a saved Never, and asks for an explicit Ask that outranks an Allow or for an ungranted secret, locally and from a paired computer, delivering nothing", async () => {
    const home = secretsHome();
    for (const ref of ["deploy-token", "blocked-token", "asked-token", "bare-token"])
      await home.put(ref, ref === "deploy-token" ? TOKEN : OTHER);
    const there = await computerOf(await home.pair("Studio G"), "g");
    // The companion secret has its own Allow any program, so only its explicit Ask can make a run wait.
    await home.choose("all", "asked-token");
    await home.save([
      { id: "never-blocked", effect: "never", secret: "blocked-token" },
      { id: "ask-asked", effect: "ask", secret: "asked-token" },
    ]);
    await home.choose("all");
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
      expect(await ranThere(there.at, run.command(`paired-${combo.other}`))).toBe(combo.state);
      expect(home.cards).toHaveLength(cards + 2 * combo.cards);
      expect(await run.lines()).toEqual([]);
    }
  });
});
