// E2B / OpenScale sandbox lifecycle: up, down, pause, status, ssh.
// Every boundary value is already parsed by schema.ts.
import { spawnSync } from "node:child_process";
import path from "node:path";

import {
  RateLimitError, Sandbox, SandboxError, type SandboxInfo, type SandboxListOpts, SandboxNotFoundError, SandboxNotRunningError, ServiceBusyError,
} from "e2b";
import * as v from "valibot";

import { logEvent, type OsboxEvent } from "./events.ts";
import { type Config, type SlotNumber, type SlotTarget, TemplateVersion, resolveApiKey, slotNameOf } from "./schema.ts";
import {
  countSharers,
  listCachedSlots,
  readSlotState,
  removeSlotState,
  upLockPath,
  withLease,
  writeSlotState,
} from "./store.ts";

const ROLE_TAG = "osbox";
const UP_LOCK_TIMEOUT_MS = 120_000;
/** How long `up` waits before each further try when the provider has no room to resume a box. */
const NO_CAPACITY_WAITS_MS = [2_000, 5_000];

function applyApiEnv(config: Config): void {
  process.env.E2B_DOMAIN = config.E2B_DOMAIN;
  process.env.E2B_API_KEY = resolveApiKey(config);
}

function sshAnswers(name: string): boolean {
  return (
    spawnSync("ssh", ["-o", "ConnectTimeout=3", "-o", "BatchMode=yes", name, "true"], {
      stdio: "ignore",
    }).status === 0
  );
}

/** Closes any configured SSH mux socket and drops the old host key before a fresh sandbox takes over `name`. */
function resetSshState(config: Config, name: string): void {
  if (config.OSBOX_SSH_MUX_PATH) {
    spawnSync("ssh", ["-o", `ControlPath=${config.OSBOX_SSH_MUX_PATH}`, "-O", "exit", name], { stdio: "ignore" });
  }
  spawnSync("ssh-keygen", ["-R", name, "-f", path.join(config.OSBOX_CACHE_DIR, "known_hosts")], {
    stdio: "ignore",
  });
}

async function ensureDaemons(sbx: Sandbox): Promise<string | undefined> {
  await sbx.commands.run(
    "pgrep -x sshd >/dev/null || (sudo mkdir -p /run/sshd && sudo /usr/sbin/sshd)",
    { timeoutMs: 30_000 },
  );
  const check = await sbx.commands.run("pgrep -x websocat >/dev/null && echo ok || echo no; cat /etc/osbox-template-version 2>/dev/null || true", {
    timeoutMs: 15_000,
  });
  const [status, version] = check.stdout.trim().split("\n");
  if (status !== "ok") {
    await sbx.commands.run(
      "nohup websocat --binary -E ws-l:0.0.0.0:8081 tcp:127.0.0.1:22 >/tmp/ws.log 2>&1 </dev/null &",
      { background: true },
    );
  }
  return v.is(TemplateVersion, version) ? version : undefined;
}

/** Creates a box for the slot from the template and makes it the slot's own. The caller holds the slot's up lock. */
async function createBox(config: Config, slot: SlotNumber, onStage: (stage: "create" | "daemons") => void = () => {}): Promise<{ id: string; templateVersion?: string }> {
  const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);
  onStage("create");
  process.stderr.write(`creating ${name} from ${config.OSBOX_TEMPLATE}...\n`);
  const sbx = await Sandbox.create(config.OSBOX_TEMPLATE, {
    timeoutMs: config.OSBOX_IDLE_MS,
    lifecycle: { onTimeout: "pause", autoResume: true },
    metadata: { role: ROLE_TAG, slot: String(slot), prefix: config.OSBOX_HOST_PREFIX },
  });
  onStage("daemons");
  const templateVersion = await ensureDaemons(sbx).catch(async (error: unknown) => {
    // Nothing else knows about this box yet, so it would be left behind.
    await sbx.kill().catch(() => {});
    throw error;
  });
  resetSshState(config, name);
  rememberBox(config, slot, sbx, templateVersion);
  return { id: sbx.sandboxId, templateVersion };
}

