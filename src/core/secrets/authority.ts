import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { RemoteApprovals, type RemoteDecision } from "./approvals";
import {
  type CustodyRead,
  canonical,
  type RootKeys,
  type SecretCustody,
  sha256,
  writePrivateFile,
} from "./custody";
import { validRef } from "./vault";

export type RuleEffect = "never" | "ask" | "allow";

/**
 * One saved rule. `operation` is the operation key of a prepared recipient
 * (`recipient.ts`): the bound program, its snapshot digests, arguments, working
 * folder, variable mapping and delivery. Never and Ask may name no operation
 * (every use of that secret); Allow always names one - there is no wildcard Allow.
 */
export type Rule = {
  id: string;
  effect: RuleEffect;
  secret: string;
  operation?: string;
  /** The run in words, as its approval card named it (`runWords`); the page shows it, and it is never parsed. */
  note?: string;
  /**
   * An Ask every time chosen as a secret's Program access (docs/secrets.md,
   * "Program access"). It is an ordinary Ask with no operation, so a build
   * that predates the setting still asks; only Settings lists it, as the
   * setting, and no approval card's Always allow drops it.
   */
  setting?: true;
};

/**
 * Allow any program on this computer, for one secret record: the revision is
 * the sealed record's, so a replaced or recreated secret matches no grant and
 * needs no authority write to lose it. `computers` adds the computers that run
 * work it also covers: every one, including any paired later, or these device
 * ids. Absent, it covers this computer alone, as a grant saved before it did.
 */
export type AnyProgramGrant = {
  secret: string;
  revision: string;
  computers?: "all" | string[];
};

/**
 * A device enrolled to approve from elsewhere (docs/secrets.md, "Remote
 * decisions"): a P-256 public key held for this purpose alone, not the
 * device's paired-view identity. `generation` rises on every re-enrollment so
 * a decision signed under an older enrollment is refused.
 */
export type ApprovalDevice = {
  device: string;
  label: string;
  generation: number;
  /** SPKI DER, base64. */
  publicKey: string;
  /**
   * The paired device whose request offered this key, so Settings -> Devices
   * shows its switch and signed removals require that authenticated caller.
   * Pairing alone grants nothing without the enrolled key; older keys omit it.
   */
  paired?: string;
};

/** The protected record that produces authority: rules, approval devices and the home they bind to. */
export type Authority = {
  /** This enforcing home. A remote decision names it, so it cannot be replayed at another. */
  home: string;
  revision: number;
  rules: Rule[];
  devices: ApprovalDevice[];
  /** Absent when no secret allows any program, so records without one keep their bytes. */
  any?: AnyProgramGrant[];
};

export type Evaluation = {
  effect: RuleEffect;
  matched: string[];
  /** With an `allow`: the secrets it met only through Allow any program, never a saved Allow. */
  any?: string[];
};

type Head = { revision: number; digest: string };
type Stored = { authority: Authority; mac: string };

// Only this process can still finish its native writes. Reopening an owner
// is not restarting that writer; keep its candidate until the head confirms it.
const pendingWrites = new Set<string>();

/**
 * The authority record (docs/secrets.md, "Protected rules"). Its check is
 * keyed by custody and its head - revision and digest - lives in custody too,
 * so an agent-written file, an edited one or an older valid one is refused:
 * rules then answer `tampered` and every use is unavailable until the captain
 * restores a backup or starts over, each under fresh authentication (owned by
 * ProtectedSecrets). Saving writes the next record, moves the head, then
 * renames, so an interruption leaves one record that matches the head.
 */
export class ProtectedAuthority {
  /** A lost reply or failed rename needs reopening, never another save over the pending record. */
  private uncertain = false;
  private constructor(
    private readonly dir: string,
    private readonly keys: RootKeys,
    private readonly custody: SecretCustody,
    private current: Authority,
  ) {}

