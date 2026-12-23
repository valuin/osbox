// The event log: one JSON line per pool or sandbox change, in one file per UTC day under
// `<cache>/events/`, kept for 30 days. It answers, weeks later, which command held which slot and
// for how long, and when each slot's sandbox was resumed or replaced by a new one.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Only accept the fixed-width trace context. Never copy arbitrary caller metadata.
const parent = /^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$/.exec(process.env.TRACEPARENT ?? "");
const runId = parent?.[1] ?? randomBytes(16).toString("hex");
const attemptId = parent?.[2] ?? randomBytes(8).toString("hex");
export const traceparent = `00-${runId}-${attemptId}-01`;

// This CLI runs directly from a checkout. Fingerprint actual source even on a dirty branch.
function identity() {
  const root = new URL("../", import.meta.url);
  let revision: string | undefined;
  try {
    revision = execFileSync("git", ["--git-dir=.git", "rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: "pipe", timeout: 1000 }).trim();
  } catch { /* A standalone copy has no checkout. */ }
  const hash = createHash("sha256");
  for (const name of fs.readdirSync(new URL("src/", root)).filter(n => n.endsWith(".ts")).sort()) {
    hash.update(name).update(fs.readFileSync(new URL("src/" + name, root)));
  }
  return { revision, digest: hash.digest("hex") };
}
let build: ReturnType<typeof identity> | undefined;
try { build = identity(); } catch { /* Preserve events even without source metadata. */ }

const KEEP_DAYS = 30;
/** Longer argv words (an inline `sh -c` script) are cut, so one lease stays one short line. */
const MAX_WORD = 120;

export type OsboxEvent =
  | { kind: "template"; template: string; templateVersion: string; templateId: string; buildId: string; ms: number }
  | { kind: "up-failed"; slot: number; stage: "config" | "lock" | "resume" | "create" | "daemons" | "ssh"; ms: number }
  | { kind: "lease"; slot: number; dedicated: boolean; freeMb?: number; steal?: number; argv: string[]; cwd: string }
  | { kind: "release"; slot: number; dedicated: boolean; ms: number; code: number | null; cachedSandboxId?: string; templateVersion?: string; template: string }
  | { kind: "up"; slot: number; how: "resumed" | "created" | "warm"; templateVersion?: string; id: string; replaced?: string; ms: number }
  | { kind: "down"; slot: number; id: string }
  | { kind: "pause"; slot: number; id: string }
  | { kind: "extend-failed"; slot: number; error: string }
  | { kind: "resume-failed"; slot: number; id: string; error: string }
  | { kind: "gone"; slot: number; id: string }
  | { kind: "pausing"; slot: number; id: string }
  | { kind: "probe-failed"; slot: number; error: string }
  | { kind: "crowded"; slot: number; steal: number }
  | { kind: "full"; slot: number; id: string; freeMb: number; busy: boolean; action: "replaced" | "skipped"; error?: string };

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
    const line = { at: at.toISOString(), pid: process.pid, runId, attemptId, osbox: build, ...event };
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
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