function rememberBox(config: Config, slot: SlotNumber, sbx: Sandbox, templateVersion: string | undefined): void {
  writeSlotState(config.OSBOX_CACHE_DIR, slotNameOf(config.OSBOX_HOST_PREFIX, slot), {
    id: sbx.sandboxId, host: sbx.getHost(8081), slot, templateVersion, updatedAt: Date.now(),
  });
}

export async function cmdUp(config: Config, slot: SlotNumber, waits: readonly number[] = NO_CAPACITY_WAITS_MS): Promise<void> {
  const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let stage: Extract<OsboxEvent, { kind: "up-failed" }>["stage"] = "config";
  function ready(how: "warm" | "created" | "resumed", id: string, templateVersion?: string, replaced?: string) {
    logEvent(config.OSBOX_CACHE_DIR, { kind: "up", slot, how, id, templateVersion, replaced, ms: elapsed() });
    process.stderr.write(`${name} is up (${id})\n`);
  }
  try {
    applyApiEnv(config);
    stage = "lock";
    const fast = readSlotState(config.OSBOX_CACHE_DIR, name);
    if (fast && sshAnswers(name)) return ready("warm", fast.id, fast.templateVersion);

    await withLease(upLockPath(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX, slot), UP_LOCK_TIMEOUT_MS, async () => {
      const cached = readSlotState(config.OSBOX_CACHE_DIR, name);
      if (cached && sshAnswers(name)) return ready("warm", cached.id, cached.templateVersion);

      let box: { id: string; templateVersion?: string } | undefined;
      let stopped = false;
      for (let tries = 0; cached && !box; tries++) {
        try {
          stage = "resume";
          const sbx = await Sandbox.connect(cached.id, { timeoutMs: config.OSBOX_IDLE_MS });
          stage = "daemons";
          box = { id: cached.id, templateVersion: await ensureDaemons(sbx) };
          rememberBox(config, slot, sbx, box.templateVersion);
        } catch (error) {
          // The slot keeps this box until another takes its place: with the provider out of reach,
          // creating one fails too, and a forgotten box would stay paused with nobody using it.
          logEvent(config.OSBOX_CACHE_DIR, { kind: "resume-failed", slot, id: cached.id, error: String(error) });
          if (error instanceof RateLimitError || error instanceof ServiceBusyError) {
            // The box is fine, there is just no room for it right now. Creating another can still work,
            // which would leave this one paused with no slot naming it.
            const wait = waits[tries];
            if (wait === undefined) throw new Error(`${name} keeps its box (${cached.id}), which can't be resumed right now: ${error.message}`);
            await new Promise((r) => setTimeout(r, wait));
            continue;
          }
          stopped = error instanceof SandboxNotRunningError;
          break;
        }
      }
      const created = !box;
      box ??= await createBox(config, slot, (next) => (stage = next));
      // Nothing runs in a stopped box, and no slot names this one any more.
      if (cached && stopped) await Sandbox.kill(cached.id).catch(() => {});
      const { id, templateVersion } = box;
      stage = "ssh";
      for (let i = 0; i < 40; i++) {
        if (sshAnswers(name)) return ready(created ? "created" : "resumed", id, templateVersion, created ? cached?.id : undefined);
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`${name} (${id}) did not answer SSH`);
    });
  } catch (error) {
    logEvent(config.OSBOX_CACHE_DIR, { kind: "up-failed", slot, stage, ms: elapsed() });
    throw error;
  }
}

/**
 * Moves the slot's sandbox timeout to OSBOX_IDLE_MS from now. E2B counts that timeout from the last
 * resume, and neither SSH traffic nor a running job moves it, so a job that outlives it loses its
 * connection when the sandbox pauses. Does nothing for a slot with no cached sandbox.
 */
export async function extendTimeout(config: Config, slot: SlotNumber): Promise<void> {
  const cached = readSlotState(config.OSBOX_CACHE_DIR, slotNameOf(config.OSBOX_HOST_PREFIX, slot));
  if (!cached) return;
  await Sandbox.setTimeout(cached.id, config.OSBOX_IDLE_MS, { apiKey: resolveApiKey(config), domain: config.E2B_DOMAIN });
}

