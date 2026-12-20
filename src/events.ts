// The event log: one JSON line per pool or sandbox change, in one file per UTC day under
// `<cache>/events/`, kept for 30 days. It answers, weeks later, which command held which slot and
// for how long, and when each slot's sandbox was resumed or replaced by a new one.
import fs from "node:fs";
import path from "node:path";

const KEEP_DAYS = 30;
/** Longer argv words (an inline `sh -c` script) are cut, so one lease stays one short line. */
const MAX_WORD = 120;

export type OsboxEvent =
  | { kind: "lease"; slot: number; dedicated: boolean; argv: string[]; cwd: string }
  | { kind: "release"; slot: number; dedicated: boolean; ms: number; code: number | null }
  | { kind: "up"; slot: number; how: "resumed" | "created"; id: string; replaced?: string; ms: number }
  | { kind: "down"; slot: number; id: string }
  | { kind: "pause"; slot: number; id: string }
  | { kind: "extend-failed"; slot: number; error: string };

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

export const shortArgv = (argv: readonly string[]): string[] =>
  argv.map((word) => (word.length > MAX_WORD ? `${word.slice(0, MAX_WORD)}…` : word));

/**
 * Appends `event` to today's file. The first event of a day also deletes files older than
 * `KEEP_DAYS`, so pruning runs once a day. Logging never fails the command it describes.
 */
export function logEvent(cacheDir: string, event: OsboxEvent, at: Date = new Date()): void {
  const dir = path.join(cacheDir, "events");
  const file = path.join(dir, `${dayOf(at)}.jsonl`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const newDay = !fs.existsSync(file);
    fs.appendFileSync(file, `${JSON.stringify({ at: at.toISOString(), pid: process.pid, ...event })}\n`);
    if (newDay) pruneEvents(dir, at);
  } catch {
    // The log is a record, not a dependency.
  }
}

function pruneEvents(dir: string, at: Date): void {
  const oldest = `${dayOf(new Date(at.getTime() - KEEP_DAYS * 24 * 3600_000))}.jsonl`;
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith(".jsonl") && name < oldest) fs.rmSync(path.join(dir, name), { force: true });
  }
}
