import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { logEvent, shortArgv } from "../src/events.ts";
import { claimPoolSlot, cmdLease, keepAwake, leaseEnvOf } from "../src/pool.ts";
import { parseCli, parseConfig, resolveApiKey, resolveSshPubKey, slotNameOf } from "../src/schema.ts";
import {
  listCachedSlots,
  readSlotState,
  removeSlotState,
  statePathOf,
  tryAcquireLease,
  withLease,
  writeSlotState,
} from "../src/store.ts";
import { resolveWsTarget } from "../src/ws-proxy.ts";

describe("schema & config parsing", () => {
  test("parses defaults cleanly", () => {
    const cfg = parseConfig({});
    expect(cfg.E2B_DOMAIN).toBe("sandbox.openscale.so");
    expect(cfg.OSBOX_TEMPLATE).toBe("osbox");
    expect(cfg.OSBOX_IDLE_MS).toBe(300_000);
    expect(cfg.OSBOX_MAX_POOL).toBe(4);
    expect(cfg.OSBOX_HOST_PREFIX).toBe("osbox");
    expect(cfg.OSBOX_PLAYWRIGHT).toEqual(["playwright@1.65.0"]);
  });

  test("parses OSBOX_PLAYWRIGHT as a list of npm specs", () => {
    const cfg = parseConfig({ OSBOX_PLAYWRIGHT: "playwright@1.65.0, flashwright@1.64.1-flashwright.12" });
    expect(cfg.OSBOX_PLAYWRIGHT).toEqual(["playwright@1.65.0", "flashwright@1.64.1-flashwright.12"]);
  });

  test("rejects invalid env values with clear error messages", () => {
    expect(() => parseConfig({ OSBOX_MAX_POOL: "0" })).toThrow(/OSBOX_MAX_POOL/);
    expect(() => parseConfig({ OSBOX_MAX_POOL: "abc" })).toThrow(/OSBOX_MAX_POOL/);
    expect(() => parseConfig({ OSBOX_HOST_PREFIX: "BAD_PREFIX" })).toThrow(/OSBOX_HOST_PREFIX/);
    expect(() => parseConfig({ OSBOX_IDLE_MS: "1000" })).toThrow(/OSBOX_IDLE_MS/);
    expect(() => parseConfig({ OSBOX_PLAYWRIGHT: "playwright; rm -rf /" })).toThrow(/OSBOX_PLAYWRIGHT/);
    expect(() => parseConfig({ OSBOX_PLAYWRIGHT: " , " })).toThrow(/OSBOX_PLAYWRIGHT/);
  });

  test("parses CLI commands into a discriminated union", () => {
    expect(parseCli([], "osbox")).toEqual({ kind: "status" });
    expect(parseCli(["up"], "osbox")).toEqual({ kind: "up", slot: 1 });
    expect(parseCli(["up", "3"], "osbox")).toEqual({ kind: "up", slot: 3 });
    expect(parseCli(["up", "osbox-2"], "osbox")).toEqual({ kind: "up", slot: 2 });
    expect(parseCli(["down", "all"], "osbox")).toEqual({ kind: "down", target: { kind: "all" } });
    expect(parseCli(["down", "2"], "osbox")).toEqual({ kind: "down", target: { kind: "slot", slot: 2 } });
    expect(parseCli(["pause"], "osbox")).toEqual({ kind: "pause", target: { kind: "all" } });
    expect(parseCli(["ssh", "2", "uptime"], "osbox")).toEqual({ kind: "ssh", slot: 2, args: ["uptime"] });
    expect(parseCli(["ssh", "uptime"], "osbox")).toEqual({ kind: "ssh", slot: 1, args: ["uptime"] });
    expect(parseCli(["lease", "--", "echo", "hi"], "osbox")).toEqual({ kind: "lease", argv: ["echo", "hi"] });
    expect(parseCli(["exec", "--", "uname", "-a"], "osbox")).toEqual({ kind: "exec", argv: ["uname", "-a"] });
    expect(parseCli(["route", "osbox-1"], "osbox")).toEqual({ kind: "route", target: "osbox-1" });
    expect(parseCli(["rebuild-template"], "osbox")).toEqual({ kind: "rebuild-template" });

    expect(() => parseCli(["up", "99"], "osbox")).toThrow(/invalid slot/);
    expect(() => parseCli(["lease"], "osbox")).toThrow(/lease requires/);
    expect(() => parseCli(["exec", "--"], "osbox")).toThrow(/exec requires/);
    expect(() => parseCli(["route"], "osbox")).toThrow(/route requires/);
    expect(() => parseCli(["bogus"], "osbox")).toThrow(/unknown command/);
  });
});