  static async load(
    dir: string,
    keys: RootKeys,
    custody: SecretCustody,
  ): Promise<ProtectedAuthority | "tampered" | "locked" | "unavailable"> {
    let head: CustodyRead;
    try {
      head = await custody.read("authority-head");
    } catch {
      return "unavailable";
    }
    if (head.kind === "locked" || head.kind === "unavailable") return head.kind;
    const file = join(dir, "authority.json");
    const next = join(dir, "authority.next.json");
    const stored = await readStored(file);
    if (head.kind === "absent") {
      // A first open: no head was ever stored. A record without a head was not
      // written here. A pending record may still acquire its native head
      // after a lost response; absence now is not a definite write refusal.
      if (stored !== undefined || (await exists(file))) return "tampered";
      if (await exists(next)) {
        if (pendingWrites.has(await realpath(dir))) return "unavailable";
        // A prior process stopped before committing the first authority.
        // Do not replay that candidate; initialize a new, empty authority.
        await rm(next);
      }
      const fresh: Authority = { home: randomUUID(), revision: 0, rules: [], devices: [] };
      const authority = new ProtectedAuthority(dir, keys, custody, fresh);
      return (await authority.write(fresh)) === "stored" ? authority : "unavailable";
    }
    let expected: Head;
    try {
      expected = JSON.parse(head.bytes.toString("utf8")) as Head;
    } catch {
      return "tampered";
    }
    const matches = (candidate: Stored | undefined) =>
      candidate !== undefined &&
      keys.verify("authority", canonical(candidate.authority), candidate.mac) &&
      candidate.authority.revision === expected.revision &&
      sha256(canonical(candidate.authority)) === expected.digest &&
      validAuthority(candidate.authority);
    const pending = await readStored(next);
    if (matches(stored)) {
      if (await exists(next)) {
        if (pendingWrites.has(await realpath(dir))) return "unavailable";
        // The prior writer has stopped and the readable head still commits
        // this record. Drop its unconfirmed successor, never retry its save.
        await rm(next);
      }
      return new ProtectedAuthority(dir, keys, custody, (stored as Stored).authority);
    }
    if (matches(pending)) {
      await rename(next, file);
      pendingWrites.delete(await realpath(dir));
      return new ProtectedAuthority(dir, keys, custody, (pending as Stored).authority);
    }
    return "tampered";
  }

  get authority(): Authority {
    return structuredClone(this.current);
  }

  /** What the captain approves before a save: the digest of the next revision. */
  proposal(next: Pick<Authority, "rules" | "devices" | "any">): {
    authority: Authority;
    digest: string;
  } {
    // Every change but Program access leaves the grants as they are.
    const any = next.any ?? this.current.any;
    const authority: Authority = {
      home: this.current.home,
      revision: this.current.revision + 1,
      rules: next.rules,
      devices: next.devices,
      ...(any?.length ? { any } : {}),
    };
    return { authority, digest: sha256(canonical(authority)) };
  }

  /** The challenge is held by its Settings question, separately from use approvals. */
  removal(
    next: Pick<Authority, "rules" | "devices">,
    paired: string,
    expires: number,
    now: () => number,
  ) {
    const current = this.current;
    if (!paired || !current.devices.some((device) => device.paired === paired)) return undefined;
    if (
      next.rules.length + next.devices.length !==
        current.rules.length + current.devices.length - 1 ||
      !isSubsequence(current.rules, next.rules) ||
      !isSubsequence(current.devices, next.devices)
    )
      return undefined;
    const { authority, digest } = this.proposal(structuredClone(next));
    const request = `authority:${randomUUID()}`;
    const remote = new RemoteApprovals(now);
    const challenge = remote.challenge(request, digest, expires);
    if (!challenge) return undefined;
    return {
      authority,
      challenge: { ...challenge, request, home: current.home, digest },
      consume: (proof: RemoteDecision | undefined) => {
        if (this.current !== current) return false;
        const devices = this.current.devices.filter((device) => device.paired === paired);
        return !!remote.consume(proof, { home: current.home, request, digest, devices });
      },
    };
  }

  /** Save a revision the caller has already checked fresh authentication for. */
  async save(authority: Authority): Promise<"stored" | "invalid" | "locked" | "unavailable"> {
    if (authority.home !== this.current.home || authority.revision !== this.current.revision + 1)
      return "invalid";
    if (!validAuthority(authority)) return "invalid";
    const written = await this.write(authority);
    if (written === "stored") this.current = structuredClone(authority);
    return written;
  }

