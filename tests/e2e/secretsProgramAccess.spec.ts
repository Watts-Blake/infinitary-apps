import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { secretName } from "../../src/shared/secretNames";
import { SECRET_APPROVAL_CARD_WORDS, SECRETS_WORDS } from "../../src/shared/secrets";
import { scratchDir } from "../helpers/scratchDirs";
import { cardBody } from "./frames";
import { regionShot } from "./pictures";
import { launchSecrets, type SecretsJourneyGlobal } from "./secretsHarness";
import { settingsSection } from "./settings";
import { shownCard } from "./stack";
import { focusOn, pressKey, runFromSearch } from "./windowKeys";

const SH = basename(realpathSync("/bin/sh"));
type SavedForTitle = readonly { ref: string; label: string; environment?: string }[];
const titleNames = (saved: SavedForTitle) =>
  saved.map((one) =>
    secretName(
      saved.map((entry) => ({ ...entry, environment: entry.environment ?? "" })),
      one.ref,
    ),
  );
const programTitle = (saved: SavedForTitle, program: string) =>
  SECRET_APPROVAL_CARD_WORDS.titleProgram(titleNames(saved), program);
// Intent: Program access (docs/secrets.md): a setting per secret that makes the
// app always ask, or allow any program the first mate's computer starts. The
// real renderer, IPC, controller, sealed files and recipient process run; only
// platform custody and the human confirmation stand in. Prerequisites:
// Electron, the built renderer and /bin/sh.
test("Program access on a secret's row asks every time, allows any program, and ends on replace", async () => {
  const cwd = realpathSync(scratchDir("secrets-program-access-"));
  const marker = join(cwd, "executions");
  const script = join(cwd, "deploy.sh");
  writeFileSync(script, '#!/bin/sh\nprintf "ran %s\\n" "$DEPLOY_TOKEN" >> "$PWD/executions"\n');
  const token = "invented-program-access-token";
  const entry = { ref: "website-staging", label: "Website deployment", environment: "Staging" };
  const launched = await launchSecrets();
  const { app, page } = launched;
  const section = settingsSection(page, "secrets");
  const run = (id: string, task = "", flag = "--staging") =>
    app.evaluate(
      async (_electron, { task, use }) =>
        (globalThis as SecretsJourneyGlobal).secretsJourney.core.services.secrets
          .commandFor({ task })
          .inject(use),
      {
        task,
        use: {
          id,
          reason: "Deploy the website to staging and check it",
          env: { DEPLOY_TOKEN: entry.ref },
          argv: ["/bin/sh", script, flag],
          cwd,
        },
      },
    );
  const state = (request: string) =>
    app.evaluate(async (_electron, request) => {
      const view = await (
        globalThis as SecretsJourneyGlobal
      ).secretsJourney.core.services.secrets.view();
      return view.uses.find((use) => use.request === request)?.state;
    }, request);
  const title = programTitle([entry], SH);
  const choice = (label: string) =>
    section
      .getByRole("listitem")
      .filter({ hasText: entry.label })
      .getByRole("radio", { name: label, exact: true });
  const current = m.settingsSecretsAccessCurrent();
  const ask = m.settingsSecretsAccessAsk();
  const any = m.settingsSecretsAccessAny({ computer: m.placeThisComputer() });
  /** The keyboard path: focus a choice, Space picks it, Keep has focus so Tab reaches the confirming answer. */
  const pick = async (label: string) => {
    await focusOn(choice(label));
    await pressKey(choice(label), "Space");
    const row = section.locator(`[data-secret-row="${entry.ref}"]`);
    const keep = row.getByRole("button", { name: m.settingsSecretsAccessKeep(), exact: true });
    await expect(keep).toBeFocused();
    await pressKey(keep, "Tab");
    const confirm = row.getByRole("button", {
      name: m.settingsSecretsAccessConfirm(),
      exact: true,
    });
    await expect(confirm).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(section.getByRole("status")).toHaveText(m.settingsSecretsAccessSaved());
    await expect(choice(label)).toBeChecked();
  };
  try {
    await app.evaluate(
      async (_electron, seeded) => {
        await (globalThis as SecretsJourneyGlobal).secretsJourney.core.services.secrets.put({
          ...seeded,
          expectedVersion: 0,
          expectedRevision: null,
        });
      },
      { ...entry, value: token },
    );
    await runFromSearch(app, page, "settings.secrets");
    const row = section.locator(`[data-secret-row="${entry.ref}"]`);
    await pressKey(row.locator("summary"), "Enter");
    await expect(choice(current)).toBeChecked();

    // A saved Always allow for this exact run exists before Ask every time is chosen.
    const saved = await run("access-saved");
    expect(saved.state).toBe("waiting");
    const savedReview = section.getByRole("button", { name: SECRETS_WORDS.waiting, exact: true });
    await focusOn(savedReview);
    await pressKey(savedReview, "Enter");
    await expect(shownCard(page, title)).toBeVisible();
    await runFromSearch(app, page, "focus.card-actions");
    await pressKey(
      shownCard(page, title).getByRole("button", { name: SECRETS_WORDS.always, exact: true }),
      "Enter",
    );
    await expect.poll(() => state(saved.request)).toBe("completed");
    expect(readFileSync(marker, "utf8")).toBe(`ran ${token}\n`);
    const savedRules = () =>
      app.evaluate(async () =>
        (
          await (globalThis as SecretsJourneyGlobal).secretsJourney.core.services.secrets.view()
        ).rules.map((rule) => rule.effect),
      );
    // The Allow is saved by its own authority write, after the run starts; wait for it.
    await expect.poll(savedRules).toEqual(["allow"]);
    await runFromSearch(app, page, "settings.secrets");
    if (!(await choice(ask).isVisible())) await pressKey(row.locator("summary"), "Enter");

    await pick(ask);
    // Ask every time leaves the saved Allow in place; it wins by precedence, not by removal.
    expect(await savedRules()).toEqual(["allow"]);
    const first = await run("access-1");
    expect(first.state).toBe("waiting");
    const review = section.getByRole("button", { name: SECRETS_WORDS.waiting, exact: true });
    await focusOn(review);
    await pressKey(review, "Enter");
    await expect(shownCard(page, title)).toBeVisible();
    await expect(cardBody(shownCard(page, title), title).locator("body")).toBeVisible();
    const offered = shownCard(page, title);
    await expect(
      offered.getByRole("button", { name: SECRETS_WORDS.once, exact: true }),
    ).toBeVisible();
    await expect(
      offered.getByRole("button", { name: SECRETS_WORDS.deny, exact: true }),
    ).toBeVisible();
    for (const lasting of [SECRETS_WORDS.always, SECRETS_WORDS.task])
      await expect(offered.getByRole("button", { name: lasting, exact: true })).toHaveCount(0);
    await runFromSearch(app, page, "focus.card-actions");
    await pressKey(offered.getByRole("button", { name: SECRETS_WORDS.deny, exact: true }), "Enter");
    await expect.poll(() => state(first.request)).toBe("denied");
    expect(readFileSync(marker, "utf8")).toBe(`ran ${token}\n`);

    // Answering the card leaves Settings; the row comes back as it was opened.
    await runFromSearch(app, page, "settings.secrets");
    if (!(await choice(any).isVisible())) await pressKey(row.locator("summary"), "Enter");
    await pick(any);
    await expect(
      row.getByText(m.settingsSecretsAccessAnyNote({ computer: m.placeThisComputer() })),
    ).toBeVisible();
    await regionShot(row, test.info().outputPath("program-access-any.png"));
    const approvalOf = (request: string) =>
      app.evaluate(async (_electron, request) => {
        const view = await (
          globalThis as SecretsJourneyGlobal
        ).secretsJourney.core.services.secrets.view();
        const used = view.history.find((item) => item.request === request);
        return { anyProgram: used?.anyProgram, approval: used?.approval };
      }, request);
    // Two distinct tasks running programs no saved decision covers both run under the one grant.
    const second = await run("access-2", "deploy-task", "--other-run");
    await expect.poll(() => state(second.request)).toBe("completed");
    const other = await run("access-2b", "planning-task", "--another-run");
    await expect.poll(() => state(other.request)).toBe("completed");
    await expect(shownCard(page, title)).toHaveCount(0);
    expect(readFileSync(marker, "utf8")).toBe(`ran ${token}\n`.repeat(3));
    expect(await approvalOf(second.request)).toEqual({ anyProgram: true });
    expect(await approvalOf(other.request)).toEqual({ anyProgram: true });

    // End program access revokes the standing grant from the keyboard, and focus stays on the row's choice.
    const end = row.getByRole("button", { name: m.settingsSecretsAccessEnd(), exact: true });
    await focusOn(end);
    await pressKey(end, "Enter");
    const keep = row.getByRole("button", { name: m.settingsSecretsAccessKeep(), exact: true });
    await expect(keep).toBeFocused();
    await pressKey(keep, "Tab");
    const confirm = row.getByRole("button", {
      name: m.settingsSecretsAccessConfirm(),
      exact: true,
    });
    await expect(confirm).toBeFocused();
    // Deliver the controller's change notification, which removes the question, but hold the
    // answer's own reply: focus must wait for the choices to be enabled again.
    await app.evaluate(() => {
      const settings = (globalThis as SecretsJourneyGlobal).secretsJourney.core.services.secrets;
      const action = settings.action.bind(settings);
      const pending = new Promise<void>((resolve) => {
        (globalThis as { releaseAnswer?: () => void }).releaseAnswer = () => {
          settings.action = action;
          resolve();
        };
      });
      settings.action = async (input) => {
        const view = await action(input);
        if (input.kind === "answer") await pending;
        return view;
      };
    });
    await page.keyboard.press("Enter");
    await expect(keep).toHaveCount(0);
    await expect(choice(any)).toBeDisabled();
    await app.evaluate(() => (globalThis as { releaseAnswer?: () => void }).releaseAnswer?.());
    await expect(section.getByRole("status")).toHaveText(m.settingsSecretsAccessSaved());
    await expect(choice(current)).toBeChecked();
    await expect(choice(current)).toBeFocused();
    expect((await run("access-ended", "", "--after-end")).state).toBe("waiting");
    await pick(any);

    // Replacing the secret ends the grant: the same run asks again.
    await app.evaluate(async (_electron, entry) => {
      const secrets = (globalThis as SecretsJourneyGlobal).secretsJourney.core.services.secrets;
      const [row] = (await secrets.view()).entries;
      if (!row) throw new Error("No secret row.");
      await secrets.put({
        ...entry,
        value: "invented-replacement-token",
        expectedVersion: row.version,
        expectedRevision: row.revision,
      });
    }, entry);
    await expect(choice(current)).toBeChecked();
    const third = await run("access-3", "deploy-task", "--other-run");
    expect(third.state).toBe("waiting");
    expect(readFileSync(marker, "utf8")).toBe(`ran ${token}\n`.repeat(3));
  } finally {
    await launched.close();
  }
});