describe("store, leases & pool claiming", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "osbox-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("resolves API key from env or file and rejects empty/missing", () => {
    const keyFile = path.join(tmpDir, "key");
    fs.writeFileSync(keyFile, "  sk-test-123 \n");
    expect(resolveApiKey(parseConfig({ OSBOX_KEY_FILE: keyFile }))).toBe("sk-test-123");
    expect(resolveApiKey(parseConfig({ E2B_API_KEY: "sk-env", OSBOX_KEY_FILE: keyFile }))).toBe("sk-env");

    fs.writeFileSync(keyFile, "   \n");
    expect(() => resolveApiKey(parseConfig({ OSBOX_KEY_FILE: keyFile }))).toThrow(/empty/);
    expect(() => resolveApiKey(parseConfig({ OSBOX_KEY_FILE: path.join(tmpDir, "nope") }))).toThrow(/could not read/);
  });

  test("reads the SSH public key and rejects empty/missing", () => {
    const pubFile = path.join(tmpDir, "id.pub");
    fs.writeFileSync(pubFile, "ssh-ed25519 AAAA test\n");
    expect(resolveSshPubKey(parseConfig({ OSBOX_SSH_PUBKEY: pubFile }))).toBe("ssh-ed25519 AAAA test");
    fs.writeFileSync(pubFile, "  \n");
    expect(() => resolveSshPubKey(parseConfig({ OSBOX_SSH_PUBKEY: pubFile }))).toThrow(/empty/);
    expect(() => resolveSshPubKey(parseConfig({ OSBOX_SSH_PUBKEY: path.join(tmpDir, "nope") }))).toThrow(/could not read OSBOX_SSH_PUBKEY/);
  });

  test("reads/writes slot state atomically and ignores corrupt JSON", () => {
    const name = slotNameOf("osbox", 2);
    writeSlotState(tmpDir, name, { id: "sbx-1", host: "8081-sbx-1.sandbox.openscale.so", slot: 2, updatedAt: 123 });
    expect(readSlotState(tmpDir, name)?.id).toBe("sbx-1");
    expect(listCachedSlots(tmpDir, "osbox")).toEqual([2]);
    expect(resolveWsTarget(name, tmpDir)).toBe("wss://8081-sbx-1.sandbox.openscale.so");
    expect(resolveWsTarget("wss://direct.example", tmpDir)).toBe("wss://direct.example");

    fs.writeFileSync(statePathOf(tmpDir, name), "{corrupt");
    expect(readSlotState(tmpDir, name)).toBeNull();
    expect(() => resolveWsTarget(name, tmpDir)).toThrow(/no valid cached host/);

    removeSlotState(tmpDir, name);
    expect(listCachedSlots(tmpDir, "osbox")).toEqual([]);
  });

  test("leases enforce exclusion, reap dead PIDs, and never clobber another nonce", () => {
    const lockPath = path.join(tmpDir, "locks/slot-1.lock");
    const held = tryAcquireLease(lockPath);
    expect(held).not.toBeNull();
    expect(tryAcquireLease(lockPath)).toBeNull();

    // If another lease replaced the file, releasing the old handle must not delete it.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: "other" }));
    held!.release();
    expect(fs.existsSync(lockPath)).toBe(true);

    // A dead PID lease is reaped automatically.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, startedAt: 1, nonce: "dead" }));
    const reacquired = tryAcquireLease(lockPath);
    expect(reacquired).not.toBeNull();
    reacquired!.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("withLease serializes async work", async () => {
    const lockPath = path.join(tmpDir, "locks/up.lock");
    const order: string[] = [];
    await Promise.all([
      withLease(lockPath, 5000, async () => {
        order.push("a-start");
        await Bun.sleep(40);
        order.push("a-end");
      }),
      withLease(lockPath, 5000, async () => {
        order.push("b-start");
        await Bun.sleep(10);
        order.push("b-end");
      }),
    ]);
    expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);
  });

  test("claimPoolSlot fans out 1..maxPool then overflows to slot 1", () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: tmpDir, OSBOX_MAX_POOL: "2" });
    const c1 = claimPoolSlot(cfg);
    const c2 = claimPoolSlot(cfg);
    const c3 = claimPoolSlot(cfg);
    expect(c1.slot).toBe(1);
    expect(c1.dedicated).toBe(true);
    expect(leaseEnvOf(cfg, c1)).toMatchObject({
      OSBOX_HOST: "osbox-1",
      OSBOX_SLOT: "1",
      OSBOX_POOL: "osbox",
      OSBOX_DEDICATED: "1",
    });
    expect(c2.slot).toBe(2);
    expect(c2.dedicated).toBe(true);
    expect(c3.slot).toBe(1);
    expect(c3.dedicated).toBe(false);
    expect(leaseEnvOf(cfg, c3).OSBOX_DEDICATED).toBe("0");

    c1.lease?.release();
    const c4 = claimPoolSlot(cfg);
    expect(c4.slot).toBe(1);
    expect(c4.dedicated).toBe(true);
    c2.lease?.release();
    c4.lease?.release();
  });
});

