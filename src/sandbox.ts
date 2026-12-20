// E2B / OpenScale sandbox lifecycle: up, down, pause, status, ssh.
// Every boundary value is already parsed by schema.ts.
import { spawnSync } from "node:child_process";
import path from "node:path";

import { Sandbox } from "e2b";

import { logEvent } from "./events.ts";
import { type Config, type SlotNumber, type SlotTarget, resolveApiKey, slotNameOf } from "./schema.ts";
import {
  listCachedSlots,
  readSlotState,
  removeSlotState,
  upLockPath,
  withLease,
  writeSlotState,
} from "./store.ts";

const ROLE_TAG = "osbox";
const UP_LOCK_TIMEOUT_MS = 120_000;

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

async function ensureDaemons(sbx: Sandbox): Promise<void> {
  await sbx.commands.run(
    "pgrep -x sshd >/dev/null || (sudo mkdir -p /run/sshd && sudo /usr/sbin/sshd)",
    { timeoutMs: 30_000 },
  );
  const check = await sbx.commands.run("pgrep -x websocat >/dev/null && echo ok || echo no", {
    timeoutMs: 15_000,
  });
  if (check.stdout.trim() !== "ok") {
    await sbx.commands.run(
      "nohup websocat --binary -E ws-l:0.0.0.0:8081 tcp:127.0.0.1:22 >/tmp/ws.log 2>&1 </dev/null &",
      { background: true },
    );
  }
}

export async function cmdUp(config: Config, slot: SlotNumber): Promise<void> {
  applyApiEnv(config);
  const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);

  // Fast path: already awake and answering SSH (no API call needed).
  const fastCached = readSlotState(config.OSBOX_CACHE_DIR, name);
  if (fastCached && sshAnswers(name)) {
    process.stderr.write(`${name} is up (${fastCached.id})\n`);
    return;
  }

  // Serialize concurrent `up` calls for the same slot so two callers never create two sandboxes.
  await withLease(upLockPath(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX, slot), UP_LOCK_TIMEOUT_MS, async () => {
    const cached = readSlotState(config.OSBOX_CACHE_DIR, name);
    if (cached && sshAnswers(name)) {
      process.stderr.write(`${name} is up (${cached.id})\n`);
      return;
    }

    const start = Date.now();
    let sbx: Sandbox | null = null;
    if (cached) {
      try {
        sbx = await Sandbox.connect(cached.id, { timeoutMs: config.OSBOX_IDLE_MS });
        await ensureDaemons(sbx);
        writeSlotState(config.OSBOX_CACHE_DIR, name, {
          id: sbx.sandboxId,
          host: sbx.getHost(8081),
          slot,
          updatedAt: Date.now(),
        });
        logEvent(config.OSBOX_CACHE_DIR, { kind: "up", slot, how: "resumed", id: sbx.sandboxId, ms: Date.now() - start });
      } catch {
        sbx = null;
        removeSlotState(config.OSBOX_CACHE_DIR, name);
      }
    }

    if (!sbx) {
      process.stderr.write(`creating ${name} from ${config.OSBOX_TEMPLATE}...\n`);
      resetSshState(config, name);
      sbx = await Sandbox.create(config.OSBOX_TEMPLATE, {
        timeoutMs: config.OSBOX_IDLE_MS,
        lifecycle: { onTimeout: "pause", autoResume: true },
        metadata: { role: ROLE_TAG, slot: String(slot), prefix: config.OSBOX_HOST_PREFIX },
      });
      await ensureDaemons(sbx);
      writeSlotState(config.OSBOX_CACHE_DIR, name, {
        id: sbx.sandboxId,
        host: sbx.getHost(8081),
        slot,
        updatedAt: Date.now(),
      });
      logEvent(config.OSBOX_CACHE_DIR, {
        kind: "up",
        slot,
        how: "created",
        id: sbx.sandboxId,
        ...(cached ? { replaced: cached.id } : {}),
        ms: Date.now() - start,
      });
    }

    for (let i = 0; i < 40; i++) {
      if (sshAnswers(name)) {
        process.stderr.write(`${name} is up (${sbx.sandboxId})\n`);
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`${name} (${sbx.sandboxId}) did not answer SSH`);
  });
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

async function listLiveSandboxes(config: Config) {
  applyApiEnv(config);
  const paginator = Sandbox.list({ query: { metadata: { role: ROLE_TAG } } });
  return await paginator.nextItems();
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

  // On `down all`, also sweep any live remote sandboxes with our role tag that weren't in local cache.
  if (target.kind === "all") {
    const live = await listLiveSandboxes(config);
    for (const s of live) {
      if (killedIds.has(s.sandboxId)) continue;
      await Sandbox.kill(s.sandboxId).catch(() => {});
      process.stderr.write(`killed orphan ${s.sandboxId}\n`);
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
      await sbx.betaPause();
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
  process.stdout.write("SLOT\tSTATE\tID\n");
  for (const s of live) {
    const prefix = s.metadata?.prefix ?? config.OSBOX_HOST_PREFIX;
    const slot = s.metadata?.slot ?? "?";
    process.stdout.write(`${prefix}-${slot}\t${s.state}\t${s.sandboxId}\n`);
  }
}

export function cmdSsh(config: Config, slot: SlotNumber, args: string[]): number {
  const name = slotNameOf(config.OSBOX_HOST_PREFIX, slot);
  const res = spawnSync("ssh", [name, ...args], { stdio: "inherit" });
  return res.status ?? 1;
}
