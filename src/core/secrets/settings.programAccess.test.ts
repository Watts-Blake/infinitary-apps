import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import * as m from "@shared/i18n/messages.generated";
import {
  SECRETS_WORDS,
  secretHistorySchema,
  secretMetadataSchema,
  secretsViewSchema,
} from "@shared/secrets";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { asAView } from "../askedFromAView";
import { ProtectedSecrets } from "./protected";
import {
  clearRecovery,
  openRecovery,
  type RecoveryContents,
  type RecoveryFiles,
} from "./recoveryArchive";
import { SecretsSettings } from "./settings";

type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;

/** The real controller over disposable custody, with a stand-in confirmation that counts each ask. */
function fixture(options: { workComputers?: () => { id: string; label: string }[] } = {}) {
  const custody = disposableCustody();
  const dir = scratchDir("secrets-program-access-");
  const cards: Raised[] = [];
  let confirms = 0;
  let during: (() => Promise<void>) | undefined;
  let opened: ProtectedSecrets | undefined;
  let refusing = false;
  let availableGate: { open: Promise<void>; entered: () => void } | undefined;
  const settings = new SecretsSettings({
    open: async (initialize) => {
      const protectedSecrets = await ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        authentication: {
          available: async () => {
            const gate = availableGate;
            availableGate = undefined;
            gate?.entered();
            await gate?.open;
            return true;
          },
          confirm: async () => {
            confirms += 1;
            await during?.();
            return !refusing;
          },
        },
      });
      opened = protectedSecrets;
      return protectedSecrets;
    },
    raise: (card) => {
      cards.push(card);
    },
    withdraw: () => {},
    changed: () => {},
    taskTitle: () => "Deploy the site",
    ...(options.workComputers ? { workComputers: options.workComputers } : {}),
  });
  const click = async (label: string) => {
    const effect = cards.at(-1)?.actions.find((action) => action.label === label)?.effect;
    if (effect?.kind !== "host" || effect.op !== "secrets-decision" || !effect.arg)
      throw new Error("No trusted action with that label.");
    await settings.decide(effect.arg);
  };
  const answer = async (
    label: string,
    question: Awaited<ReturnType<typeof settings.view>>["question"],
  ) => {
    const pass =
      question?.confirm.label === label
        ? question.confirm.pass
        : question?.keep.label === label
          ? question.keep.pass
          : undefined;
    if (!pass) throw new Error("No question on a Settings row answers with that label.");
    return settings.action({ kind: "answer", pass });
  };
  return {
    settings,
    custody,
    cards,
    click,
    answer,
    dir,
    confirms: () => confirms,
    /** The person declines the native confirmation. */
    refuseConfirmation: () => {
      refusing = true;
    },
    /** Holds the next asynchronous availability check, which a use under preparation awaits. */
    holdNextAvailability: () => {
      let release = () => {};
      let entered = () => {};
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const open = new Promise<void>((resolve) => {
        release = resolve;
      });
      availableGate = { open, entered };
      return { release, reached };
    },
    /** Holds the next read of the saved secrets' metadata until released. */
    holdNextMetadata: () => {
      let release = () => {};
      let entered = () => {};
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const target = opened;
      if (!target) throw new Error("Secrets are not open.");
      const real = target.metadata.bind(target);
      vi.spyOn(target, "metadata").mockImplementationOnce(async () => {
        entered();
        await gate;
        return real();
      });
      return { release, reached };
    },
    /** Runs while the native confirmation is open, as the person would act elsewhere. */
    whileConfirming: (act: () => Promise<void>) => {
      during = act;
    },
    async backup() {
      if (!opened) throw new Error("Secrets are not open.");
      let backup: RecoveryFiles | undefined;
      expect(
        await opened.backupRecovery(async (files) => {
          backup = { archive: Buffer.from(files.archive), key: Buffer.from(files.key) };
          return "saved";
        }),
      ).toBe("saved");
      if (!backup) throw new Error("No recovery archive was written.");
      return backup;
    },
  };
}