describe("event log", () => {
  let cacheDir: string;
  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "osbox-events-"));
  });
  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  const lines = (day: string) =>
    fs
      .readFileSync(path.join(cacheDir, "events", `${day}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  test("appends one line per event to the day's file, and a new day drops files past 30 days", () => {
    const events = path.join(cacheDir, "events");
    fs.mkdirSync(events);
    for (const day of ["2026-11-01", "2026-11-17", "2026-11-18"]) fs.writeFileSync(path.join(events, `${day}.jsonl`), "");
    logEvent(cacheDir, { kind: "pause", slot: 2, id: "a" }, new Date("2026-12-18T01:00:00Z"));
    logEvent(cacheDir, { kind: "down", slot: 2, id: "a" }, new Date("2026-12-18T02:00:00Z"));
    expect(fs.readdirSync(events).sort()).toEqual(["2026-11-18.jsonl", "2026-12-18.jsonl"]);
    expect(lines("2026-12-18").map((e) => [e.at, e.kind, e.slot])).toEqual([
      ["2026-12-18T01:00:00.000Z", "pause", 2],
      ["2026-12-18T02:00:00.000Z", "down", 2],
    ]);
  });

  test("an unwritable cache dir doesn't throw", () => {
    fs.writeFileSync(path.join(cacheDir, "events"), "a file, not a folder");
    expect(() => logEvent(cacheDir, { kind: "pause", slot: 1, id: "a" })).not.toThrow();
  });

  const noExtend = async () => {};

  test("a lease logs its slot, command and how long it held the slot", async () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: cacheDir, OSBOX_MAX_POOL: "2" });
    expect(await cmdLease(cfg, ["/bin/sh", "-c", "exit 3"], noExtend)).toBe(3);
    const [lease, release] = lines(new Date().toISOString().slice(0, 10));
    expect(lease).toMatchObject({ kind: "lease", slot: 1, dedicated: true, argv: ["/bin/sh", "-c", "exit 3"], cwd: process.cwd() });
    expect(release).toMatchObject({ kind: "release", slot: 1, dedicated: true, code: 3 });
    expect(release.ms).toBeGreaterThanOrEqual(0);
    expect(release.runId).toMatch(/^[a-f0-9]{32}$/);
    expect(release.attemptId).toMatch(/^[a-f0-9]{16}$/);
    expect(release.osbox.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(release).toMatchObject({ runId: lease.runId, attemptId: lease.attemptId, template: "osbox" });
    expect(release.templateVersion).toBeUndefined();
  });

  test("up preserves the caller trace across processes, including failed setup", () => {
    const runId = "1".repeat(32);
    const attemptId = "2".repeat(16);
    const env = {
      OSBOX_CACHE_DIR: cacheDir, OSBOX_KEY_FILE: path.join(cacheDir, "missing"),
      TRACEPARENT: `00-${runId}-${attemptId}-01`, PATH: `${cacheDir}:${process.env.PATH}`,
    };
    const up = (key: string) => spawnSync("node", [path.resolve(import.meta.dir, "../src/osbox.ts"), "up"], {
      env: { ...env, E2B_API_KEY: key },
    });
    expect(up("").status).toBe(1);
    fs.writeFileSync(path.join(cacheDir, "ssh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const templateVersion = crypto.randomUUID();
    writeSlotState(cacheDir, "osbox-1", { id: "warm", host: "sandbox", updatedAt: 1, slot: 1, templateVersion });
    expect(up("fixture-only").status).toBe(0);
    const events = lines(new Date().toISOString().slice(0, 10));
    expect(events[0]).toMatchObject({ kind: "up-failed", runId, attemptId, stage: "config" });
    expect(events[1]).toMatchObject({ kind: "up", how: "warm", runId, attemptId, templateVersion });
    expect(JSON.stringify(events)).not.toContain("fixture-only");
  });

  test("a lease identifies the cached image even when the template alias has moved", async () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: cacheDir, OSBOX_TEMPLATE: "new-alias" });
    const templateVersion = crypto.randomUUID();
    writeSlotState(cacheDir, "osbox-1", { id: "cached", host: "sandbox", updatedAt: 1, slot: 1, templateVersion });
    expect(await cmdLease(cfg, ["/bin/sh", "-c", 'test -n "$TRACEPARENT"'], noExtend)).toBe(0);
    const events = lines(new Date().toISOString().slice(0, 10));
    expect(events.at(-1)).toMatchObject({ kind: "release", cachedSandboxId: "cached", template: "new-alias", templateVersion });
  });

  test("keepAwake extends at once, then on each interval, until stopped", async () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: cacheDir, OSBOX_MAX_POOL: "2" });
    const slots: number[] = [];
    const stop = keepAwake(cfg, 2, async (_, slot) => void slots.push(slot), 20);
    await new Promise((r) => setTimeout(r, 70));
    stop();
    const seen = slots.length;
    await new Promise((r) => setTimeout(r, 50));
    // Once at the start, then every 20 ms, and nothing after stop.
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(slots.length).toBe(seen);
    expect(new Set(slots)).toEqual(new Set([2]));
  });

  test("a failed extension is logged and the lease carries on", async () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: cacheDir, OSBOX_MAX_POOL: "1" });
    const code = await cmdLease(cfg, ["/bin/sh", "-c", "exit 0"], async () => {
      throw new Error("sandbox not found");
    });
    expect(code).toBe(0);
    const events = lines(new Date().toISOString().slice(0, 10));
    expect(events.find((e) => e.kind === "extend-failed")).toMatchObject({ slot: 1, error: "Error: sandbox not found" });
    expect(events.at(-1)).toMatchObject({ kind: "release", code: 0 });
  });

  test("a signal to the lease goes to its command, and the lease ends when the command does", async () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: cacheDir, OSBOX_MAX_POOL: "1" });
    const leased = cmdLease(cfg, ["/bin/sh", "-c", "trap 'exit 7' TERM; while :; do sleep 0.05; done"], noExtend);
    await new Promise((r) => setTimeout(r, 200));
    process.kill(process.pid, "SIGTERM");
    expect(await leased).toBe(7);
    expect(lines(new Date().toISOString().slice(0, 10)).at(-1)).toMatchObject({ kind: "release", code: 7 });
  });

  test("long argv words are cut", () => {
    expect(shortArgv(["sh", "x".repeat(500)])).toEqual(["sh", `${"x".repeat(120)}…`]);
  });
});
