// Atomic on-disk state and nonce-safe process leases (no bare PID files, no partial writes).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { LeaseSchema, type Lease, type SlotNumber, type SlotState, SlotStateSchema, slotNameOf } from "./schema.ts";

export function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

function readText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function readJson<T>(filePath: string, schema: v.GenericSchema<unknown, T>): T | null {
  const text = readText(filePath);
  return text === null ? null : parseJson(text, schema);
}

function parseJson<T>(text: string, schema: v.GenericSchema<unknown, T>): T | null {
  try {
    const parsed = v.safeParse(schema, JSON.parse(text));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

export function statePathOf(cacheDir: string, name: string): string {
  return path.join(cacheDir, `${name}.json`);
}

export function readSlotState(cacheDir: string, name: string): SlotState | null {
  return readJson(statePathOf(cacheDir, name), SlotStateSchema);
}

export function writeSlotState(cacheDir: string, name: string, state: SlotState): void {
  writeAtomic(statePathOf(cacheDir, name), JSON.stringify(state, null, 2) + "\n");
}

export function removeSlotState(cacheDir: string, name: string): void {
  try {
    fs.unlinkSync(statePathOf(cacheDir, name));
  } catch {}
}

export function listCachedSlots(cacheDir: string, prefix: string): SlotNumber[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(cacheDir);
  } catch {
    return [];
  }
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)\\.json$`);
  const slots: SlotNumber[] = [];
  for (const file of entries) {
    const m = re.exec(file);
    if (!m?.[1]) continue;
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 32) slots.push(n);
  }
  return slots.sort((a, b) => a - b);
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface HeldLease {
  readonly path: string;
  readonly lease: Lease;
  release(): void;
}

/**
 * Tries to acquire an exclusive, nonce-checked lease at `lockPath`.
 * Reaps a stale lease if its holder PID is dead or the file is corrupt.
 * Returns null if held by a live process.
 */
export function tryAcquireLease(lockPath: string, pid: number = process.pid): HeldLease | null {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const lease: Lease = {
    pid,
    startedAt: Date.now(),
    nonce: crypto.randomBytes(8).toString("hex"),
  };
  // Linked into place whole, so no other process finds the lock without its holder.
  const draft = `${lockPath}.${lease.nonce}.tmp`;
  fs.writeFileSync(draft, JSON.stringify(lease) + "\n");
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (createOnce(() => fs.linkSync(draft, lockPath))) return heldLease(lockPath, lease);
      const found = readText(lockPath);
      if (found === null) continue; // Released since.
      const existing = parseJson(found, LeaseSchema);
      if (existing && pidAlive(existing.pid)) return null;
      reap(lockPath, found, existing?.nonce ?? "corrupt");
    }
    return null;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

function heldLease(lockPath: string, lease: Lease): HeldLease {
  let released = false;
  return {
    path: lockPath,
    lease,
    release() {
      if (released) return;
      released = true;
      // Only unlink if the file still carries our nonce (never clobber another holder).
      const current = readJson(lockPath, LeaseSchema);
      if (current?.nonce === lease.nonce) fs.rmSync(lockPath, { force: true });
    },
  };
}

/** How long a reaper that crashed keeps others from the lock it was removing. */
const REAPER_MS = 5_000;

/**
 * Removes the lock file if it still reads `dead`. One process at a time does it for a given
 * lease and looks again first: another may have reaped it and taken the lock since.
 */
function reap(lockPath: string, dead: string, nonce: string): void {
  const mark = `${lockPath}.${nonce}.reap`;
  if (!createOnce(() => fs.closeSync(fs.openSync(mark, "wx")))) {
    const age = Date.now() - (fs.statSync(mark, { throwIfNoEntry: false })?.mtimeMs ?? Infinity);
    if (age > REAPER_MS) fs.rmSync(mark, { force: true });
    return;
  }
  try {
    if (readText(lockPath) === dead) fs.rmSync(lockPath, { force: true });
  } finally {
    fs.rmSync(mark, { force: true });
  }
}

/** Whether `create` made its file, false when the file was there already. */
function createOnce(create: () => void): boolean {
  try {
    create();
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  }
}

/** Waits up to `timeoutMs` for an exclusive lease, runs `fn`, and always releases it. */
export async function withLease<T>(lockPath: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const held = tryAcquireLease(lockPath);
    if (held) {
      try {
        return await fn();
      } finally {
        held.release();
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for lock ${lockPath}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export function poolLockPath(cacheDir: string, prefix: string, slot: SlotNumber): string {
  return path.join(cacheDir, "locks", `${slotNameOf(prefix, slot)}.pool.lock`);
}

export function upLockPath(cacheDir: string, prefix: string, slot: SlotNumber): string {
  return path.join(cacheDir, "locks", `${slotNameOf(prefix, slot)}.up.lock`);
}

const sharePrefix = (prefix: string, slot: SlotNumber): string => `${slotNameOf(prefix, slot)}.share.`;

/** Marks this process as one of the slot's sharers until the returned lease is released. */
export function shareSlot(cacheDir: string, prefix: string, slot: SlotNumber): HeldLease {
  const lease = tryAcquireLease(path.join(cacheDir, "locks", `${sharePrefix(prefix, slot)}${process.pid}-${crypto.randomBytes(4).toString("hex")}`));
  if (!lease) throw new Error("could not mark the slot as shared");
  return lease;
}

/** How many live processes share the slot without holding it; marks of dead ones are removed. */
export function countSharers(cacheDir: string, prefix: string, slot: SlotNumber): number {
  const dir = path.join(cacheDir, "locks");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const start = sharePrefix(prefix, slot);
  return names.filter((name) => {
    if (!name.startsWith(start)) return false;
    if (pidAlive(Number(name.slice(start.length).split("-")[0]))) return true;
    fs.rmSync(path.join(dir, name), { force: true });
    return false;
  }).length;
}

/** Whether a live process holds the lease at `lockPath`. */
export function isHeld(lockPath: string): boolean {
  const lease = readJson(lockPath, LeaseSchema);
  return lease !== null && pidAlive(lease.pid);
}