  /**
   * Never precedes Ask, then Allow; every required secret must pass; no match
   * asks. A run may answer to more than one key (`PreparedRecipient.operations`):
   * a rule naming any of them meets it. `revisions` is each secret's current
   * record revision, given only for a program run, the one delivery Allow any
   * program covers; `computer` is the computer that runs work it runs on, and
   * absent means this one.
   */
  evaluate(
    secrets: string[],
    operation: string | readonly string[],
    revisions?: ReadonlyMap<string, string>,
    computer?: string,
  ): Evaluation {
    return evaluateRules(
      this.current.rules,
      secrets,
      operation,
      anyOf(this.current, revisions, computer),
    );
  }

  /** Whether Ask every time is set for any of these secrets. */
  asksEveryTime(secrets: readonly string[]): boolean {
    return this.current.rules.some(
      (rule) => rule.setting === true && secrets.includes(rule.secret),
    );
  }

  private async write(authority: Authority): Promise<"stored" | "locked" | "unavailable"> {
    if (this.uncertain) throw new Error("Reopen Secrets to reconcile the pending authority write.");
    const text = canonical(authority);
    const stored: Stored = { authority, mac: this.keys.mac("authority", text) };
    const next = join(this.dir, "authority.next.json");
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const home = await realpath(this.dir);
    if (pendingWrites.has(home))
      throw new Error("Reopen Secrets to reconcile the pending authority write.");
    pendingWrites.add(home);
    let attempted = false;
    try {
      await writePrivateFile(next, JSON.stringify(stored));
      attempted = true;
      const moved = await this.custody.write(
        "authority-head",
        Buffer.from(JSON.stringify({ revision: authority.revision, digest: sha256(text) })),
      );
      if (moved !== "stored") {
        await rm(next, { force: true });
        pendingWrites.delete(home);
        return moved;
      }
      await rename(next, join(this.dir, "authority.json"));
      pendingWrites.delete(home);
      return "stored";
    } catch (error) {
      this.uncertain = attempted;
      if (!attempted) pendingWrites.delete(home);
      throw error;
    }
  }
}

/** A secret's Program access as saved; a grant for another record of it reads as current approvals. */
export function accessOf(
  authority: Authority,
  secret: string,
  revision: string,
): "current" | "ask" | "any" {
  if (authority.rules.some((rule) => rule.setting === true && rule.secret === secret)) return "ask";
  return authority.any?.some((grant) => grant.secret === secret && grant.revision === revision)
    ? "any"
    : "current";
}

/** The grants whose secret is still the sealed record they were given for. */
export function liveGrants(
  grants: readonly AnyProgramGrant[],
  entries: readonly { ref: string; revision: string }[],
): AnyProgramGrant[] {
  return grants.filter((grant) =>
    entries.some((entry) => entry.ref === grant.secret && entry.revision === grant.revision),
  );
}

/**
 * The secrets whose Program access differs between two authorities: their
 * setting-marked Ask rules and their grants. A prepared use of one of them
 * must not survive a change away and back, whose decision reads the same.
 */
export function programAccessChanged(before: Authority, after: Authority): Set<string> {
  const marks = (authority: Authority) =>
    new Map<string, string>([
      ...authority.rules
        .filter((rule) => rule.setting === true)
        .map((rule) => [canonical(rule), rule.secret] as [string, string]),
      ...(authority.any ?? []).map((grant) => [canonical(grant), grant.secret] as [string, string]),
    ]);
  const was = marks(before);
  const now = marks(after);
  const changed = new Set<string>();
  for (const [mark, secret] of was) if (!now.has(mark)) changed.add(secret);
  for (const [mark, secret] of now) if (!was.has(mark)) changed.add(secret);
  return changed;
}

/** The computers that run work a secret's grant also covers, as saved; none for another record of it. */
export function computersOf(
  authority: Authority,
  secret: string,
  revision: string,
): "all" | string[] | undefined {
  return authority.any?.find((grant) => grant.secret === secret && grant.revision === revision)
    ?.computers;
}

/** The secrets whose granted record is the one in `revisions` and whose grant covers `computer`. */
function anyOf(
  authority: Authority,
  revisions?: ReadonlyMap<string, string>,
  computer?: string,
): ReadonlySet<string> {
  return new Set(
    (authority.any ?? [])
      .filter(
        (grant) =>
          revisions?.get(grant.secret) === grant.revision &&
          (computer === undefined ||
            grant.computers === "all" ||
            grant.computers?.includes(computer) === true),
      )
      .map((grant) => grant.secret),
  );
}

