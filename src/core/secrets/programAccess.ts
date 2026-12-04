import { randomUUID } from "node:crypto";
import * as m from "@shared/i18n/messages.generated";
import { secretName } from "@shared/secretNames";
import { SECRETS_WORDS, type SecretAction } from "@shared/secrets";
import { type AnyProgramGrant, type ApprovalDevice, accessOf, type Rule } from "./authority";
import type { ProtectedSecrets } from "./protected";
import { identitiesOf } from "./settingsUseView";

/** What the Settings controller lends Program access: its status line, its question on a row and its confirmed authority save. */
export type ProgramAccessHost = {
  say: (message: string) => void;
  ask: (
    ref: string,
    title: string,
    lines: string[],
    confirm: { label: string; run: () => Promise<void> },
    keep: string,
  ) => void;
  save: (
    rules: Rule[],
    devices: ApprovalDevice[],
    reason: string,
    revision: number,
    any: AnyProgramGrant[],
  ) => Promise<boolean>;
};

/**
 * Program access on a secret's row (docs/secrets.md, "Program access"): asked
 * in place, then saved as the next authority under this computer's own
 * confirmation. The question binds the secret's record and the authority
 * revision it was asked at, so a replaced secret or any other saved change
 * since saves nothing.
 */
export async function offerProgramAccess(
  owner: { protected: ProtectedSecrets },
  action: Extract<SecretAction, { kind: "set-access" }>,
  host: ProgramAccessHost,
): Promise<void> {
  const authority = owner.protected.authority();
  const entries = await owner.protected.metadata();
  const entry = entries.find((one) => one.ref === action.ref && one.discoverable);
  if (!authority || !entry || entry.revision !== action.revision) {
    host.say(SECRETS_WORDS.stale);
    return;
  }
  if (accessOf(authority, entry.ref, entry.revision) === action.mode) return;
  const computer = m.placeThisComputer();
  const name = secretName(identitiesOf(entries), entry.ref);
  const lines = {
    current: m.settingsSecretsAccessLineCurrent(),
    ask: m.settingsSecretsAccessLineAsk(),
    any: m.settingsSecretsAccessLineAny({ computer }),
  }[action.mode];
  const confirm = async () => {
    const now = owner.protected.authority();
    const fresh = (await owner.protected.metadata()).find((one) => one.ref === entry.ref);
    if (!now || now.revision !== authority.revision || fresh?.revision !== entry.revision) {
      host.say(m.settingsSecretsAccessUnchanged());
      return;
    }
    const other = now.rules.filter((rule) => !(rule.setting && rule.secret === entry.ref));
    const rules: Rule[] =
      action.mode === "ask"
        ? [...other, { id: randomUUID(), effect: "ask", secret: entry.ref, setting: true }]
        : other;
    const any = (now.any ?? []).filter((grant) => grant.secret !== entry.ref);
    if (action.mode === "any") any.push({ secret: entry.ref, revision: entry.revision });
    const saved = await host.save(
      rules,
      now.devices,
      m.settingsSecretsAccessReason({ name, computer }),
      now.revision,
      any,
    );
    host.say(saved ? m.settingsSecretsAccessSaved() : m.settingsSecretsAccessUnchanged());
  };
  host.ask(
    entry.ref,
    m.settingsSecretsAccessTitle({ name }),
    [lines, m.settingsSecretsAccessConfirmLine({ computer })],
    { label: m.settingsSecretsAccessConfirm(), run: confirm },
    m.settingsSecretsAccessKeep(),
  );
}
