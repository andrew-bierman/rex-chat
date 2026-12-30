import fs from "node:fs";
import path from "node:path";

/** The first field of every journal. See rust/rat-core/src/lib.rs. */
const FORMAT = "rat-proof-1";
const FORMAT_BYTES = Buffer.from(FORMAT, "utf8");
/** Format, host, Rex session, pane and ACP session come before the turns. */
const HEADER_FIELDS = 5;
/** Far more than the header needs. */
const HEADER_READ_BYTES = 8 * 1024;
const HEADER_SCRATCH_BUF = Buffer.allocUnsafe(HEADER_READ_BYTES);
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
/** How much text stays in memory between reads. Anything past it is read again when needed. */
export const JOURNAL_CACHE_CHARS = 64 * 1024 * 1024;

export interface JournalTurn {
  prompt: string;
  reply: string;
}

export interface JournalHistory {
  turns: readonly JournalTurn[];
  /** When the journal last grew, in ms since the epoch. */
  updatedAtMs: number;
}

interface CachedJournal {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  /** End of the last complete turn, where the next read continues. */
  offset: number;
  headerRead: boolean;
  turns: JournalTurn[];
  chars: number;
}

/**
 * Reads the turns saved in owner journals, whether or not an owner is running.
 *
 * A journal is a series of NUL-terminated fields. The owner only appends, and
 * takes back at most an unanswered prompt, so a complete turn never changes and
 * each read continues after the last one.
 */
export class JournalStore {
  /** Least recently used first. */
  private readonly cache = new Map<string, CachedJournal>();
  private readonly reads = new Map<string, Promise<JournalHistory | null>>();
  private cachedChars = 0;

  constructor(
    private readonly sessionsDir: string,
    private readonly maxChars = JOURNAL_CACHE_CHARS,
  ) {}

  private pathOf(id: string): string {
    return path.join(this.sessionsDir, id, "journal");
  }

  /** When the journal last grew, or null when there is none. */
  async updatedAt(id: string): Promise<number | null> {
    try {
      const stat = await fs.promises.stat(this.pathOf(id));
      return stat.isFile() ? stat.mtimeMs : null;
    } catch {
      return null;
    }
  }

  /** The completed turns, or null when there is no readable journal. */
  read(id: string): Promise<JournalHistory | null> {
    const running = this.reads.get(id);
    if (running) return running;
    const read = this.load(id)
      .catch(() => {
        this.forget(id);
        return null;
      })
      .finally(() => {
        this.reads.delete(id);
      });
    this.reads.set(id, read);
    return read;
  }

  /** Drops what is held for sessions that no longer exist. */
  retain(ids: ReadonlySet<string>): void {
    for (const id of this.cache.keys()) {
      if (!ids.has(id)) this.forget(id);
    }
  }

  private forget(id: string): void {
    const entry = this.cache.get(id);
    if (!entry) return;
    this.cache.delete(id);
    this.cachedChars -= entry.chars;
  }

  private remember(id: string, entry: CachedJournal): void {
    this.cache.set(id, entry);
    this.cachedChars += entry.chars;
    for (const oldest of this.cache.keys()) {
      if (this.cachedChars <= this.maxChars) break;
      this.forget(oldest);
    }
  }

  private async load(id: string): Promise<JournalHistory | null> {
    // Opening a FIFO or device could block, so look before opening.
    const file = this.pathOf(id);
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat?.isFile()) {
      this.forget(id);
      return null;
    }
    const known = this.cache.get(id);
    this.forget(id);
    const continues =
      known !== undefined && known.dev === stat.dev && known.ino === stat.ino && stat.size >= known.offset;
    const entry: CachedJournal = continues
      ? known
      : { dev: stat.dev, ino: stat.ino, size: -1, mtimeMs: 0, offset: 0, headerRead: false, turns: [], chars: 0 };
    if (entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      const handle = await fs.promises.open(file, "r");
      try {
        await readTurns(handle, entry, stat.size);
      } finally {
        await handle.close();
      }
      entry.size = stat.size;
      entry.mtimeMs = stat.mtimeMs;
    }
    this.remember(id, entry);
    return { turns: entry.turns, updatedAtMs: stat.mtimeMs };
  }
}

/** The Rex block a session was created in, or null when its journal does not say. */
export function readJournalPane(stateDir: string): string | null {
  try {
    const file = path.join(stateDir, "journal");
    // Opening a FIFO or device could block, so look before opening.
    if (!fs.statSync(file).isFile()) return null;
    const fd = fs.openSync(file, "r");
    try {
      const read = fs.readSync(fd, HEADER_SCRATCH_BUF, 0, HEADER_READ_BYTES, 0);
      if (read <= FORMAT_BYTES.length) return null;
      const slice = HEADER_SCRATCH_BUF.subarray(0, read);
      let cursor = 0;
      let paneStart = 0;
      let paneEnd = 0;
      for (let fieldIdx = 0; fieldIdx < HEADER_FIELDS; fieldIdx += 1) {
        const nul = slice.indexOf(0, cursor);
        // Require all 5 header fields to be NUL-terminated before reading field 3.
        if (nul < 0) return null;
        if (fieldIdx === 0 && !slice.subarray(0, nul).equals(FORMAT_BYTES)) {
          return null;
        }
        if (fieldIdx === 3) {
          paneStart = cursor;
          paneEnd = nul;
        }
        cursor = nul + 1;
      }
      if (paneEnd <= paneStart) return null;
      const pane = slice.toString("utf8", paneStart, paneEnd);
      return pane.startsWith("block:") ? pane : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Adds the complete turns between `entry.offset` and `end` to the entry. */
async function readTurns(handle: fs.promises.FileHandle, entry: CachedJournal, end: number): Promise<void> {
  let position = entry.offset;
  let rest: Buffer = Buffer.alloc(0);
  let restStart = position;
  let headerFieldsSeen = 0;
  let prompt: string | null = null;

  while (position < end) {
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, end - position));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    const read = chunk.subarray(0, bytesRead);
    const buffer: Buffer = rest.length > 0 ? Buffer.concat([rest, read]) : read;
    // The part carried over has already been searched.
    let search = rest.length;
    let start = 0;
    for (;;) {
      const stop = buffer.indexOf(0, search);
      if (stop < 0) break;
      const field = buffer.subarray(start, stop);
      start = stop + 1;
      search = start;
      if (!entry.headerRead) {
        if (headerFieldsSeen === 0 && !field.equals(FORMAT_BYTES)) {
          throw new Error("Not a Rat journal.");
        }
        headerFieldsSeen += 1;
        if (headerFieldsSeen < HEADER_FIELDS) continue;
        entry.headerRead = true;
        entry.offset = restStart + start;
      } else if (prompt === null) {
        prompt = field.toString("utf8");
      } else {
        // 0xff separates the reply from its rich content, which is not text.
        const separator = field.indexOf(0xff);
        const reply = (separator < 0 ? field : field.subarray(0, separator)).toString("utf8");
        entry.turns.push({ prompt, reply });
        entry.chars += prompt.length + reply.length;
        entry.offset = restStart + start;
        prompt = null;
      }
    }
    rest = buffer.subarray(start);
    restStart += start;
  }
}
