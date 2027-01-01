// Generic pool primitives: `osbox lease -- <cmd...>` and `osbox exec -- <remote-cmd...>`.
// Any orchestrator or agent can pool sandboxes without osbox knowing anything about the caller.
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { logEvent, shortArgv, traceparent } from "./events.ts";
import { awakeSlots, cmdUp, extendTimeout, type FullBox, replaceBox, type Room, roomOf, stealOf } from "./sandbox.ts";
import { type Config, type SlotNumber, slotNameOf } from "./schema.ts";
import { countSharers, type HeldLease, isHeld, poolLockPath, readSlotState, shareSlot, tryAcquireLease, upLockPath, withLease } from "./store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OSBOX_BIN = path.resolve(__dirname, "../bin/osbox");

/** The exit code when no box had space, so the command never ran (sysexits' EX_TEMPFAIL). */
export const NO_ROOM = 75;

export interface ClaimedSlot {
  slot: SlotNumber;
  dedicated: boolean;
  lease: HeldLease;
  /** Free disk in its box when claimed, when known. */
  freeMb?: number;
  /** Percent of its CPU time other boxes took when claimed, when measured. */
  steal?: number;
}

/** Moves a slot's sandbox timeout forward. */
export type Extend = (config: Config, slot: SlotNumber) => Promise<void>;

/** What a lease asks of the boxes themselves; `liveBoxes` outside tests. */
export interface Boxes {
  /** The slots whose boxes are running, not paused; undefined when the provider doesn't say. */
  awake: (config: Config) => Promise<ReadonlySet<SlotNumber> | undefined>;
  extend: Extend;
  room: (config: Config, slot: SlotNumber) => Promise<Room>;
  /** Swaps a full box nobody uses for a fresh one; false when it was left alone. */
  replace: (config: Config, slot: SlotNumber, full: FullBox) => Promise<boolean>;
  /** Percent of its CPU time the box loses while it and the boxes of the `busy` slots all compute; undefined when it can't be measured. */
  steal: (config: Config, slot: SlotNumber, busy: readonly SlotNumber[]) => Promise<number | undefined>;
  /** Starts waking the slot's box and returns at once; the waking outlives this process. */
  wake: (slot: SlotNumber) => void;
}
const liveBoxes: Boxes = {
  awake: awakeSlots,
  extend: extendTimeout,
  room: roomOf,
  replace: replaceBox,
  steal: stealOf,
  wake: (slot) => spawn(OSBOX_BIN, ["up", String(slot)], { detached: true, stdio: "ignore" }).on("error", () => {}).unref(),
};

/** A box that loses more of its CPU time than this shares its machine's cores with a busy one. */
const CROWDED_STEAL = 25;

/**
 * No box is woken while a running one loses this much or less. On OpenScale the first job in a
 * woken box takes about 65 s longer, as its memory comes back from the snapshot piece by piece,
 * and a job has to run for over a minute to lose that much to a neighbour.
 */
const WAKE_STEAL = 50;

/**
 * Boxes that may fail to answer before a lease stops looking. Each costs up to 8 s. In a 32-box
 * pool, 58 of 72 leases that met a silent box found one that answers before the fourth, and half of
 * the rest never did.
 */
const SILENT_TRIES = 4;

const freeMbOf = (room: Room): number | undefined => (room.kind === "free" ? room.freeMb : undefined);

/**
 * Claims the first free slot whose box has disk space and its CPU to itself. Providers put several
 * boxes on one machine's cores, so of the first OSBOX_CPU_TRIES free slots a crowded one is passed
 * over, and the least crowded is taken when all are. Running boxes come first, and paused ones only
 * when each of those loses over half its CPU. A lease that settles for a crowded running box also
 * starts waking a paused one, so that later leases find the running boxes spread over the machines.
 * A slot without a box comes last, as the others still have their checkouts and installs. A full box
 * is replaced when nobody uses it and skipped otherwise. A box that is still pausing or does not
 * answer is taken only when no other slot is free, because waking its slot can take minutes or
 * replace it. With every slot taken, shares the one with the fewest runs whose box has space.
 * Undefined when no box has any.
 */
