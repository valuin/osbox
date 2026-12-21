// Generic pool primitives: `osbox lease -- <cmd...>` and `osbox exec -- <remote-cmd...>`.
// Any orchestrator or agent can pool sandboxes without osbox knowing anything about the caller.
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { logEvent, shortArgv, traceparent } from "./events.ts";
import { cmdUp, extendTimeout } from "./sandbox.ts";
import { type Config, type SlotNumber, slotNameOf } from "./schema.ts";
import { type HeldLease, poolLockPath, readSlotState, tryAcquireLease } from "./store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OSBOX_BIN = path.resolve(__dirname, "../bin/osbox");

export interface ClaimedSlot {
  slot: SlotNumber;
  dedicated: boolean;
  lease: HeldLease | null;
}

/** Moves a slot's sandbox timeout forward; `extendTimeout` outside tests. */
export type Extend = (config: Config, slot: SlotNumber) => Promise<void>;

export function claimPoolSlot(config: Config): ClaimedSlot {
  for (let i = 1; i <= config.OSBOX_MAX_POOL; i++) {
    const slot = i as SlotNumber;
    const lease = tryAcquireLease(poolLockPath(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX, slot));
    if (lease) return { slot, dedicated: true, lease };
  }
  // Every pool slot is held by a live process: overflow onto slot 1 so the caller can queue or share.
  return { slot: 1, dedicated: false, lease: null };
}

/** Claims a slot for `argv` and logs the lease; the returned `release` logs how long it was held. */
function claimLogged(config: Config, argv: string[]): { claimed: ClaimedSlot; release: (code: number | null) => void } {
  const claimed = claimPoolSlot(config);
  const { slot, dedicated } = claimed;
  const start = performance.now();
  logEvent(config.OSBOX_CACHE_DIR, { kind: "lease", slot, dedicated, argv: shortArgv(argv), cwd: process.cwd() });
  let released = false;
  const release = (code: number | null) => {
    if (released) return;
    released = true;
    const cached = readSlotState(config.OSBOX_CACHE_DIR, slotNameOf(config.OSBOX_HOST_PREFIX, slot));
    claimed.lease?.release();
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
export async function cmdLease(config: Config, argv: string[], extend: Extend = extendTimeout): Promise<number> {
  const [bin, ...args] = argv;
  if (!bin) return 2;
  const { claimed, release } = claimLogged(config, argv);
  const { detach, setChild } = attachReleaseSignals(release);
  let code: number | null = null;
  try {
    code = await runHeld(config, claimed.slot, setChild, extend, bin, args, { ...process.env, ...leaseEnvOf(config, claimed) });
    return code;
  } finally {
    detach();
    release(code);
  }
}

const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Claims a pool slot, wakes/creates it, runs `argv` remotely over SSH (preserving argv boundaries), and releases the lease. */
export async function cmdExec(config: Config, argv: string[]): Promise<number> {
  const { claimed, release } = claimLogged(config, argv);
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