/** A paused box answers within 3 s. */
const ANSWER_MS = 8_000;

/**
 * Runs a short command in a box, resuming it when paused, and gives up on a box that is too slow.
 * Under Node the SDK's retries lose its request timeout (e2b 2.68), so this asks once.
 */
async function ask(config: Config, id: string, cmd: string): Promise<string> {
  const sbx = await Sandbox.connect(id, { timeoutMs: config.OSBOX_IDLE_MS, requestTimeoutMs: ANSWER_MS, retries: 0 });
  return (await sbx.commands.run(cmd, { timeoutMs: ANSWER_MS })).stdout;
}

/** What a lease learns about a slot's box before it uses it. */
export type Room =
  /** No box yet, or the provider no longer has it: waking the slot creates a fresh one. */
  | { kind: "none" }
  | { kind: "free"; freeMb: number }
  /** `busy` when something runs in it over SSH. */
  | { kind: "full"; id: string; freeMb: number; busy: boolean }
  /** The provider is still pausing it: it takes no commands for minutes, then is paused or lost. */
  | { kind: "pausing" }
  /** The box did not answer in time, so waking the slot decides whether it works. */
  | { kind: "unknown"; error: string };

export type FullBox = Extract<Room, { kind: "full" }>;

/** A dependency install writes tens of thousands of files, so a box can run out of inodes first. */
const MIN_FREE_INODES = 100_000;

/**
 * Prints the box's free kilobytes, its free inodes, and how many commands SSH sessions are running.
 * A command is a child of sshd that is not itself sshd. An idle shared connection has none, and a
 * process whose session ended belongs to init, so neither keeps a full box from being replaced.
 * After a disk error Linux mounts the disk read-only and df still counts its space, so a home that
 * can't be written counts as 0.
 */
export const PROBE = `kb=$(df -Pk / | awk 'NR == 2 { print $4 }')
[ -w "$HOME" ] || kb=0
inodes=$(df -Pi / | awk 'NR == 2 { print $4 }')
busy=$(ps -A -o pid= -o ppid= -o comm= | awk '{ up[$1] = $2; ssh[$1] = $3 ~ /^sshd/ } END { for (p in up) if (!ssh[p] && ssh[up[p]]) n++; print n + 0 }')
echo "$kb $inodes $busy"`;

export function parseRoom(id: string, out: string, minFreeMb: number): Room {
  const match = /^(\d+) (\d+) (\d+)$/.exec(out.trim());
  if (!match) return { kind: "unknown", error: `unreadable probe output: ${out.trim().slice(0, 200)}` };
  const [kb = 0, inodes = 0, busy = 0] = match.slice(1).map(Number);
  const freeMb = Math.floor(kb / 1024);
  return freeMb < minFreeMb || inodes < MIN_FREE_INODES ? { kind: "full", id, freeMb, busy: busy > 0 } : { kind: "free", freeMb };
}

/** Looks at the free disk in the slot's box, resuming it when paused. About 0.1 s on a running box. */
export async function roomOf(config: Config, slot: SlotNumber): Promise<Room> {
  const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);
  const cached = readSlotState(config.OSBOX_CACHE_DIR, name);
  if (!cached) return { kind: "none" };
  try {
    applyApiEnv(config);
    return parseRoom(cached.id, await ask(config, cached.id, PROBE), config.OSBOX_MIN_FREE_MB);
  } catch (error) {
    if (error instanceof SandboxNotFoundError) {
      logEvent(config.OSBOX_CACHE_DIR, { kind: "gone", slot, id: cached.id });
      return { kind: "none" };
    }
    if (error instanceof SandboxNotRunningError) {
      logEvent(config.OSBOX_CACHE_DIR, { kind: "pausing", slot, id: cached.id });
      return { kind: "pausing" };
    }
    logEvent(config.OSBOX_CACHE_DIR, { kind: "probe-failed", slot, error: String(error) });
    return { kind: "unknown", error: String(error) };
  }
}

/** Keeps every core busy for 0.4 s and prints /proc/stat's CPU line before and after. Needs only a shell. */
export const BURST = `head -1 /proc/stat
for i in $(seq "$(nproc)"); do timeout 0.4 sh -c 'while :; do :; done' & done; wait
head -1 /proc/stat`;