export async function claimPoolSlot(config: Config, boxes: Boxes = liveBoxes): Promise<ClaimedSlot | undefined> {
  const { OSBOX_CACHE_DIR: cacheDir, OSBOX_HOST_PREFIX: prefix } = config;
  const slots = Array.from({ length: config.OSBOX_MAX_POOL }, (_, i): SlotNumber => i + 1);
  const runsOn = (slot: SlotNumber) => Number(isHeld(poolLockPath(cacheDir, prefix, slot))) + countSharers(cacheDir, prefix, slot);
  const skip = (slot: SlotNumber, { id, freeMb, busy }: FullBox) =>
    logEvent(cacheDir, { kind: "full", slot, id, freeMb, busy, action: "skipped" });

  let silent: ClaimedSlot | undefined;
  let crowded: (ClaimedSlot & { steal: number }) | undefined;
  let tries = 0;
  const awake = await boxes.awake(config);
  const asleep = (slot: SlotNumber) => awake !== undefined && !awake.has(slot);
  const queue = slots.toSorted((a, b) => Number(asleep(a)) - Number(asleep(b)));
  let unanswered = 0;
  const missing = new Set<SlotNumber>();
  const take = (claimed: ClaimedSlot): ClaimedSlot => {
    for (const other of [silent, crowded]) if (other !== claimed) other?.lease.release();
    return claimed;
  };
  for (const slot of queue) {
    if (tries === config.OSBOX_CPU_TRIES || unanswered === SILENT_TRIES) break;
    if (crowded && crowded.steal <= WAKE_STEAL && asleep(slot)) {
      const paused = queue.find((each) => asleep(each) && readSlotState(cacheDir, slotNameOf(prefix, each)));
      if (paused) boxes.wake(paused);
      break;
    }
    const lease = tryAcquireLease(poolLockPath(cacheDir, prefix, slot));
    if (!lease) continue;
    if (countSharers(cacheDir, prefix, slot) === 0) {
      const room = await boxes.room(config, slot);
      if (room.kind === "full") {
        if (room.busy) skip(slot, room);
        else if (await boxes.replace(config, slot, room)) return take({ slot, dedicated: true, lease });
      } else if (room.kind === "none" && !missing.has(slot)) {
        missing.add(slot);
        queue.push(slot);
      } else if (room.kind !== "pausing" && room.kind !== "unknown") {
        const claimed: ClaimedSlot = { slot, dedicated: true, lease, freeMb: freeMbOf(room) };
        if (config.OSBOX_CPU_TRIES === 1) return take(claimed);
        tries++;
        const mine = [slot, crowded?.slot, silent?.slot];
        const busy = slots.filter((other) => !mine.includes(other) && runsOn(other) > 0);
        const steal = await boxes.steal(config, slot, busy);
        if (steal === undefined || steal <= CROWDED_STEAL) return take({ ...claimed, steal });
        logEvent(cacheDir, { kind: "crowded", slot, steal });
        if (crowded && crowded.steal <= steal) {
          lease.release();
        } else {
          crowded?.lease.release();
          crowded = { ...claimed, steal };
        }
        continue;
      } else {
        if (room.kind === "unknown") unanswered++;
        if (!silent) {
          silent = { slot, dedicated: true, lease };
          continue;
        }
      }
    }
    lease.release();
  }
  if (crowded) return take(crowded);
  if (silent) return silent;

  const runs = new Map(slots.map((slot) => [slot, runsOn(slot)]));
  for (const slot of slots.toSorted((a, b) => runs.get(a)! - runs.get(b)!)) {
    // Under the lock a replacement takes, so the box looked at here is the one the run will use.
    const lease = await withLease(upLockPath(cacheDir, prefix, slot), 120_000, async () => shareSlot(cacheDir, prefix, slot));
    const room = await boxes.room(config, slot);
    if (room.kind !== "full") return { slot, dedicated: false, lease, freeMb: freeMbOf(room) };
    skip(slot, room);
    lease.release();
  }
  return undefined;
}

/** Claims a slot for `argv` and logs the lease; the returned `release` logs how long it was held. */
async function claimLogged(
  config: Config,
  argv: string[],
  boxes: Boxes,
): Promise<{ claimed: ClaimedSlot; release: (code: number | null) => void } | undefined> {
  const claimed = await claimPoolSlot(config, boxes);
  if (!claimed) {
    process.stderr.write(`osbox: every box in the pool is full (under ${config.OSBOX_MIN_FREE_MB} MB free) and in use, so the command did not run\n`);
    return undefined;
  }
  const { slot, dedicated, freeMb, steal } = claimed;
  const start = performance.now();
  logEvent(config.OSBOX_CACHE_DIR, { kind: "lease", slot, dedicated, freeMb, steal, argv: shortArgv(argv), cwd: process.cwd() });
  let released = false;
  const release = (code: number | null) => {
    if (released) return;
    released = true;
    const cached = readSlotState(config.OSBOX_CACHE_DIR, slotNameOf(config.OSBOX_HOST_PREFIX, slot));
    claimed.lease.release();
    logEvent(config.OSBOX_CACHE_DIR, {
      kind: "release", slot, dedicated, ms: Math.round(performance.now() - start), code,
      template: config.OSBOX_TEMPLATE, cachedSandboxId: cached?.id, templateVersion: cached?.templateVersion,
    });
  };
  return { claimed, release };
}

