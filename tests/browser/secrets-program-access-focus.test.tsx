import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import * as m from "../../src/shared/i18n/messages.generated";
import { SECRETS_WORDS } from "../../src/shared/secrets";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { APP_WINDOW, openWindow } from "./window";

// Intent: removing a saved decision (docs/secrets.md, "Decisions") must leave focus on the Secrets
// heading, never move it into another secret's Program access choices, even when a secret's
// reference is `row`, the word the removal's own key starts with.
test("removing a saved decision never moves focus into a secret named row", async () => {
  await page.viewport(APP_WINDOW.width, APP_WINDOW.height);
  const home = freshHome();
  const revision = "a".repeat(64);
  const entry = (ref: string, label: string) => ({
    ref,
    label,
    version: 1,
    revision,
    updatedAt: 1,
    environment: "Production",
    access: "any" as const,
    lastRequest: null,
  });
  let rules = [{ id: "keep-asking", effect: "ask" as const, secret: "deploy-key" }];
  let question: {
    about: { kind: "rule"; rule: string };
    title: string;
    lines: string[];
    confirm: { label: string; pass: string };
    keep: { label: string; pass: string };
  } | null = null;
  const view = () => ({
    availability: "available" as const,
    home: "home-1",
    offeredCard: null,
    question,
    entries: [entry("row", "Row secret"), entry("deploy-key", "Deploy key")],
    workComputers: [],
    uses: [],
    rules,
    history: [],
    historyBytes: 0,
    recoveryAvailable: true,
    reads: [],
    devices: [],
    allows: "here" as const,
    install: "other" as const,
    signedRemovalsHere: false,
    message: null,
  });
  const bridge = fakeBridge({
    ...home,
    "inf:secrets:shown": { shown: true },
    "inf:secrets:view": () => view(),
    "inf:secrets:action": (action) => {
      if (action.kind === "save-rules") {
        question = {
          about: { kind: "rule", rule: "keep-asking" },
          title: "Remove this decision?",
          lines: ["Deploy key asks every time."],
          confirm: { label: "Remove decision", pass: "confirm-pass" },
          keep: { label: "Keep decision", pass: "keep-pass" },
        };
      } else if (action.kind === "answer") {
        if (action.pass === "confirm-pass") rules = [];
        question = null;
      }
      return view();
    },
    "inf:devices:this-mac": { role: "home", left: null },
  });
  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
  await userEvent.click(page.getByRole("tab", { name: "Secrets", exact: true }));
  const row = page.getByRole("listitem").filter({ hasText: "Deploy key" }).first();
  await userEvent.click(row.getByText("Deploy key", { exact: true }));
  const other = page.getByRole("listitem").filter({ hasText: "Row secret" }).first();
  await userEvent.click(other.getByText("Row secret", { exact: true }));

  await userEvent.click(page.getByRole("button", { name: SECRETS_WORDS.remove, exact: true }));
  await userEvent.click(page.getByRole("button", { name: "Remove decision", exact: true }));
  await expect.element(page.getByText("Remove this decision?")).not.toBeInTheDocument();
  const rowChoices = document.querySelector('[data-secret-asks="access:row"]');
  expect(rowChoices).not.toBeNull();
  expect(rowChoices?.contains(document.activeElement)).toBe(false);
});
