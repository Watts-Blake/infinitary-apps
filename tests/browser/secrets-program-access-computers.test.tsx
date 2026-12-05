import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import * as m from "../../src/shared/i18n/messages.generated";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { APP_WINDOW, openWindow } from "./window";

// Intent: Program access (docs/secrets.md): where this computer confirms, a secret with Allow any
// program names the computers that run work, and choosing All, one computer or fewer sends exactly
// that choice for the secret's current revision, asks first, and shows the new scope only once the
// person confirms.
test("where this computer confirms, a computer choice shows only after the person confirms", async () => {
  await page.viewport(APP_WINDOW.width, APP_WINDOW.height);
  const home = freshHome();
  const build = { id: "build-mac", label: "Build Mac" };
  const studio = { id: "studio-mac", label: "Studio Mac" };
  const revision = "a".repeat(64);
  let computers: "all" | string[] | undefined;
  let waiting: { computers: "all" | string[] | undefined } | null = null;
  const view = () => ({
    availability: "available" as const,
    home: "home-1",
    offeredCard: null,
    ...(waiting
      ? {
          question: {
            about: { kind: "access" as const, ref: "release-key" },
            title: "Change who can use this secret?",
            lines: ["Confirm on this computer."],
            confirm: { label: "Change access", pass: "confirm-pass" },
            keep: { label: "Keep as it is", pass: "keep-pass" },
          },
        }
      : {}),
    entries: [
      {
        ref: "release-key",
        label: "App Store Connect key",
        version: 1,
        revision,
        updatedAt: 1,
        environment: "Production",
        access: "any" as const,
        ...(computers ? { computers } : {}),
        lastRequest: null,
      },
    ],
    workComputers: [build, studio],
    uses: [],
    rules: [],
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
      if (action.kind === "set-access" && action.mode === "any") {
        waiting = { computers: action.computers };
      } else if (action.kind === "answer") {
        if (action.pass === "confirm-pass" && waiting) computers = waiting.computers;
        waiting = null;
      }
      return view();
    },
    "inf:devices:this-mac": { role: "home", left: null },
  });
  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
  await userEvent.click(page.getByRole("tab", { name: "Secrets", exact: true }));
  const row = page.getByRole("listitem").filter({ hasText: "App Store Connect key" });
  await userEvent.click(row.getByText("App Store Connect key", { exact: true }));

  const all = page.getByRole("checkbox", {
    name: m.settingsSecretsAccessComputersAll(),
    exact: true,
  });
  const buildBox = page.getByRole("checkbox", {
    name: build.label,
    exact: true,
  });
  await expect.element(all).toBeEnabled();
  await expect.element(buildBox).toBeEnabled();
  await expect
    .element(page.getByRole("checkbox", { name: studio.label, exact: true }))
    .toBeEnabled();
  const asks = () => bridge.requests("inf:secrets:action").map(([action]) => action);
  const confirm = () =>
    userEvent.click(page.getByRole("button", { name: "Change access", exact: true }));
  const choose = (picked: "all" | string[]) => ({
    kind: "set-access",
    ref: "release-key",
    revision,
    mode: "any",
    computers: picked,
  });

  await userEvent.click(buildBox);
  expect(asks().at(-1)).toEqual(choose([build.id]));
  await expect.element(page.getByText("Change who can use this secret?")).toBeVisible();
  await expect.element(buildBox).not.toBeChecked();
  await confirm();
  await expect.element(buildBox).toBeChecked();

  await userEvent.click(all);
  expect(asks().at(-1)).toEqual(choose("all"));
  await expect.element(page.getByText("Change who can use this secret?")).toBeVisible();
  await expect.element(all).not.toBeChecked();
  await expect.element(buildBox).toBeChecked();
  await confirm();
  await expect.element(all).toBeChecked();
  await expect.element(row.getByText(m.settingsSecretsAccessAnyNoteAll())).toBeVisible();

  await userEvent.click(buildBox);
  expect(asks().at(-1)).toEqual(choose([build.id]));
  await expect.element(page.getByText("Change who can use this secret?")).toBeVisible();
  await expect.element(all).toBeChecked();
  await confirm();
  await expect.element(all).not.toBeChecked();
  await expect.element(buildBox).toBeChecked();
  expect(asks().filter((one) => one.kind === "set-access")).toHaveLength(3);
});
