import {
  chmodSync,
  fsyncSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { appPathsFor, crewmatePlacedDir } from "../paths";
import { type CallLine, PlacedLedger } from "./placedLedger";
import { loadPlaced } from "./placedState";
import { WorkDevices } from "./workDevices";

vi.mock("node:fs", { spy: true });

const progress: CallLine = {
  callId: "progress-kept",
  channel: "inf:work:progress",
  after: 3,
  answer: { ok: true },
};
const refused: CallLine = {
  callId: progress.callId,
  channel: progress.channel,
  after: 4,
  error: "The task has closed.",
};

/** A legacy row as an earlier home wrote it, before reads stopped going to the log. */
function line(call: CallLine): string {
  return `${JSON.stringify(call)}\n`;
}

describe("a placed task's kept answers", () => {
  // INF-6032: a missing log is the only no-history case that permits a new write.
  it("holds none before its first answer, and keeps that answer for the next read", async () => {
    const dir = join(scratchDir("placed-ledger-"), "placed");
    const ledger = new PlacedLedger(dir);
    await expect(ledger.answered(progress.callId)).resolves.toBeUndefined();
    await expect(ledger.reports(0)).resolves.toEqual([]);
    await ledger.keep(progress);
    await expect(ledger.answered(progress.callId)).resolves.toEqual(progress);
    await expect(new PlacedLedger(dir).answered(progress.callId)).resolves.toEqual(progress);
  });

  // INA-62: a readable but unsynced answer must not stand for a durable one.
  it("syncs a failed append before serving its answer, but does not sync ordinary reads", async () => {
    const dir = scratchDir("placed-ledger-");
    const ledger = new PlacedLedger(dir);
    const sync = vi.mocked(fsyncSync);
    const failed = new Error("The placed callback's disk did not sync.");
    const failSync = () => {
      throw failed;
    };
    const earlier = { ...progress, callId: "earlier-progress" };
    await ledger.keep(earlier);
    try {
      sync.mockImplementationOnce(failSync);
      await expect(ledger.keep(progress)).rejects.toBe(failed);
      expect(readFileSync(ledger.callsFile, "utf8")).toBe(line(earlier) + line(progress));
      sync.mockImplementationOnce(failSync);
      await expect(ledger.answered(progress.callId)).rejects.toBe(failed);
      await expect(ledger.answered(progress.callId)).resolves.toEqual(progress);
      sync.mockClear();
      await expect(new PlacedLedger(dir).answered(progress.callId)).resolves.toEqual(progress);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      sync.mockReset();
    }
  });

  it("fails to answer or keep while its file cannot be read, and answers once it can", async () => {
    const dir = scratchDir("placed-ledger-");
    const ledger = new PlacedLedger(dir);
    // A directory where the file belongs cannot be read as a log.
    mkdirSync(ledger.callsFile);
    await expect(ledger.answered(progress.callId)).rejects.toMatchObject({ code: "EISDIR" });
    await expect(ledger.reports(0)).rejects.toMatchObject({ code: "EISDIR" });
    await expect(ledger.keep(refused)).rejects.toMatchObject({ code: "EISDIR" });
    rmSync(ledger.callsFile, { recursive: true });
    writeFileSync(ledger.callsFile, line(progress));
    await expect(ledger.answered(progress.callId)).resolves.toEqual(progress);
    await expect(ledger.reports(0)).resolves.toEqual([]);
  });

  // Windows has no write-only file, and root reads any file.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps no refusal over an answer it could not read",
    async () => {
      const ledger = new PlacedLedger(scratchDir("placed-ledger-"));
      writeFileSync(ledger.callsFile, line(progress));
      chmodSync(ledger.callsFile, 0o200);
      try {
        await expect(ledger.answered(progress.callId)).rejects.toMatchObject({ code: "EACCES" });
        await expect(ledger.keep(refused)).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        chmodSync(ledger.callsFile, 0o600);
      }
      expect(readFileSync(ledger.callsFile, "utf8")).toBe(line(progress));
      await expect(ledger.answered(progress.callId)).resolves.toEqual(progress);
    },
  );

  // SCR-1599: roster and close checks only need the task's event checkpoint.
  it("loads a task's saved place without opening its callback history", () => {
    const paths = appPathsFor(scratchDir("placed-startup-"));
    const ledger = new PlacedLedger(crewmatePlacedDir(paths, "task-footer"));
    ledger.keepPlace(17, 14);
    mkdirSync(ledger.callsFile);
    const errors: string[] = [];
    const placed = loadPlaced(
      new Map(),
      "task-footer",
      "work-computer",
      { paths, devices: new WorkDevices(), now: Date.now },
      (error) => errors.push(error),
    );
    expect(placed).toMatchObject({ through: 17, kept: 17, ended: 14 });
    expect(errors).toEqual([]);
  });

  // SCR-1599: old task-query results must not hide durable callbacks or unfinished reports.
  it("seeks kept answers and unfinished reports across legacy reads and a torn line", async () => {
    const dir = scratchDir("placed-ledger-");
    const ledger = new PlacedLedger(dir);
    const oldReport = {
      callId: "report-finished",
      channel: "inf:work:report",
      after: 7,
      report: { text: "The earlier footer is done." },
    };
    const report = {
      callId: "report-ongoing",
      channel: "inf:work:report",
      after: 8,
      report: { text: "Vérifié : le pied de page reste lisible. ".repeat(3_000) },
    };
    const legacyRead = {
      callId: "read-task",
      channel: "inf:work:tasks",
      after: 8,
      answer: { rows: [{ title: "Fix the footer", goal: report.report.text }], total: 1 },
    };
    const torn = '{"callId":"next-progress","channel":"inf:work:pro';
    const kept = line(oldReport) + line(legacyRead) + line(report) + line(progress) + torn;
    writeFileSync(ledger.callsFile, kept);

    await expect(ledger.reports(8)).resolves.toEqual([{ callId: report.callId, after: 8 }]);
    await expect(ledger.answered(report.callId)).resolves.toEqual(report);
    await expect(ledger.answered(legacyRead.callId)).resolves.toBeUndefined();
    await expect(ledger.answered("next-progress")).resolves.toBeUndefined();
    const next = { ...progress, callId: "next-progress" };
    await ledger.keep(next);
    await expect(ledger.answered(next.callId)).resolves.toEqual(next);
    await expect(new PlacedLedger(dir).answered(next.callId)).resolves.toEqual(next);
    expect(readFileSync(ledger.callsFile, "utf8")).toBe(`${kept}\n${line(next)}`);
  });

  // The outside-data retention contract must not return words removed by an atomic replacement.
  it("uses the replacement offsets even when a lookup is already waiting on the old index", async () => {
    const dir = scratchDir("placed-ledger-");
    const ledger = new PlacedLedger(dir);
    const before = {
      ...progress,
      callId: "integration-read",
      channel: "inf:work:use-integration",
      answer: { data: { subject: "Invoice for the footer work" } },
    };
    const after = { ...before, answer: { data: { subject: "[removed after 30 days]" } } };
    await ledger.keep(before);
    await ledger.keep(progress);
    const pending = ledger.answered(progress.callId);
    const replacement = join(dir, "calls.replacement");
    writeFileSync(replacement, line(after) + line(progress));
    renameSync(replacement, ledger.callsFile);
    ledger.reread();
    await expect(pending).resolves.toEqual(progress);
    await expect(ledger.answered(before.callId)).resolves.toEqual(after);
  });

  // INA-62: a replaced log of the same size does not inherit a known-complete tail.
  it("starts a fresh line in a same-size replacement missing its final newline", async () => {
    const dir = scratchDir("placed-ledger-");
    const ledger = new PlacedLedger(dir);
    await ledger.keep(progress);
    const moved = { ...progress, callId: "progress-moved" };
    const replacement = join(dir, "calls.replacement");
    const withoutNewline = JSON.stringify(moved);
    expect(Buffer.byteLength(withoutNewline)).toBe(Buffer.byteLength(line(progress)));
    writeFileSync(replacement, withoutNewline);
    renameSync(replacement, ledger.callsFile);
    ledger.reread();

    const next = { ...progress, callId: "next-progress" };
    await ledger.keep(next);
    await expect(ledger.answered(next.callId)).resolves.toEqual(next);
    const reopened = new PlacedLedger(dir);
    await expect(reopened.answered(moved.callId)).resolves.toEqual(moved);
    await expect(reopened.answered(next.callId)).resolves.toEqual(next);
  });
});