export function leaseEnvOf(config: Config, claimed: ClaimedSlot): Record<string, string> {
  return {
    TRACEPARENT: traceparent,
    OSBOX_HOST: slotNameOf(config.OSBOX_HOST_PREFIX, claimed.slot),
    OSBOX_SLOT: String(claimed.slot),
    OSBOX_POOL: config.OSBOX_HOST_PREFIX,
    OSBOX_WAKE: `${OSBOX_BIN} up ${claimed.slot}`,
    OSBOX_DEDICATED: claimed.dedicated ? "1" : "0",
  };
}

/**
 * Keeps the slot's sandbox from pausing while the slot is held: its timeout moves to OSBOX_IDLE_MS
 * from now at once and then every `everyMs`, so it pauses OSBOX_IDLE_MS after the lease ends, not
 * in the middle of a job. A failed move is logged and tried again next time. Returns the stop function.
 */
export function keepAwake(
  config: Config,
  slot: SlotNumber,
  extend: Extend = extendTimeout,
  everyMs = Math.min(60_000, config.OSBOX_IDLE_MS / 2),
): () => void {
  const tick = () =>
    void extend(config, slot).catch((err: unknown) =>
      logEvent(config.OSBOX_CACHE_DIR, { kind: "extend-failed", slot, error: String(err) }),
    );
  tick();
  const timer = setInterval(tick, everyMs);
  return () => clearInterval(timer);
}

const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Ties the lease to this process. A signal goes to the running child, whose exit then ends the lease
 * as usual; with no child yet it releases the lease and exits. Exiting any other way releases it too.
 */
function attachReleaseSignals(release: (code: number | null) => void): {
  detach: () => void;
  setChild: (child: ChildProcess | undefined) => void;
} {
  let child: ChildProcess | undefined;
  const onExit = (code: number) => release(code);
  const onSignal = (signal: NodeJS.Signals) => {
    if (child) return void child.kill(signal);
    const code = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129;
    release(code);
    process.exit(code);
  };
  process.on("exit", onExit);
  for (const signal of SIGNALS) process.on(signal, onSignal);
  return {
    detach: () => {
      process.off("exit", onExit);
      for (const signal of SIGNALS) process.off(signal, onSignal);
    },
    setChild: (next) => {
      child = next;
    },
  };
}

/** Runs `bin args` to its end with the slot's sandbox kept awake; resolves with its exit code. */
async function runHeld(
  config: Config,
  slot: SlotNumber,
  setChild: (child: ChildProcess | undefined) => void,
  extend: Extend,
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const stop = keepAwake(config, slot, extend);
  try {
    return await new Promise<number>((resolve) => {
      const child = spawn(bin, args, { stdio: "inherit", env });
      setChild(child);
      child.on("error", (err) => {
        process.stderr.write(`osbox: ${bin}: ${err.message}\n`);
        resolve(1);
      });
      child.on("close", (code) => resolve(code ?? 1));
    });
  } finally {
    setChild(undefined);
    stop();
  }
}

/** Claims a pool slot, runs `argv` with OSBOX_* env vars set, and releases the lease on exit. */
export async function cmdLease(config: Config, argv: string[], boxes: Boxes = liveBoxes): Promise<number> {
  const [bin, ...args] = argv;
  if (!bin) return 2;
  const lease = await claimLogged(config, argv, boxes);
  if (!lease) return NO_ROOM;
  const { claimed, release } = lease;
  const { detach, setChild } = attachReleaseSignals(release);
  let code: number | null = null;
  try {
    code = await runHeld(config, claimed.slot, setChild, boxes.extend, bin, args, { ...process.env, ...leaseEnvOf(config, claimed) });
    return code;
  } finally {
    detach();
    release(code);
  }
}

const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Claims a pool slot, wakes/creates it, runs `argv` remotely over SSH (preserving argv boundaries), and releases the lease. */
export async function cmdExec(config: Config, argv: string[]): Promise<number> {
  const lease = await claimLogged(config, argv, liveBoxes);
  if (!lease) return NO_ROOM;
  const { claimed, release } = lease;
  const { detach, setChild } = attachReleaseSignals(release);
  let code: number | null = null;
  try {
    await cmdUp(config, claimed.slot);
    const name = slotNameOf(config.OSBOX_HOST_PREFIX, claimed.slot);
    code = await runHeld(config, claimed.slot, setChild, extendTimeout, "ssh", [name, argv.map(shq).join(" ")]);
    return code;
  } finally {
    detach();
    release(code);
  }
}