/** The percent of the CPU time between BURST's two lines that the machine gave to other boxes (`steal`). */
export function parseSteal(out: string): number | undefined {
  const [before, after] = out.trim().split("\n").map((line) => {
    // cpu user nice system idle iowait irq softirq steal; the guest columns after them are already in user.
    const ticks = /^cpu +(\d+(?: \d+){7})/.exec(line)?.[1]?.split(" ").map(Number);
    return ticks && { steal: ticks[7]!, total: ticks.reduce((sum, each) => sum + each, 0) };
  });
  if (!before || !after || after.total <= before.total) return undefined;
  return Math.round((100 * (after.steal - before.steal)) / (after.total - before.total));
}

/**
 * How crowded the machine under the slot's box is. The provider doesn't say which boxes share one,
 * so this runs the burst in the slot's box and in the `busy` ones at once: if one of them is on the
 * same machine, the slot's box loses CPU time to it, whatever its job is doing at that moment.
 * Creates the box when the slot has none. About 0.5 s on a running box.
 */
export async function stealOf(config: Config, slot: SlotNumber, busy: readonly SlotNumber[]): Promise<number | undefined> {
  const { OSBOX_CACHE_DIR: cacheDir, OSBOX_HOST_PREFIX: prefix } = config;
  const burst = (id: string) => ask(config, id, BURST);
  try {
    applyApiEnv(config);
    if (!readSlotState(cacheDir, slotNameOf(prefix, slot))) await cmdUp(config, slot);
    const idOf = (each: SlotNumber) => readSlotState(cacheDir, slotNameOf(prefix, each))?.id;
    const id = idOf(slot);
    if (!id) return undefined;
    const neighbours = busy.flatMap((each) => idOf(each) ?? []);
    const [out] = await Promise.all([burst(id), ...neighbours.map((each) => burst(each).catch(() => {}))]);
    const steal = parseSteal(out);
    if (steal === undefined) logEvent(cacheDir, { kind: "probe-failed", slot, error: `unreadable CPU times: ${out.trim().slice(0, 200)}` });
    return steal;
  } catch (error) {
    logEvent(cacheDir, { kind: "probe-failed", slot, error: String(error) });
    return undefined;
  }
}

/**
 * Gives the slot a fresh box and kills the full one, `full.id`, which only this machine's cache
 * names. The caller holds the slot. Returns false, leaving the box alone, when a run shares the
 * slot or no box could be created.
 */
export async function replaceBox(config: Config, slot: SlotNumber, full: FullBox): Promise<boolean> {
  return withLease(upLockPath(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX, slot), UP_LOCK_TIMEOUT_MS, async () => {
    // Sharers mark themselves under this lock, so none can join between this look and the swap.
    if (countSharers(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX, slot) > 0) return false;
    const event = { kind: "full" as const, slot, id: full.id, freeMb: full.freeMb, busy: full.busy };
    try {
      applyApiEnv(config);
      await createBox(config, slot);
    } catch (error) {
      logEvent(config.OSBOX_CACHE_DIR, { ...event, action: "skipped", error: String(error) });
      return false;
    }
    await Sandbox.kill(full.id).catch(() => {});
    logEvent(config.OSBOX_CACHE_DIR, { ...event, action: "replaced" });
    return true;
  });
}

/** The pool's slots whose boxes are running, or undefined when the provider doesn't say in time. */
export async function awakeSlots(config: Config): Promise<ReadonlySet<SlotNumber> | undefined> {
  const { OSBOX_CACHE_DIR: cacheDir, OSBOX_HOST_PREFIX: prefix } = config;
  try {
    const running = await listLiveSandboxes(config, prefix, { query: { state: ["running"] }, requestTimeoutMs: ANSWER_MS, retries: 0 });
    const ids = new Set(running.map((box) => box.sandboxId));
    return new Set(listCachedSlots(cacheDir, prefix).filter((slot) => ids.has(readSlotState(cacheDir, slotNameOf(prefix, slot))?.id ?? "")));
  } catch {
    return undefined;
  }
}

