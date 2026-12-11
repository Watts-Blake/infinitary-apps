import {
  closeSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";

export type LogSpan = { offset: number; length: number };
type CompleteTail = Pick<Stats, "dev" | "ino" | "size">;

/**
 * One append-only JSON-lines file that a quit or crash may cut mid-line:
 * the one writer of the home's ledger for a conversation on another
 * computer (`PlacedLedger`) and of that computer's own orders
 * (`PlacedTasks`). That computer's outbox is only read through it: its
 * own thread writes it (`OutboxWriter`).
 *
 * - A line is one JSON value; a line that does not parse is one a stop cut
 *   short, and is read as absent.
 * - An append after a cut line starts on a fresh line, so the new line is
 *   never glued onto the cut one and lost with it at the next read.
 * - An append is synced to disk before it returns, so a line read as kept
 *   is one a power loss keeps too.
 */
export class AppendLog {
  // A replacement can have the same size without ending at a line boundary.
  private completeTail: CompleteTail | undefined;
  private needsSync = false;

  constructor(
    readonly file: string,
    /** The file's permissions when this log creates it. */
    private readonly mode = 0o600,
  ) {}

  /** Each whole line that `parse` accepts, oldest first; a missing file holds none. */
  read<T>(parse: (value: unknown) => T | undefined): T[] {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      // Only a missing file holds no lines. Read as empty, an unreadable one
      // would answer as if nothing were kept and append to lines never read.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const values: T[] = [];
    for (const line of text.split("\n")) {
      const value = parseLine(line, parse);
      if (value !== undefined) values.push(value);
    }
    return values;
  }

  /** Visits parsed lines without retaining them or holding the event loop for the whole file. */
  async scan<T>(
    parse: (value: unknown) => T | undefined,
    visit: (value: T, span: LogSpan) => void,
  ): Promise<void> {
    this.syncFailedAppend();
    const file = await open(this.file, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!file) return;
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      let start = 0;
      const carried: Buffer[] = [];
      const take = (tail: Buffer, end: number) => {
        const bytes = carried.length ? Buffer.concat([...carried, tail]) : tail;
        carried.length = 0;
        const value = parseLine(bytes.toString("utf8"), parse);
        if (value !== undefined) visit(value, { offset: start, length: end - start });
        start = end + 1;
      };
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        if (bytesRead === 0) break;
        const bytes = buffer.subarray(0, bytesRead);
        let from = 0;
        for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, from)) {
          take(bytes.subarray(from, end), offset + end);
          from = end + 1;
        }
        if (from < bytesRead) carried.push(Buffer.from(bytes.subarray(from)));
        offset += bytesRead;
      }
      if (start < offset) take(Buffer.alloc(0), offset);
    } finally {
      await file.close();
    }
  }

  /** Reads one indexed line; a short read cannot stand for a missing answer. */
  readAt<T>({ offset, length }: LogSpan, parse: (value: unknown) => T | undefined): T | undefined {
    const fd = openSync(this.file, "r");
    try {
      const bytes = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const got = readSync(fd, bytes, filled, length - filled, offset + filled);
        if (got === 0) throw new Error("The kept callback log ended before its indexed answer.");
        filled += got;
      }
      return parseLine(bytes.toString("utf8"), parse);
    } finally {
      closeSync(fd);
    }
  }

  /** Appends one line and returns its byte range only once it has been synced. */
  append(value: unknown): LogSpan {
    const known = this.completeTail;
    this.completeTail = undefined;
    mkdirSync(dirname(this.file), { recursive: true });
    const fd = openSync(this.file, "a+", this.mode);
    let tail: CompleteTail;
    let span: LogSpan;
    try {
      const { dev, ino, size } = fstatSync(fd);
      const complete = known?.dev === dev && known.ino === ino && known.size === size;
      const prefix = !complete && endsCut(fd, size) ? "\n" : "";
      const line = JSON.stringify(value);
      span = { offset: size + prefix.length, length: Buffer.byteLength(line) };
      this.needsSync = true;
      writeFileSync(fd, `${prefix}${line}\n`);
      fsyncSync(fd);
      this.needsSync = false;
      tail = { dev, ino, size: span.offset + span.length + 1 };
    } finally {
      closeSync(fd);
    }
    this.completeTail = tail;
    return span;
  }

  /** A failed append can leave a complete line in the kernel's cache. */
  private syncFailedAppend(): void {
    if (!this.needsSync) return;
    const fd = openSync(this.file, "r+");
    try {
      fsyncSync(fd);
      this.needsSync = false;
    } finally {
      closeSync(fd);
    }
  }
}

function parseLine<T>(line: string, parse: (value: unknown) => T | undefined): T | undefined {
  if (!line) return undefined;
  try {
    return parse(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** Whether the file's last byte ends a line short of its newline: a stop cut it. */
function endsCut(fd: number, size: number): boolean {
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  return last[0] !== 0x0a;
}
