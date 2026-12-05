import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import * as m from "../../src/shared/i18n/messages.generated";
import { SECRETS_CREW_OFF_WORDS } from "../../src/shared/secrets";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { APP_WINDOW, openWindow } from "./window";

// Intent: the Program access review requires unavailable choices when local
// confirmation is missing.
test("a home whose confirmation is elsewhere disables Program access choices and its end button", async () => {
  await page.viewport(APP_WINDOW.width, APP_WINDOW.height);
  const home = freshHome();
  const workComputer = { id: "build-mac", label: "Build Mac" };
  const bridge = fakeBridge({
    ...home,
    "inf:secrets:shown": { shown: true },
    "inf:secrets:view": {
      availability: "available",
      home: "home-1",
      offeredCard: null,
      entries: [
        {
          ref: "release-key",
          label: "App Store Connect key",
          version: 1,
          revision: "a".repeat(64),
          updatedAt: 1,
          environment: "Production",
          access: "any",
          computers: "all",
          lastRequest: null,
        },
      ],
      workComputers: [workComputer],
      uses: [],
      rules: [],
      history: [],
      historyBytes: 0,
      recoveryAvailable: true,
      reads: [],
      devices: [
        { device: "approval-phone", label: "Approval phone", generation: 1, code: "120340" },
      ],
      allows: "elsewhere",
      install: "other",
      signedRemovalsHere: false,
      message: null,
    },
    "inf:devices:this-mac": { role: "home", left: null },
  });
  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
  await userEvent.click(page.getByRole("tab", { name: "Secrets", exact: true }));
  const row = page.getByRole("listitem").filter({ hasText: "App Store Connect key" });
  await userEvent.click(row.getByText("App Store Connect key", { exact: true }));

  const current = page.getByRole("radio", { name: m.settingsSecretsAccessCurrent(), exact: true });
  const ask = page.getByRole("radio", { name: m.settingsSecretsAccessAsk(), exact: true });
  const allow = page.getByRole("radio", {
    name: m.settingsSecretsAccessAny({ computer: m.placeThisComputer() }),
    exact: true,
  });
  await expect.element(current).toBeDisabled();
  await expect.element(ask).toBeDisabled();
  await expect.element(allow).toBeDisabled();
  await expect
    .element(
      page.getByRole("checkbox", { name: m.settingsSecretsAccessComputersAll(), exact: true }),
    )
    .toBeDisabled();
  await expect
    .element(page.getByRole("checkbox", { name: workComputer.label, exact: true }))
    .toBeDisabled();
  const end = row.getByRole("button", { name: m.settingsSecretsAccessEnd(), exact: true });
  await expect.element(end).toBeDisabled();
  // Off is aria-disabled: End stays a Tab stop and its press does nothing. Tab from the
  // row's summary until End has focus, then press Enter and Space on it as a keyboard person would.
  const endElement = await end.element();
  const summary = (await row.element()).querySelector<HTMLElement>("summary");
  if (!summary) throw new Error("No row summary.");
  summary.focus();
  let stops = 0;
  do {
    await userEvent.tab();
    stops += 1;
  } while (document.activeElement !== endElement && stops < 40);
  expect(document.activeElement).toBe(endElement);
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard(" ");
  await expect.element(row.getByText(SECRETS_CREW_OFF_WORDS.note, { exact: true })).toBeVisible();
  expect(bridge.requests("inf:secrets:action")).toEqual([]);
});