/** Every osbox box on the account, or only those of `prefix`. */
async function listLiveSandboxes(config: Config, prefix?: string, { query, ...options }: SandboxListOpts = {}): Promise<SandboxInfo[]> {
  applyApiEnv(config);
  const pages = Sandbox.list({ ...options, query: { ...query, metadata: { role: ROLE_TAG, ...(prefix && { prefix }) } } });
  const all: SandboxInfo[] = [];
  while (pages.hasNext) all.push(...(await pages.nextItems()));
  return all;
}

export async function cmdDown(config: Config, target: SlotTarget): Promise<void> {
  applyApiEnv(config);
  const killedIds = new Set<string>();

  const slots =
    target.kind === "all" ? listCachedSlots(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX) : [target.slot];

  for (const slot of slots) {
    const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);
    const cached = readSlotState(config.OSBOX_CACHE_DIR, name);
    if (cached) {
      await Sandbox.kill(cached.id).catch(() => {});
      killedIds.add(cached.id);
      process.stderr.write(`killed ${name} (${cached.id})\n`);
      logEvent(config.OSBOX_CACHE_DIR, { kind: "down", slot, id: cached.id });
    } else if (target.kind === "slot") {
      process.stderr.write(`${name}: not cached\n`);
    }
    removeSlotState(config.OSBOX_CACHE_DIR, name);
    resetSshState(config, name);
  }

  // On `down all`, also sweep this prefix's sandboxes that weren't in local cache.
  if (target.kind === "all") {
    const live = await listLiveSandboxes(config, config.OSBOX_HOST_PREFIX);
    for (const s of live) {
      if (killedIds.has(s.sandboxId)) continue;
      await Sandbox.kill(s.sandboxId).catch(() => {});
      process.stderr.write(`killed orphan ${s.sandboxId}\n`);
    }
  }
}

/** OpenScale took up to 11 minutes to pause a box with 7 GB in memory. */
const PAUSE_MS = 20 * 60_000;

/**
 * The SDK gives up on a request after 1 minute, or Node does after 5, while the provider goes on
 * pausing. This then watches the box until it is paused.
 */
async function pause(sbx: Sandbox): Promise<void> {
  const deadline = Date.now() + PAUSE_MS;
  try {
    await sbx.pause();
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    while ((await sbx.getInfo()).state !== "paused") {
      if (Date.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
}

export async function cmdPause(config: Config, target: SlotTarget): Promise<void> {
  applyApiEnv(config);
  const slots =
    target.kind === "all" ? listCachedSlots(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX) : [target.slot];

  for (const slot of slots) {
    const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);
    const cached = readSlotState(config.OSBOX_CACHE_DIR, name);
    if (!cached) continue;
    try {
      const sbx = await Sandbox.connect(cached.id);
      await pause(sbx);
      process.stderr.write(`paused ${name} (${cached.id})\n`);
      logEvent(config.OSBOX_CACHE_DIR, { kind: "pause", slot, id: cached.id });
    } catch (err) {
      process.stderr.write(`pause ${name}: ${(err as Error).message}\n`);
    }
  }
}

export async function cmdStatus(config: Config): Promise<void> {
  const live = await listLiveSandboxes(config);
  if (live.length === 0) {
    process.stdout.write(`${config.OSBOX_HOST_PREFIX}: no sandboxes\n`);
    return;
  }
  process.stdout.write("SLOT\tSTATE\tID\tIN USE HERE\n");
  for (const s of live) {
    const prefix = s.metadata?.prefix ?? config.OSBOX_HOST_PREFIX;
    const slot = s.metadata?.slot ?? "?";
    const here = readSlotState(config.OSBOX_CACHE_DIR, `${prefix}-${slot}`)?.id === s.sandboxId;
    process.stdout.write(`${prefix}-${slot}\t${s.state}\t${s.sandboxId}\t${here ? "yes" : "no"}\n`);
  }
}

export function cmdSsh(config: Config, slot: SlotNumber, args: string[]): number {
  const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);
  const res = spawnSync("ssh", [name, ...args], { stdio: "inherit" });
  return res.status ?? 1;
}