/** Metadata-only rehearsal and the live check share this one evaluation. */
export function evaluateRules(
  rules: Rule[],
  secrets: string[],
  operation: string | readonly string[],
  any: ReadonlySet<string> = new Set(),
): Evaluation {
  const keys: readonly string[] = typeof operation === "string" ? [operation] : operation;
  const matched: string[] = [];
  const granted: string[] = [];
  const effects = secrets.map((secret) => {
    const applies = rules.filter(
      (rule) =>
        rule.secret === secret && (rule.operation === undefined || keys.includes(rule.operation)),
    );
    for (const effect of ["never", "ask", "allow"] as const) {
      const hits = applies.filter((rule) => rule.effect === effect);
      if (hits.length > 0) {
        matched.push(...hits.map((rule) => rule.id));
        return effect;
      }
    }
    if (any.has(secret)) {
      granted.push(secret);
      return "allow" as const;
    }
    return "ask" as const;
  });
  const effect: RuleEffect =
    secrets.length === 0
      ? "ask"
      : effects.includes("never")
        ? "never"
        : effects.every((one) => one === "allow")
          ? "allow"
          : "ask";
  return {
    effect,
    matched: [...new Set(matched)],
    ...(effect === "allow" && granted.length > 0 ? { any: [...new Set(granted)] } : {}),
  };
}

function validAuthority(authority: Authority): boolean {
  const ids = new Set<string>();
  const devices = new Set<string>();
  return (
    typeof authority.home === "string" &&
    authority.home.length > 0 &&
    Number.isInteger(authority.revision) &&
    authority.revision >= 0 &&
    Array.isArray(authority.rules) &&
    authority.rules.every((rule) => {
      const fresh = typeof rule.id === "string" && rule.id.length > 0 && !ids.has(rule.id);
      ids.add(rule.id);
      return (
        fresh &&
        ["never", "ask", "allow"].includes(rule.effect) &&
        validRef(rule.secret) &&
        (rule.operation === undefined || /^[0-9a-f]{64}$/.test(rule.operation)) &&
        (rule.effect !== "allow" || rule.operation !== undefined) &&
        (rule.note === undefined || typeof rule.note === "string") &&
        (rule.setting === undefined ||
          (rule.setting === true && rule.effect === "ask" && rule.operation === undefined))
      );
    }) &&
    validGrants(authority.any) &&
    Array.isArray(authority.devices) &&
    authority.devices.every((device) => {
      const fresh = typeof device.device === "string" && !devices.has(device.device);
      devices.add(device.device);
      return (
        fresh &&
        device.device.length > 0 &&
        typeof device.label === "string" &&
        Number.isInteger(device.generation) &&
        device.generation > 0 &&
        typeof device.publicKey === "string" &&
        device.publicKey.length > 0 &&
        (device.paired === undefined ||
          (typeof device.paired === "string" && device.paired.length > 0))
      );
    })
  );
}

function validGrants(grants: Authority["any"]): boolean {
  if (grants === undefined) return true;
  const seen = new Set<string>();
  return (
    Array.isArray(grants) &&
    grants.length > 0 &&
    grants.every((grant) => {
      const fresh = validRef(grant.secret) && !seen.has(grant.secret);
      seen.add(grant.secret);
      return fresh && /^[0-9a-f]{64}$/.test(grant.revision) && validComputers(grant.computers);
    })
  );
}

function validComputers(computers: AnyProgramGrant["computers"]): boolean {
  if (computers === undefined || computers === "all") return true;
  return (
    Array.isArray(computers) &&
    computers.length > 0 &&
    new Set(computers).size === computers.length &&
    computers.every((id) => /^[A-Za-z0-9-]{1,64}$/.test(id))
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readStored(path: string): Promise<Stored | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Stored;
    return parsed && typeof parsed === "object" && parsed.authority ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Unchanged members must keep their order and multiplicity as well as their fields. */
function isSubsequence<T>(current: readonly T[], next: readonly T[]): boolean {
  let at = 0;
  for (const member of current) {
    if (at < next.length && canonical(member) === canonical(next[at])) at += 1;
  }
  return at === next.length;
}