async function deployRun(f: ReturnType<typeof fixture>) {
  await f.settings.put({
    ref: "website-staging",
    label: "Website deployment",
    value: "ya29.invented-deploy-token",
    expectedVersion: 0,
    expectedRevision: null,
    environment: "Staging",
  });
  const cwd = await realpath(f.dir);
  const script = join(cwd, "deploy.sh");
  await writeFile(script, `test -n "$DEPLOY_TOKEN" && echo ran >> '${join(cwd, "ran.log")}'\n`);
  const run = (id: string, args: string[] = [], task = "deploy-task") =>
    f.settings.commandFor({ task }).inject({
      id,
      reason: "Deploy the website to staging and check it",
      cwd,
      argv: ["/bin/sh", script, ...args],
      env: { DEPLOY_TOKEN: "website-staging" },
    });
  return { run };
}

/** How many times a program reached the secret: each run appends one line. */
async function ran(f: ReturnType<typeof fixture>) {
  const text = await readFile(join(f.dir, "ran.log"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).length;
}

function runInput(f: ReturnType<typeof fixture>, id: string) {
  const cwd = f.dir;
  return {
    id,
    reason: "Deploy the website to staging and check it",
    cwd,
    argv: ["/bin/sh", join(cwd, "deploy.sh")],
    env: { DEPLOY_TOKEN: "website-staging" },
  };
}

// Intent: the captain's ask for "a setting per secret that makes the app always
// ask or always need approval" (INA-3's approved plan, "Program access").
describe("Program access", () => {
  const setAccess = async (
    f: ReturnType<typeof fixture>,
    mode: "current" | "ask" | "any",
    computers?: string[],
  ) => {
    const entry = (await f.settings.view()).entries.find((one) => one.ref === "website-staging");
    if (!entry) throw new Error("No secret row.");
    const asked = (
      await f.settings.action({
        kind: "set-access",
        ref: entry.ref,
        revision: entry.revision,
        mode,
        ...(computers ? { computers } : {}),
      })
    ).question;
    expect(asked?.about).toEqual({ kind: "access", ref: entry.ref });
    return f.answer(m.settingsSecretsAccessConfirm(), asked);
  };
  const accessOfRow = async (f: ReturnType<typeof fixture>) =>
    (await f.settings.view()).entries.find((one) => one.ref === "website-staging")?.access;

  it("starts every secret on Use current approvals and changes it only after the row's question is confirmed", async () => {
    const f = fixture();
    await deployRun(f);
    expect(await accessOfRow(f)).toBe("current");
    const entry = (await f.settings.view()).entries[0];
    if (!entry) throw new Error("No secret row.");
    const asked = (
      await f.settings.action({
        kind: "set-access",
        ref: entry.ref,
        revision: entry.revision,
        mode: "any",
      })
    ).question;
    expect(await accessOfRow(f)).toBe("current");
    expect(f.confirms()).toBe(0);
    const kept = await f.answer(m.settingsSecretsAccessKeep(), asked);
    expect(kept.entries[0]?.access).toBe("current");
    expect(f.confirms()).toBe(0);
    const saved = await setAccess(f, "any");
    expect(saved.entries[0]?.access).toBe("any");
    expect(saved.message).toBe(m.settingsSecretsAccessSaved());
    expect(f.confirms()).toBe(1);
    expect((await f.settings.view()).rules).toEqual([]);
  });

  it("Allow any program runs a program from any task with no card, and journals it as program access", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await setAccess(f, "any");
    const cards = f.cards.length;
    const confirms = f.confirms();
    const first = await run("any-1", ["--staging"]);
    expect(first.state).not.toBe("waiting");
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === first.request)?.state,
      ).toBe("completed"),
    );
    await vi.waitFor(async () => expect(await ran(f)).toBe(1));
    const other = await run("any-2", ["--production"], "planning-task");
    expect(other.state).not.toBe("waiting");
    expect(f.cards).toHaveLength(cards);
    expect(f.confirms()).toBe(confirms);
    for (const request of [first.request, other.request]) {
      await vi.waitFor(async () =>
        expect(
          (await f.settings.view()).history.find((item) => item.request === request),
        ).toMatchObject({ state: "completed", anyProgram: true }),
      );
    }
    await vi.waitFor(async () => expect(await ran(f)).toBe(2));
    const history = (await f.settings.view()).history;
    for (const request of [first.request, other.request]) {
      expect(history.find((item) => item.request === request)?.approval).toBeUndefined();
    }
  });

  // Intent: INA-19 finding 1: Secrets Settings keeps working on an older paired desktop, which
  // reads the Secrets view and its replies in the shape it already knows (`secret-program-access.md`).
  it("an older paired view reads the Secrets view in the shape it already knows", async () => {
    const f = fixture({ workComputers: () => [{ id: "device-b", label: "Work Mac" }] });
    const { run } = await deployRun(f);
    await setAccess(f, "any", ["device-b"]);
    const used = await run("older-view-1");
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === used.request),
      ).toMatchObject({ state: "completed", anyProgram: true }),
    );

    // The strict shape an older desktop parses: the same view with the change's own additions removed.
    const OLDER_VIEW = secretsViewSchema.omit({ workComputers: true }).extend({
      entries: z.array(secretMetadataSchema.omit({ access: true, computers: true })),
      history: z.array(secretHistorySchema.omit({ anyProgram: true })),
    });
    const older = await asAView(() => f.settings.view(), {
      view: "older-desktop",
      version: "16.0.0",
      changes: [],
    });
    const parsed = OLDER_VIEW.parse(older);
    expect(parsed.entries.length).toBeGreaterThan(0);
    expect(older.workComputers).toBeUndefined();
    expect(older.entries.every((entry) => !("access" in entry) && !("computers" in entry))).toBe(
      true,
    );
    expect(older.history.some((item) => "anyProgram" in item)).toBe(false);

    // The window of this computer, which always has this build, still gets the new fields.
    const local = await f.settings.view();
    expect(local.workComputers).toEqual([{ id: "device-b", label: "Work Mac" }]);
    expect(local.entries.find((entry) => entry.ref === "website-staging")).toMatchObject({
      access: "any",
      computers: ["device-b"],
    });
    expect(local.history.some((item) => item.anyProgram === true)).toBe(true);
  });

  // Intent: the compatibility review requires recovery archives to keep older history readers working.
  it("omits the newer program-access history marker from strict recovery archives", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await setAccess(f, "any");
    const used = await run("archive-program-access");
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === used.request),
      ).toMatchObject({
        state: "completed",
        anyProgram: true,
      }),
    );

    const backup = await f.backup();
    let archived: RecoveryContents | undefined;
    try {
      archived = openRecovery(backup.archive, backup.key);
      expect(archived).not.toBeUndefined();
      const history = archived?.history.find((item) => item.request === used.request);
      expect(history).toBeDefined();
      expect(history && Object.hasOwn(history, "anyProgram")).toBe(false);
    } finally {
      if (archived) clearRecovery(archived);
      backup.archive.fill(0);
      backup.key.fill(0);
    }
  });

  it("Ask every time offers only this run and a refusal, and Always allow cannot be reached", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await setAccess(f, "ask");
    expect((await run("ask-1")).state).toBe("waiting");
    const card = f.cards.at(-1);
    expect(card?.actions.map((action) => action.label)).toEqual([
      SECRETS_WORDS.once,
      SECRETS_WORDS.deny,
    ]);
    expect((await f.settings.view()).rules).toEqual([]);
    await f.click(SECRETS_WORDS.once);
    expect((await run("ask-2")).state).toBe("waiting");
    expect(f.cards.at(-1)?.actions).toHaveLength(2);
  });

  it("a replaced secret loses Allow any program and asks again", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await setAccess(f, "any");
    const row = (await f.settings.view()).entries[0];
    if (!row) throw new Error("No secret row.");
    await f.settings.put({
      ref: "website-staging",
      label: "Website deployment",
      environment: "Staging",
      value: "replacement-value",
      expectedVersion: row.version,
      expectedRevision: row.revision,
    });
    expect(await accessOfRow(f)).toBe("current");
    expect((await run("replaced-1")).state).toBe("waiting");
  });

  it("saves nothing when the secret or the saved decisions changed while the question was open", async () => {
    const f = fixture();
    await deployRun(f);
    const row = (await f.settings.view()).entries[0];
    if (!row) throw new Error("No secret row.");
    const asked = (
      await f.settings.action({
        kind: "set-access",
        ref: row.ref,
        revision: row.revision,
        mode: "any",
      })
    ).question;
    await f.settings.put({
      ref: row.ref,
      label: row.label,
      environment: "Staging",
      value: "changed-meanwhile",
      expectedVersion: row.version,
      expectedRevision: row.revision,
    });
    const after = await f.answer(m.settingsSecretsAccessConfirm(), asked);
    expect(after.entries[0]?.access).toBe("current");
    expect(after.message).toBe(m.settingsSecretsAccessUnchanged());
    const stale = await f.settings.action({
      kind: "set-access",
      ref: row.ref,
      revision: row.revision,
      mode: "ask",
    });
    expect(stale.message).toBe(SECRETS_WORDS.stale);
    expect(stale.question ?? null).toBeNull();
  });

  it("saves nothing when another saved decision changed while the question was open", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    const row = (await f.settings.view()).entries[0];
    if (!row) throw new Error("No secret row.");
    const asked = (
      await f.settings.action({
        kind: "set-access",
        ref: row.ref,
        revision: row.revision,
        mode: "any",
      })
    ).question;
    expect((await run("meanwhile-1", ["--staging"])).state).toBe("waiting");
    await f.click(SECRETS_WORDS.always);
    await vi.waitFor(async () => expect((await f.settings.view()).rules).toHaveLength(1));
    const after = await f.answer(m.settingsSecretsAccessConfirm(), asked);
    expect(after.entries[0]?.access).toBe("current");
    expect(after.message).toBe(m.settingsSecretsAccessUnchanged());
  });

  it("lets a saved Allow for a run stand beside Allow any program, and records it as a saved decision", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await run("rule-1", ["--staging"]);
    await f.click(SECRETS_WORDS.always);
    await vi.waitFor(async () => expect((await f.settings.view()).rules).toHaveLength(1));
    await setAccess(f, "any");
    expect((await f.settings.view()).rules).toHaveLength(1);
    const again = await run("rule-2", ["--staging"]);
    expect(again.state).not.toBe("waiting");
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === again.request)?.state,
      ).toBe("completed"),
    );
    const used = (await f.settings.view()).history.find((item) => item.request === again.request);
    expect(used).toMatchObject({ approval: "rule" });
    expect(used?.anyProgram).toBeUndefined();
  });

  it("choosing Use current approvals over a standing grant, once confirmed, makes the next use ask again", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await setAccess(f, "any");
    expect((await run("end-1", ["--staging"])).state).not.toBe("waiting");
    await setAccess(f, "current");
    expect(await accessOfRow(f)).toBe("current");
    expect((await run("end-2", ["--staging"])).state).toBe("waiting");
  });

  it("a use waiting under Use current approvals stays refused after Allow any program was turned on and off", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    const waiting = await run("revive-1", ["--staging"]);
    expect(waiting.state).toBe("waiting");
    await setAccess(f, "any");
    await setAccess(f, "current");
    await f.click(SECRETS_WORDS.once);
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === waiting.request)?.state,
      ).toBe("invalidated"),
    );
  });

  it("a secret replaced while the native confirmation is open receives no Ask setting", async () => {
    const f = fixture();
    await deployRun(f);
    const row = (await f.settings.view()).entries[0];
    if (!row) throw new Error("No secret row.");
    const asked = (
      await f.settings.action({
        kind: "set-access",
        ref: row.ref,
        revision: row.revision,
        mode: "ask",
      })
    ).question;
    f.whileConfirming(async () => {
      await f.settings.put({
        ref: row.ref,
        label: row.label,
        environment: "Staging",
        value: "replaced-during-confirmation",
        expectedVersion: row.version,
        expectedRevision: row.revision,
      });
    });
    const after = await f.answer(m.settingsSecretsAccessConfirm(), asked);
    expect(after.message).toBe(m.settingsSecretsAccessUnchanged());
    expect(after.entries[0]?.access).toBe("current");
  });

  it("a use prepared while Allow any program is turned on and off asks again, however late its preparation resumes", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await run("warm-up", ["--staging"]);
    await f.click(SECRETS_WORDS.deny);
    const hold = f.holdNextAvailability();
    const preparing = run("prepare-1", ["--staging"]);
    try {
      await hold.reached;
      await setAccess(f, "any");
      await setAccess(f, "current");
    } finally {
      hold.release();
    }
    const waiting = await preparing;
    expect(waiting.state).toBe("waiting");
    await f.click(SECRETS_WORDS.once);
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === waiting.request)?.state,
      ).toBe("invalidated"),
    );
  });

  it("a rule removal question built while Ask every time is chosen cannot undo that choice", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await run("remove-1", ["--staging"]);
    await f.click(SECRETS_WORDS.always);
    await vi.waitFor(async () => expect((await f.settings.view()).rules).toHaveLength(1));
    const hold = f.holdNextMetadata();
    const removing = f.settings.action({ kind: "save-rules", rules: [] });
    try {
      await hold.reached;
      await setAccess(f, "ask");
    } finally {
      hold.release();
    }
    const asked = (await removing).question;
    expect(asked).toBeTruthy();
    const after = await f.answer(asked?.confirm.label ?? "", asked);
    expect(after.rules).toHaveLength(1);
    expect(after.entries[0]?.access).toBe("ask");
  });

  it("a declined native confirmation saves no Program access", async () => {
    const f = fixture();
    await deployRun(f);
    f.refuseConfirmation();
    const after = await setAccess(f, "any");
    expect(f.confirms()).toBe(1);
    expect(after.message).toBe(m.settingsSecretsAccessUnchanged());
    expect(after.entries[0]?.access).toBe("current");
  });

  /** The same home opened again by a fresh controller, as after the app restarts. */
  const restarted = (f: ReturnType<typeof fixture>) =>
    new SecretsSettings({
      open: (initialize) =>
        ProtectedSecrets.open({
          dir: f.dir,
          custody: f.custody,
          initialize,
          environment: () => ({}),
          authentication: { available: async () => true, confirm: async () => true },
        }),
      raise: (card) => {
        f.cards.push(card);
      },
      withdraw: () => {},
      changed: () => {},
      taskTitle: () => "Deploy the site",
    });

  // Intent: INA-3's approved plan, "Use current approvals is unchanged": a saved
  // Allow covers its exact run only, and the setting never widens it.
  it("Use current approvals lets only the identical saved run pass, whatever else changes one thing at a time", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    expect((await run("exact-1", ["--staging"])).state).toBe("waiting");
    await f.click(SECRETS_WORDS.always);
    await vi.waitFor(async () => expect((await f.settings.view()).rules).toHaveLength(1));
    const same = await run("exact-2", ["--staging"]);
    expect(same.state).not.toBe("waiting");
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === same.request),
      ).toMatchObject({ state: "completed", approval: "rule" }),
    );
    expect(
      (await f.settings.view()).history.find((item) => item.request === same.request)?.anyProgram,
    ).toBeUndefined();
    await vi.waitFor(async () => expect(await ran(f)).toBe(2));

    // Each change alone: other arguments, another working folder with the same program, then edited script bytes.
    expect((await run("exact-3", ["--production"])).state).toBe("waiting");
    const cwd = await realpath(f.dir);
    const other = join(cwd, "other");
    await mkdir(other, { recursive: true });
    const elsewhere = await f.settings.commandFor({ task: "deploy-task" }).inject({
      id: "exact-4",
      reason: "Deploy the website to staging and check it",
      cwd: other,
      argv: ["/bin/sh", join(cwd, "deploy.sh"), "--staging"],
      env: { DEPLOY_TOKEN: "website-staging" },
    });
    expect(elsewhere.state).toBe("waiting");
    await writeFile(join(cwd, "deploy.sh"), `echo edited >> '${join(cwd, "ran.log")}'\n`);
    expect((await run("exact-5", ["--staging"])).state).toBe("waiting");
    expect(await ran(f)).toBe(2);
  });

  // Intent: INA-3's approved plan: Ask every time is never covered by a task allowance.
  it("Ask every time ignores a live Allow for this task and asks again", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    expect((await run("task-1", ["--staging"])).state).toBe("waiting");
    await f.click(SECRETS_WORDS.task);
    expect((await run("task-2", ["--other"])).state).not.toBe("waiting");
    await setAccess(f, "ask");
    const cards = f.cards.length;
    expect((await run("task-3", ["--again"])).state).toBe("waiting");
    expect(f.cards).toHaveLength(cards + 1);
    expect(f.cards.at(-1)?.actions.map((action) => action.label)).toEqual([
      SECRETS_WORDS.once,
      SECRETS_WORDS.deny,
    ]);
  });

  // Intent: INA-3's approved plan, "tasks and restarts": the choice is saved authority.
  it("keeps Ask every time and Allow any program across a restart, and the program still runs only under the grant", async () => {
    const f = fixture();
    await deployRun(f);
    await setAccess(f, "ask");
    const afterAsk = restarted(f);
    expect((await afterAsk.view()).entries[0]?.access).toBe("ask");
    const askRun = await afterAsk
      .commandFor({ task: "deploy-task" })
      .inject(runInput(f, "restart-ask"));
    expect(askRun.state).toBe("waiting");
    expect(f.cards.at(-1)?.actions.map((action) => action.label)).toEqual([
      SECRETS_WORDS.once,
      SECRETS_WORDS.deny,
    ]);
    expect(await ran(f)).toBe(0);
    await setAccess(f, "any");
    const afterAny = restarted(f);
    expect((await afterAny.view()).entries[0]?.access).toBe("any");
    const cards = f.cards.length;
    const anyRun = await afterAny
      .commandFor({ task: "deploy-task" })
      .inject(runInput(f, "restart-any"));
    expect(anyRun.state).not.toBe("waiting");
    await vi.waitFor(async () =>
      expect(
        (await afterAny.view()).history.find((item) => item.request === anyRun.request),
      ).toMatchObject({ state: "completed", anyProgram: true }),
    );
    expect(
      (await afterAny.view()).history.find((item) => item.request === anyRun.request)?.approval,
    ).toBeUndefined();
    expect(f.cards).toHaveLength(cards);
    expect(await ran(f)).toBe(1);
  });

  // Intent: INA-3's approved plan, "changing policy invalidates pending authorizations", for Ask too.
  it("a use waiting across Ask every time and back is invalidated, and its old card runs nothing", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    const waiting = await run("ask-trip-1", ["--staging"]);
    expect(waiting.state).toBe("waiting");
    await setAccess(f, "ask");
    await setAccess(f, "current");
    await f.click(SECRETS_WORDS.once);
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === waiting.request)?.state,
      ).toBe("invalidated"),
    );
    expect(await ran(f)).toBe(0);
  });

  it("a use prepared while Ask every time is turned on and off asks again, and its old card runs nothing", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await run("ask-warm-up", ["--staging"]);
    await f.click(SECRETS_WORDS.deny);
    const hold = f.holdNextAvailability();
    const preparing = run("ask-prepare-1", ["--staging"]);
    try {
      await hold.reached;
      await setAccess(f, "ask");
      await setAccess(f, "current");
    } finally {
      hold.release();
    }
    const waiting = await preparing;
    expect(waiting.state).toBe("waiting");
    await f.click(SECRETS_WORDS.once);
    await vi.waitFor(async () =>
      expect(
        (await f.settings.view()).history.find((item) => item.request === waiting.request)?.state,
      ).toBe("invalidated"),
    );
    expect(await ran(f)).toBe(0);
  });

  // Intent: INA-3's approved plan: replacing a secret ends a grant, never the Ask rule that stays.
  it("a replaced secret keeps Ask every time, and the next run still asks", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await setAccess(f, "ask");
    const row = (await f.settings.view()).entries[0];
    if (!row) throw new Error("No secret row.");
    await f.settings.put({
      ref: "website-staging",
      label: "Website deployment",
      environment: "Staging",
      value: "replacement-value",
      expectedVersion: row.version,
      expectedRevision: row.revision,
    });
    expect(await accessOfRow(f)).toBe("ask");
    expect((await run("ask-replaced")).state).toBe("waiting");
    expect(f.cards.at(-1)?.actions.map((action) => action.label)).toEqual([
      SECRETS_WORDS.once,
      SECRETS_WORDS.deny,
    ]);
    expect(await ran(f)).toBe(0);
  });

  // Intent: INA-3's approved plan, "clear broad access on ... forgetting".
  it("a forgotten secret delivers nothing, and the same reference recreated asks on its first use", async () => {
    const f = fixture();
    const { run } = await deployRun(f);
    await setAccess(f, "any");
    expect((await run("forget-before")).state).not.toBe("waiting");
    await vi.waitFor(async () => expect(await ran(f)).toBe(1));
    const forgotten = await f.settings.action({ kind: "forget", ref: "website-staging" });
    const pass = forgotten.question?.confirm.pass;
    if (pass) await f.settings.action({ kind: "answer", pass });
    expect((await f.settings.view()).entries).toEqual([]);
    const delivered = 1;
    expect((await run("forget-absent")).state).toBe("unavailable");
    expect(await ran(f)).toBe(delivered);
    await f.settings.put({
      ref: "website-staging",
      label: "Website deployment",
      value: "ya29.invented-recreated-token",
      expectedVersion: 0,
      expectedRevision: null,
      environment: "Staging",
    });
    expect((await f.settings.view()).entries[0]?.access).toBe("current");
    expect((await run("forget-recreated")).state).toBe("waiting");
    expect(await ran(f)).toBe(delivered);
  });
});
