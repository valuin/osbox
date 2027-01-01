import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { RateLimitError, Sandbox, ServiceBusyError } from "e2b";

import { logEvent, shortArgv } from "../src/events.ts";
import { type Boxes, claimPoolSlot, cmdLease, keepAwake, leaseEnvOf, NO_ROOM } from "../src/pool.ts";
import { cmdUp, parseRoom, parseSteal, PROBE, type Room } from "../src/sandbox.ts";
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
    expect(cfg.OSBOX_IDLE_MS).toBe(1_800_000);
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

  test("help prints usage, also after a command, and a command run in the box keeps its own --help", () => {
    for (const argv of [["--help"], ["-h"], ["help"], ["rebuild-template", "--help"], ["down", "-h"], ["lease", "--help"]]) {
      expect(parseCli(argv, "osbox")).toEqual({ kind: "help" });
    }
    expect(parseCli(["exec", "--", "node", "--help"], "osbox")).toEqual({ kind: "exec", argv: ["node", "--help"] });
    expect(parseCli(["ssh", "1", "--help"], "osbox")).toEqual({ kind: "ssh", slot: 1, args: ["--help"] });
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

  /** Boxes that all have space and their CPU to themselves, but for the slots `rooms` names; `replaced` lists the slots replaced. */
  const boxesOf = (rooms: Record<number, Room> = {}, canReplace = true): Boxes & { replaced: number[] } => {
    const replaced: number[] = [];
    return {
      replaced,
      awake: async () => undefined,
      extend: async () => {},
      room: async (_, slot) => rooms[slot] ?? { kind: "free", freeMb: 20_000 },
      replace: async (_, slot) => {
        if (canReplace) replaced.push(slot);
        return canReplace;
      },
      steal: async () => 0,
      wake: () => {},
    };
  };
  /** Boxes on shared machines: slots with the same machine take its cores from each other once busy. */
  const onMachines = (machines: Record<number, string>): Boxes & { measured: number[] } => {
    const measured: number[] = [];
    return {
      ...boxesOf(),
      measured,
      steal: async (_, slot, busy) => {
        measured.push(slot);
        const sharing = busy.filter((other) => machines[other] === machines[slot]).length;
        return Math.round((100 * sharing) / (sharing + 1));
      },
    };
  };
  const full = (busy: boolean): Room => ({ kind: "full", id: "old", freeMb: 12, busy });
  const pool = (size: number) => parseConfig({ OSBOX_CACHE_DIR: tmpDir, OSBOX_MAX_POOL: String(size) });

  test("claimPoolSlot fans out 1..maxPool, then spreads extra leases over the least shared slots", async () => {
    const cfg = pool(2);
    const claim = async () => (await claimPoolSlot(cfg, boxesOf()))!;
    const [c1, c2, c3, c4, c5] = [await claim(), await claim(), await claim(), await claim(), await claim()];
    expect([c1, c2, c3, c4, c5].map((c) => [c.slot, c.dedicated])).toEqual([[1, true], [2, true], [1, false], [2, false], [1, false]]);
    expect(leaseEnvOf(cfg, c1)).toMatchObject({ OSBOX_HOST: "osbox-1", OSBOX_SLOT: "1", OSBOX_POOL: "osbox", OSBOX_DEDICATED: "1" });
    expect(leaseEnvOf(cfg, c3).OSBOX_DEDICATED).toBe("0");

    // Slot 1's own lease ended, but two runs still share it, so nobody gets it to themselves yet.
    c1.lease.release();
    expect(await claim()).toMatchObject({ dedicated: false });
    for (const c of [c2, c3, c4, c5]) c.lease.release();
    expect(await claim()).toMatchObject({ slot: 2, dedicated: true });
  });

  test("a full box nobody uses is replaced, and the lease gets the fresh one", async () => {
    const boxes = boxesOf({ 1: full(false) });
    expect(await claimPoolSlot(pool(2), boxes)).toMatchObject({ slot: 1, dedicated: true });
    expect(boxes.replaced).toEqual([1]);
  });

  test("a full box in use is skipped and left alone, and its slot is free for the next lease to check", async () => {
    const boxes = boxesOf({ 1: full(true) });
    expect(await claimPoolSlot(pool(2), boxes)).toMatchObject({ slot: 2, dedicated: true });
    expect(boxes.replaced).toEqual([]);
    expect(await claimPoolSlot(pool(2), boxesOf())).toMatchObject({ slot: 1, dedicated: true });
  });

  test("a full box that could not be replaced is skipped", async () => {
    expect(await claimPoolSlot(pool(2), boxesOf({ 1: full(false) }, false))).toMatchObject({ slot: 2 });
  });

  test.each<Room>([{ kind: "pausing" }, { kind: "unknown", error: "no answer" }])("a $kind box is passed over, and used only when no other slot is free", async (pausing) => {
    const first = (await claimPoolSlot(pool(2), boxesOf({ 1: pausing })))!;
    expect(first).toMatchObject({ slot: 2, dedicated: true });
    // Slot 1 was let go again, though slot 2 is held.
    expect(await claimPoolSlot(pool(2), boxesOf())).toMatchObject({ slot: 1, dedicated: true });
    first.lease.release();
    expect(await claimPoolSlot(pool(2), boxesOf({ 2: pausing }))).toMatchObject({ slot: 2, dedicated: true });
  });

  test("a slot without a box is taken once no slot with one is free", async () => {
    const boxes = boxesOf({ 1: { kind: "none" }, 3: { kind: "none" } });
    const taken: unknown[] = [];
    for (let i = 0; i < 4; i++) taken.push((await claimPoolSlot(pool(4), boxes))?.slot);
    expect(taken).toEqual([2, 4, 1, 3]);
  });

  test("a lease passes over a box that shares its machine with a busy one", async () => {
    const boxes = onMachines({ 1: "a", 2: "a", 3: "a", 4: "b" });
    expect(await claimPoolSlot(pool(4), boxes)).toMatchObject({ slot: 1, steal: 0 });
    expect(await claimPoolSlot(pool(4), boxes)).toMatchObject({ slot: 4, dedicated: true, steal: 0 });
    expect(boxes.measured).toEqual([1, 2, 3, 4]);
    // Slots 2 and 3 were let go: both machines are busy now, so the first of them is as good as any.
    expect(await claimPoolSlot(pool(4), boxes)).toMatchObject({ slot: 2, dedicated: true, steal: 50 });
    expect(await claimPoolSlot(pool(4), boxes)).toMatchObject({ slot: 3, dedicated: true, steal: 67 });
  });

  test("with every machine busy, a lease takes the least crowded box and lets the others go", async () => {
    const steals: Record<number, number> = { 1: 75, 2: 40, 3: 60 };
    const boxes: Boxes = { ...boxesOf(), steal: async (_, slot) => steals[slot] };
    expect(await claimPoolSlot(pool(3), boxes)).toMatchObject({ slot: 2, dedicated: true, steal: 40 });
    expect(fs.readdirSync(path.join(tmpDir, "locks"))).toEqual(["osbox-2.pool.lock"]);
  });

  test("running boxes are taken before paused ones", async () => {
    const boxes: Boxes = { ...boxesOf(), awake: async () => new Set([3, 4]) };
    const taken: unknown[] = [];
    for (let i = 0; i < 4; i++) taken.push((await claimPoolSlot(pool(4), boxes))?.slot);
    expect(taken).toEqual([3, 4, 1, 2]);
  });

  test("a paused box is woken only when every running one loses over half its CPU", async () => {
    const looked: number[] = [];
    const boxes = (steals: Record<number, number>): Boxes => ({
      ...boxesOf(),
      awake: async () => new Set([2, 3]),
      steal: async (_, slot) => (looked.push(slot), steals[slot]),
    });
    const crowded = await claimPoolSlot(pool(4), boxes({ 1: 0, 2: 50, 3: 45, 4: 0 }));
    expect(crowded).toMatchObject({ slot: 3, dedicated: true, steal: 45 });
    expect(looked.splice(0)).toEqual([2, 3]);
    crowded!.lease.release();
    expect(await claimPoolSlot(pool(4), boxes({ 1: 0, 2: 80, 3: 51, 4: 0 }))).toMatchObject({ slot: 1, dedicated: true, steal: 0 });
    expect(looked).toEqual([2, 3, 1]);
    expect(fs.readdirSync(path.join(tmpDir, "locks"))).toEqual(["osbox-1.pool.lock"]);
  });

  test("a lease that settles for a crowded box wakes a paused one, until the running boxes cover the machines", async () => {
    const running = new Set([2, 3]);
    const boxes = { ...onMachines({ 2: "a", 3: "a", 4: "b" }), awake: async () => running, wake: (slot: number) => void running.add(slot) };
    for (const slot of [2, 3, 4]) writeSlotState(tmpDir, `osbox-${slot}`, { id: `box-${slot}`, host: "h", slot, updatedAt: 1 });
    const pair = async () => {
      const claims = [await claimPoolSlot(pool(5), boxes), await claimPoolSlot(pool(5), boxes)];
      for (const claim of claims) claim?.lease.release();
      return claims.map((claim) => [claim?.slot, claim?.steal]);
    };
    expect(await pair()).toEqual([[2, 0], [3, 50]]);
    expect([...running]).toEqual([2, 3, 4]);
    expect(await pair()).toEqual([[2, 0], [4, 0]]);
    expect([...running]).toEqual([2, 3, 4]);
  });

  test("a lease measures at most OSBOX_CPU_TRIES boxes, and none when that is 1", async () => {
    const boxes = onMachines({});
    const crowded: Boxes = { ...boxes, steal: async (config, slot, busy) => (await boxes.steal(config, slot, busy), 90) };
    const cfg = (tries: string) => parseConfig({ OSBOX_CACHE_DIR: tmpDir, OSBOX_MAX_POOL: "9", OSBOX_CPU_TRIES: tries });
    expect(await claimPoolSlot(cfg("3"), crowded)).toMatchObject({ slot: 1, steal: 90 });
    expect(boxes.measured).toEqual([1, 2, 3]);
    const unmeasured = await claimPoolSlot(cfg("1"), crowded);
    expect(unmeasured).toMatchObject({ slot: 2, dedicated: true });
    expect(unmeasured?.steal).toBeUndefined();
    expect(boxes.measured).toEqual([1, 2, 3]);
  });

  test("a lease stops looking after four boxes that don't answer, and takes the first of them", async () => {
    const config = parseConfig({ OSBOX_CACHE_DIR: tmpDir, OSBOX_MAX_POOL: "32" });
    const asked: number[] = [];
    const boxes: Boxes = {
      ...boxesOf(),
      room: async (_, slot) => {
        asked.push(slot);
        return { kind: "unknown", error: "TimeoutError" };
      },
    };
    const claimed = await claimPoolSlot(config, boxes);
    expect(claimed?.slot).toBe(1);
    expect(asked).toEqual([1, 2, 3, 4]);
    // The boxes it gave up on are free for the next lease.
    expect((await claimPoolSlot(config, boxesOf()))?.slot).toBe(2);
  });

  test("a lease still finds the box that answers after three that don't", async () => {
    const config = parseConfig({ OSBOX_CACHE_DIR: tmpDir, OSBOX_MAX_POOL: "32" });
    const silent: Room = { kind: "unknown", error: "TimeoutError" };
    expect((await claimPoolSlot(config, boxesOf({ 1: silent, 2: silent, 3: silent })))?.slot).toBe(4);
  });

  describe("waking a paused box the provider has no room for", () => {
    const box = { id: "paused-box", host: "paused.example.com", slot: 1, updatedAt: 1 };
    let config: ReturnType<typeof parseConfig>;
    let create: ReturnType<typeof spyOn<typeof Sandbox, "create">>;
    const oldPath = process.env.PATH;

    beforeEach(() => {
      const bin = path.join(tmpDir, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "ssh"), "#!/bin/sh\nexit 255\n", { mode: 0o755 });
      process.env.PATH = `${bin}:${oldPath}`;
      config = parseConfig({ OSBOX_CACHE_DIR: tmpDir, E2B_API_KEY: "test" });
      writeSlotState(tmpDir, "osbox-1", box);
      create = spyOn(Sandbox, "create").mockRejectedValue(new Error("created a box"));
    });
    afterEach(() => {
      process.env.PATH = oldPath;
      create.mockRestore();
    });

    for (const refusal of [new RateLimitError("No sandbox capacity is free right now"), new ServiceBusyError("no capacity")]) {
      test(`${refusal.constructor.name}: asks again, then fails and keeps the box`, async () => {
        const connect = spyOn(Sandbox, "connect").mockRejectedValue(refusal);
        try {
          await expect(cmdUp(config, 1, [0, 0])).rejects.toThrow("osbox-1 keeps its box (paused-box)");
          expect(connect).toHaveBeenCalledTimes(3);
          expect(create).not.toHaveBeenCalled();
          expect(readSlotState(tmpDir, "osbox-1")?.id).toBe("paused-box");
        } finally {
          connect.mockRestore();
        }
      });
    }

    test("another error still replaces the box at once", async () => {
      const connect = spyOn(Sandbox, "connect").mockRejectedValue(new Error("broken"));
      try {
        await expect(cmdUp(config, 1, [0, 0])).rejects.toThrow("created a box");
        expect(connect).toHaveBeenCalledTimes(1);
      } finally {
        connect.mockRestore();
      }
    });
  });

  test("a box whose CPU can't be measured is used as it is", async () => {
    expect(await claimPoolSlot(pool(2), { ...boxesOf(), steal: async () => undefined })).toMatchObject({ slot: 1, dedicated: true });
  });

  test("a lease that has to share skips full boxes and never replaces one", async () => {
    const cfg = pool(2);
    for (let i = 0; i < 2; i++) await claimPoolSlot(cfg, boxesOf());
    const boxes = boxesOf({ 1: full(false) });
    expect(await claimPoolSlot(cfg, boxes)).toMatchObject({ slot: 2, dedicated: false });
    expect(boxes.replaced).toEqual([]);
  });

  test("with every box full and in use, the lease ends with 75 and its command never runs", async () => {
    const ran = path.join(tmpDir, "ran");
    expect(await cmdLease(pool(2), ["touch", ran], boxesOf({ 1: full(true), 2: full(true) }))).toBe(NO_ROOM);
    expect(fs.existsSync(ran)).toBe(false);
    expect(fs.readdirSync(path.join(tmpDir, "locks"))).toEqual([]);
  });

  test("parseRoom calls a box full when it lacks space or inodes, and busy when an SSH session runs something", () => {
    const room = (out: string) => parseRoom("id", out, 5000);
    expect(room("20480000 900000 0\n")).toEqual({ kind: "free", freeMb: 20_000 });
    expect(room("1024000 900000 0\n")).toEqual({ kind: "full", id: "id", freeMb: 1000, busy: false });
    expect(room("20480000 12 2\n")).toEqual({ kind: "full", id: "id", freeMb: 20_000, busy: true });
    expect(room("df: error\n")).toEqual({ kind: "unknown", error: "unreadable probe output: df: error" });
  });

  test("parseSteal reads the CPU time other boxes took between two /proc/stat lines", () => {
    const cpu = (user: number, idle: number, steal: number) => `cpu  ${user} 0 10 ${idle} 0 0 5 ${steal} 7 0`;
    expect(parseSteal(`${cpu(100, 900, 50)}\n${cpu(250, 900, 200)}\n`)).toBe(50);
    expect(parseSteal(`${cpu(100, 900, 50)}\n${cpu(400, 900, 50)}\n`)).toBe(0);
    expect(parseSteal(`${cpu(1, 1, 1)}\n${cpu(1, 1, 1)}\n`)).toBeUndefined();
    expect(parseSteal("sh: nproc: not found\n")).toBeUndefined();
  });

  test("the probe counts what runs under an SSH session, and gives a disk that takes no writes no free space", () => {
    const bin = path.join(tmpDir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "df"), '#!/bin/sh\necho head\n[ "$1" = -Pk ] && echo "/dev/vda 9 9 5120 1% /" || echo "/dev/vda 9 9 777 1% /"\n', { mode: 0o755 });
    const probe = (ps: string, home = tmpDir) => {
      fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\ncat <<'X'\n${ps}\nX\n`, { mode: 0o755 });
      return spawnSync("sh", ["-c", PROBE], { encoding: "utf8", env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } }).stdout;
    };
    const idle = " 1 0 init\n 10 1 sshd\n 11 10 sshd\n 12 11 sshd\n 20 1 websocat\n 30 1 bun";
    expect(probe(idle)).toBe("5120 777 0\n");
    expect(probe(`${idle}\n 13 12 bash\n 14 13 bun`)).toBe("5120 777 1\n");

    const readOnly = path.join(tmpDir, "read-only");
    fs.mkdirSync(readOnly, { mode: 0o555 });
    expect(probe(idle, readOnly)).toBe("0 777 0\n");
  });
});

/** Stands in for the provider's API; `handle` answers one request with a status, a body and headers. */
async function withProvider<T>(
  handle: (method: string, url: URL, req: Request) => { status?: number; body?: unknown; headers?: Record<string, string> } | Response | Promise<Response>,
  fn: (run: (...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>, cacheDir: string, asked: string[]) => Promise<T>,
): Promise<T> {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "osbox-api-"));
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      asked.push(`${req.method} ${url.pathname}`);
      const reply = handle(req.method, url, req);
      if (reply instanceof Response || reply instanceof Promise) return reply;
      const { status = 200, body = {}, headers } = reply;
      return status === 204 ? new Response(null, { status }) : Response.json(body, { status, headers });
    },
  });
  // No SSH here: a box that is down.
  fs.writeFileSync(path.join(cacheDir, "ssh"), "#!/bin/sh\nexit 255\n", { mode: 0o755 });
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["node", path.resolve(import.meta.dir, "../src/osbox.ts"), ...args], {
      env: {
        ...process.env, OSBOX_CACHE_DIR: cacheDir, OSBOX_HOST_PREFIX: "osbox", OSBOX_SSH_MUX_PATH: "", E2B_API_KEY: "e2b_00",
        E2B_API_URL: `http://127.0.0.1:${server.port}`, E2B_SANDBOX_URL: `http://127.0.0.1:${server.port}`, PATH: `${cacheDir}:${process.env.PATH}`,
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, stdout, stderr };
  };
  try {
    return await fn(run, cacheDir, asked);
  } finally {
    server.stop(true);
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

describe("provider calls", () => {
  const box = (id: string, prefix: string, slot: string) => ({
    sandboxID: id, templateID: "t", alias: "osbox", clientID: "c", startedAt: "2026-12-22T00:00:00Z", endAt: "2026-12-22T00:05:00Z",
    cpuCount: 8, memoryMB: 16384, diskSizeMB: 25600, envdVersion: "0.4.0", state: "paused", metadata: { role: "osbox", prefix, slot },
  });

  test("status lists every page and says which boxes this machine's pool uses", () =>
    withProvider(
      (_, url) =>
        url.searchParams.get("nextToken")
          ? { body: [box("second", "osbox", "2")] }
          : { body: [box("first", "osbox", "1")], headers: { "x-next-token": "more" } },
      async (run, cacheDir) => {
        writeSlotState(cacheDir, "osbox-2", { id: "second", host: "h", slot: 2, updatedAt: 1 });
        expect((await run("status")).stdout).toBe("SLOT\tSTATE\tID\tIN USE HERE\nosbox-1\tpaused\tfirst\tno\nosbox-2\tpaused\tsecond\tyes\n");
      },
    ));

  test.each([
    ["is still pausing when the connection drops counts as paused", () => new Response(new ReadableStream({ start: (c) => c.error(new Error("dropped")) })), "paused osbox-1 (b1)\n", 2],
    ["the provider refuses to pause is reported at once", () => ({ status: 500, body: { code: 500, message: "no space" } }), "pause osbox-1: 500: no space\n", 0],
  ])("a box that %s", (_, answer, said, looks) => {
    let looked = 0;
    return withProvider(
      (method, url) => {
        if (url.pathname.endsWith("/pause")) return answer();
        return { body: { ...box("b1", "osbox", "1"), state: method === "GET" && ++looked > 1 ? "paused" : "running" } };
      },
      async (run, cacheDir) => {
        writeSlotState(cacheDir, "osbox-1", { id: "b1", host: "h", slot: 1, updatedAt: 1 });
        expect((await run("pause", "1")).stderr).toBe(said);
        expect(looked).toBe(looks);
      },
    );
  });

  test("down all asks only for its own prefix's boxes", () =>
    withProvider(
      (method, url) => {
        if (method === "DELETE") return { status: 204 };
        const mine = decodeURIComponent(url.searchParams.get("metadata") ?? "").includes("prefix=osbox");
        return { body: mine ? [box("lost", "osbox", "1")] : [box("lost", "osbox", "1"), box("theirs", "other", "1")] };
      },
      async (run, _, asked) => {
        expect((await run("down", "all")).code).toBe(0);
        expect(asked.filter((a) => a.startsWith("DELETE"))).toEqual(["DELETE /sandboxes/lost"]);
      },
    ));

  /** One command in a box, as envd answers it: started, `stdout`, exit 0. */
  const ran = (stdout: string) => {
    const frame = (message: object, flags = 0) => {
      const json = Buffer.from(JSON.stringify(message));
      const head = Buffer.alloc(5);
      head.writeUInt8(flags, 0);
      head.writeUInt32BE(json.length, 1);
      return Buffer.concat([head, json]);
    };
    const events = [
      frame({ event: { start: { pid: 1 } } }),
      frame({ event: { data: { stdout: Buffer.from(stdout).toString("base64") } } }),
      frame({ event: { end: { exited: true, status: "exit status 0" } } }),
      frame({}, 2),
    ];
    return new Response(Buffer.concat(events), { headers: { "content-type": "application/connect+json" } });
  };

  test("a lease leaves a box that stops answering for the next one", () =>
    withProvider(
      (_, url) => {
        if (url.pathname.includes("/silent")) return new Promise(() => {});
        return url.pathname.startsWith("/process.Process/") ? ran("20000 900000 0\n") : { body: box("awake", "osbox", "2") };
      },
      async (run, cacheDir) => {
        fs.writeFileSync(path.join(cacheDir, "ssh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        writeSlotState(cacheDir, "osbox-1", { id: "silent", host: "h", slot: 1, updatedAt: 1 });
        writeSlotState(cacheDir, "osbox-2", { id: "awake", host: "h", slot: 2, updatedAt: 1 });
        const started = Date.now();
        expect((await run("lease", "--", "sh", "-c", 'echo "$OSBOX_HOST"')).stdout).toBe("osbox-2\n");
        expect(Date.now() - started).toBeLessThan(20_000);
      },
    ), 60_000);

  test.each([
    ["takes a running box before a paused one", 200, "osbox-2\n"],
    ["takes boxes in order when the provider doesn't say which run", 500, "osbox-1\n"],
  ])("a lease %s", (_, status, taken) =>
    withProvider(
      (_, url) => {
        if (url.pathname.startsWith("/process.Process/")) return ran("20000000 900000 0\n");
        if (!url.pathname.endsWith("/sandboxes")) return { body: box(url.pathname.split("/")[2]!, "osbox", "1") };
        const mine = decodeURIComponent(url.searchParams.get("metadata") ?? "").includes("prefix=osbox");
        return { status, body: mine && url.searchParams.get("state") === "running" ? [box("awake", "osbox", "2")] : [] };
      },
      async (run, cacheDir) => {
        fs.writeFileSync(path.join(cacheDir, "ssh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        writeSlotState(cacheDir, "osbox-1", { id: "asleep", host: "h", slot: 1, updatedAt: 1 });
        writeSlotState(cacheDir, "osbox-2", { id: "awake", host: "h", slot: 2, updatedAt: 1 });
        expect((await run("lease", "--", "sh", "-c", 'echo "$OSBOX_HOST"')).stdout).toBe(taken);
      },
    ), 30_000);

  test("a box that stopped before it could be resumed is killed once another takes its slot", () => {
    let dir = "";
    return withProvider(
      (method, url, req) => {
        if (url.pathname.startsWith("/process.Process/")) {
          if (req.headers.get("e2b-sandbox-id") === "stopped") return { status: 502, body: { code: 502, message: "The sandbox was not found" } };
          return ran("ok\n");
        }
        if (method === "DELETE") return { status: 204 };
        if (url.pathname.endsWith("/sandboxes")) {
          fs.writeFileSync(path.join(dir, "ssh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          return { status: 201, body: box("fresh", "osbox", "1") };
        }
        return { body: box("stopped", "osbox", "1") };
      },
      async (run, cacheDir, asked) => {
        dir = cacheDir;
        writeSlotState(cacheDir, "osbox-1", { id: "stopped", host: "h", slot: 1, updatedAt: 1 });
        expect((await run("up", "1")).stderr).toContain("osbox-1 is up (fresh)");
        expect(readSlotState(cacheDir, "osbox-1")?.id).toBe("fresh");
        expect(asked.filter((a) => a.startsWith("DELETE"))).toEqual(["DELETE /sandboxes/stopped"]);
      },
    );
  });

  test("a slot keeps its box when resuming it and creating another both fail, and the log says why", () =>
    withProvider(
      () => ({ status: 500, body: { code: 500, message: "provider is down" } }),
      async (run, cacheDir) => {
        writeSlotState(cacheDir, "osbox-1", { id: "kept", host: "h", slot: 1, updatedAt: 1 });
        expect((await run("up", "1")).code).toBe(1);
        expect(readSlotState(cacheDir, "osbox-1")?.id).toBe("kept");
        const day = fs.readdirSync(path.join(cacheDir, "events"))[0]!;
        const events = fs.readFileSync(path.join(cacheDir, "events", day), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        expect(events[0]).toMatchObject({ kind: "resume-failed", slot: 1, id: "kept" });
        expect(events[0].error).toContain("provider is down");
      },
    ));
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

  const boxes: Boxes = { awake: async () => undefined, extend: async () => {}, room: async () => ({ kind: "none" }), replace: async () => false, steal: async () => 0, wake: () => {} };

  test("a lease logs its slot, command and how long it held the slot", async () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: cacheDir, OSBOX_MAX_POOL: "2" });
    expect(await cmdLease(cfg, ["/bin/sh", "-c", "exit 3"], boxes)).toBe(3);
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
    expect(await cmdLease(cfg, ["/bin/sh", "-c", 'test -n "$TRACEPARENT"'], boxes)).toBe(0);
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
    const code = await cmdLease(cfg, ["/bin/sh", "-c", "exit 0"], {
      ...boxes,
      extend: async () => {
        throw new Error("sandbox not found");
      },
    });
    expect(code).toBe(0);
    const events = lines(new Date().toISOString().slice(0, 10));
    expect(events.find((e) => e.kind === "extend-failed")).toMatchObject({ slot: 1, error: "Error: sandbox not found" });
    expect(events.at(-1)).toMatchObject({ kind: "release", code: 0 });
  });

  test("a signal to the lease goes to its command, and the lease ends when the command does", async () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: cacheDir, OSBOX_MAX_POOL: "1" });
    const leased = cmdLease(cfg, ["/bin/sh", "-c", "trap 'exit 7' TERM; while :; do sleep 0.05; done"], boxes);
    await new Promise((r) => setTimeout(r, 200));
    process.kill(process.pid, "SIGTERM");
    expect(await leased).toBe(7);
    expect(lines(new Date().toISOString().slice(0, 10)).at(-1)).toMatchObject({ kind: "release", code: 7 });
  });

  test("long argv words are cut", () => {
    expect(shortArgv(["sh", "x".repeat(500)])).toEqual(["sh", `${"x".repeat(120)}…`]);
  });
});

describe("a lock whose holder died", () => {
  test("goes to one of the processes that want it at once", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "osbox-race-"));
    const locks = 400;
    // No process has this pid: it is over every system's limit.
    for (let i = 0; i < locks; i++) fs.writeFileSync(path.join(dir, `${i}.lock`), JSON.stringify({ pid: 99_999_999, startedAt: 1, nonce: `dead-${i}` }));
    const racer = `
      const { tryAcquireLease } = await import(${JSON.stringify(path.join(import.meta.dir, "../src/store.ts"))});
      while (Date.now() < Number(process.argv[1]));
      const got = [];
      for (let i = 0; i < ${locks}; i++) if (tryAcquireLease(${JSON.stringify(dir)} + "/" + i + ".lock")) got.push(i);
      console.log(got.join(" "));
      setTimeout(() => {}, 1500);`;
    const start = String(Date.now() + 700);
    const got = await Promise.all(Array.from({ length: 6 }, async () => {
      const { stdout } = await promisify(execFile)("node", ["--input-type=module", "-e", racer, start]);
      return stdout.trim().split(" ").filter(Boolean).map(Number);
    }));
    fs.rmSync(dir, { recursive: true, force: true });
    expect(got.flat().sort((a, b) => a - b)).toEqual(Array.from({ length: locks }, (_, i) => i));
  }, 30_000);
});
