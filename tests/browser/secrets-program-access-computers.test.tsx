import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import * as m from "../../src/shared/i18n/messages.generated";
import { SECRETS_CREW_OFF_WORDS } from "../../src/shared/secrets";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { APP_WINDOW, openWindow } from "./window";

// Intent: Program access (docs/secrets.md): where this computer confirms, a secret with Allow any
// program names the computers that run work, and choosing All, one computer or fewer sends exactly
// that choice for the secret's current revision.
test("where this computer confirms, the computer choices send what the person picks", async () => {
  await page.viewport(APP_WINDOW.width, APP_WINDOW.height);
  const home = freshHome();
  const build = { id: "build-mac", label: "Build Mac" };
  const studio = { id: "studio-mac", label: "Studio Mac" };
  const revision = "a".repeat(64);
  let computers: "all" | string[] | undefined;
  const view = () => ({
    availability: "available" as const,
    home: "home-1",
    offeredCard: null,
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
      if (action.kind === "set-access" && action.mode === "any") computers = action.computers;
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
  const buildBox = page.getByRole("checkbox", { name: build.label, exact: true });
  await expect.element(all).toBeEnabled();
  await expect.element(buildBox).toBeEnabled();
  await expect
    .element(page.getByRole("checkbox", { name: studio.label, exact: true }))
    .toBeEnabled();
  const asks = () => bridge.requests("inf:secrets:action").map(([action]) => action);

  await userEvent.click(buildBox);
  expect(asks().at(-1)).toEqual({
    kind: "set-access",
    ref: "release-key",
    revision,
    mode: "any",
    computers: [build.id],
  });
  await userEvent.click(all);
  expect(asks().at(-1)).toEqual({
    kind: "set-access",
    ref: "release-key",
    revision,
    mode: "any",
    computers: "all",
  });
  computers = "all";
  await expect.element(row.getByText(m.settingsSecretsAccessAnyNoteAll())).toBeVisible();
  await userEvent.click(buildBox);
  expect(asks().at(-1)).toEqual({
    kind: "set-access",
    ref: "release-key",
    revision,
    mode: "any",
    computers: [build.id],
  });
  expect(asks()).toHaveLength(3);
});
