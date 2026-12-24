// Single source of truth for every external boundary: env config, on-disk JSON state,
// pool slot leases, and CLI commands. Everything is parsed once at the boundary into
// typed values; downstream modules never re-parse strings or default missing fields.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as v from "valibot";

const NonEmpty = v.pipe(v.string(), v.trim(), v.minLength(1, "a non-empty string"));

const PositiveInt = (min: number, max: number, label: string) =>
  v.pipe(
    v.string(),
    v.regex(/^\d{1,12}$/, label),
    v.transform(Number),
    v.integer(label),
    v.minValue(min, label),
    v.maxValue(max, label),
  );

export const SlotNumber = v.pipe(
  v.number(),
  v.integer("a whole slot number"),
  v.minValue(1, "at least 1"),
  v.maxValue(32, "at most 32"),
);
export type SlotNumber = v.InferOutput<typeof SlotNumber>;

export const SlotInput = PositiveInt(1, 32, "a slot number from 1 to 32");

const HostPrefix = v.pipe(
  v.string(),
  v.regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "a lowercase hostname prefix (a-z, 0-9, -)"),
);

const EnvSchema = v.object({
  E2B_DOMAIN: v.optional(NonEmpty, "sandbox.openscale.so"),
  E2B_API_KEY: v.optional(NonEmpty),
  OSBOX_KEY_FILE: v.optional(NonEmpty, path.join(os.homedir(), ".config/openscale/api-key")),
  OSBOX_TEMPLATE: v.optional(NonEmpty, "osbox"),
  OSBOX_IDLE_MS: v.optional(PositiveInt(30_000, 24 * 3600_000, "milliseconds between 30000 and 86400000"), "1800000"),
  OSBOX_MAX_POOL: v.optional(PositiveInt(1, 32, "a pool size from 1 to 32"), "4"),
  /** A lease skips or replaces a box with less free disk than this. */
  OSBOX_MIN_FREE_MB: v.optional(PositiveInt(0, 1_000_000, "megabytes between 0 and 1000000"), "5000"),
  /** Free boxes a lease looks at for one with its CPU to itself; 1 takes the first free box unmeasured. */
  OSBOX_CPU_TRIES: v.optional(PositiveInt(1, 32, "a number of boxes from 1 to 32"), "4"),
  OSBOX_HOST_PREFIX: v.optional(HostPrefix, "osbox"),
  OSBOX_CACHE_DIR: v.optional(
    NonEmpty,
    path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "osbox"),
  ),
  /** Public key baked into the template's authorized_keys by `rebuild-template`. */
  OSBOX_SSH_PUBKEY: v.optional(NonEmpty, path.join(os.homedir(), ".ssh/osbox.pub")),
  /**
   * Comma-separated npm specs whose Chromium `rebuild-template` installs, one per Playwright build
   * the template must run (a fork like flashwright pins its own Chromium revision).
   */
  OSBOX_PLAYWRIGHT: v.optional(
    v.pipe(
      v.string(),
      v.transform((s) => s.split(",").map((p) => p.trim()).filter(Boolean)),
      v.minLength(1, "at least one npm spec"),
      v.everyItem((p) => /^@?[a-z0-9][\w./-]*@[\w.+-]+$/.test(p), "npm specs like playwright@1.65.0"),
    ),
    "playwright@1.65.0",
  ),
  /** Optional SSH ControlPath pattern to close on sandbox recreate/down (e.g. /tmp/ssh-%C). */
  OSBOX_SSH_MUX_PATH: v.optional(NonEmpty),
  /** GitHub repos whose `openscale` jobs `osbox ci` runs, comma separated. */
  OSBOX_CI_REPOS: v.optional(
    v.pipe(
      v.string(),
      v.transform((s) => s.split(",").map((r) => r.trim()).filter(Boolean)),
      v.everyItem((r) => /^[\w.-]+\/[\w.-]+$/.test(r), "owner/repo names"),
    ),
    "",
  ),
  /** CI boxes at once. Our boxes share CPU: with four busy ones, each loses about half of its share to the others. */
  OSBOX_CI_MAX: v.optional(PositiveInt(1, 32, "a number of boxes from 1 to 32"), "2"),
  OSBOX_CI_TEMPLATE: v.optional(NonEmpty, "osbox-ci"),
});

export type Config = v.InferOutput<typeof EnvSchema>;
type EnvKey = keyof v.InferInput<typeof EnvSchema>;

export function parseConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw: Partial<Record<EnvKey, string>> = {};
  for (const key of Object.keys(EnvSchema.entries) as EnvKey[]) {
    const val = env[key];
    if (val) raw[key] = val;
  }
  const result = v.safeParse(EnvSchema, raw);
  if (result.success) return result.output;
  throw new Error(
    result.issues
      .map((i) => {
        const key = i.path?.[0]?.key as EnvKey;
        return `${key} must be ${i.message}, not ${JSON.stringify(raw[key])}`;
      })
      .join("\n"),
  );
}

/** Reads and validates the API key from config.E2B_API_KEY or config.OSBOX_KEY_FILE. */
export function resolveApiKey(config: Config): string {
  if (config.E2B_API_KEY) return config.E2B_API_KEY;
  return readNonEmpty(config.OSBOX_KEY_FILE, "API key", "missing E2B_API_KEY and could not read");
}

/** Reads the SSH public key at config.OSBOX_SSH_PUBKEY; only `rebuild-template` needs it. */
export function resolveSshPubKey(config: Config): string {
  return readNonEmpty(config.OSBOX_SSH_PUBKEY, "SSH public key", "could not read OSBOX_SSH_PUBKEY");
}

function readNonEmpty(file: string, what: string, readError: string): string {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`${readError} ${file}: ${(err as Error).message}`);
  }
  const parsed = v.safeParse(NonEmpty, content);
  if (!parsed.success) throw new Error(`${what} in ${file} is empty`);
  return parsed.output;
}

export const TemplateVersion = v.pipe(v.string(), v.uuid());
export const SlotStateSchema = v.object({
  id: NonEmpty,
  host: NonEmpty,
  slot: SlotNumber,
  templateVersion: v.optional(TemplateVersion),
  updatedAt: v.number(),
});
export type SlotState = v.InferOutput<typeof SlotStateSchema>;

export const LeaseSchema = v.object({
  pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
  startedAt: v.number(),
  nonce: NonEmpty,
});
export type Lease = v.InferOutput<typeof LeaseSchema>;

export function slotNameOf(prefix: string, slot: SlotNumber): string {
  return `${prefix}-${slot}`;
}

export function parseSlotArg(raw: string | undefined, prefix: string): SlotNumber {
  if (!raw) return 1;
  const stripped = raw.startsWith(`${prefix}-`) ? raw.slice(prefix.length + 1) : raw;
  const parsed = v.safeParse(SlotInput, stripped);
  if (!parsed.success) {
    throw new Error(`invalid slot ${JSON.stringify(raw)}: expected 1..32 or ${prefix}-<1..32>`);
  }
  return parsed.output;
}

export type SlotTarget = { kind: "all" } | { kind: "slot"; slot: SlotNumber };

export type CliCommand =
  | { kind: "up"; slot: SlotNumber }
  | { kind: "down"; target: SlotTarget }
  | { kind: "pause"; target: SlotTarget }
  | { kind: "status" }
  | { kind: "ssh"; slot: SlotNumber; args: string[] }
  | { kind: "lease"; argv: string[] }
  | { kind: "exec"; argv: string[] }
  | { kind: "route"; target: string }
  | { kind: "rebuild-template" }
  | { kind: "ci" }
  | { kind: "ci-template" };

export const USAGE =
  "usage: osbox up [slot] | down [slot|all] | pause [slot|all] | status | ssh [slot] [cmd...] | lease [--] <cmd...> | exec [--] <remote-cmd...> | route <name|wss://...> | rebuild-template | ci | ci-template";

function stripLeadingDashes(args: readonly string[]): string[] {
  return args[0] === "--" ? args.slice(1) : [...args];
}

export function parseCli(argv: readonly string[], prefix: string): CliCommand {
  const [cmd = "status", ...rest] = argv;
  switch (cmd) {
    case "up":
      return { kind: "up", slot: parseSlotArg(rest[0], prefix) };
    case "down":
      return {
        kind: "down",
        target: rest[0] === "all" ? { kind: "all" } : { kind: "slot", slot: parseSlotArg(rest[0], prefix) },
      };
    case "pause":
      return {
        kind: "pause",
        target: !rest[0] || rest[0] === "all" ? { kind: "all" } : { kind: "slot", slot: parseSlotArg(rest[0], prefix) },
      };
    case "status":
      return { kind: "status" };
    case "ssh": {
      const first = rest[0];
      if (first && (/^\d+$/.test(first) || first.startsWith(`${prefix}-`))) {
        return { kind: "ssh", slot: parseSlotArg(first, prefix), args: rest.slice(1) };
      }
      return { kind: "ssh", slot: 1, args: [...rest] };
    }
    case "lease": {
      const cmdArgv = stripLeadingDashes(rest);
      if (cmdArgv.length === 0) throw new Error("lease requires a command: osbox lease -- <cmd...>");
      return { kind: "lease", argv: cmdArgv };
    }
    case "exec": {
      const cmdArgv = stripLeadingDashes(rest);
      if (cmdArgv.length === 0) throw new Error("exec requires a remote command: osbox exec -- <remote-cmd...>");
      return { kind: "exec", argv: cmdArgv };
    }
    case "route": {
      const target = rest[0];
      if (!target) throw new Error("route requires a sandbox name or wss:// URL");
      return { kind: "route", target };
    }
    case "rebuild-template":
      return { kind: "rebuild-template" };
    case "ci":
      return { kind: "ci" };
    case "ci-template":
      return { kind: "ci-template" };
    default:
      throw new Error(`unknown command ${JSON.stringify(cmd)}\n${USAGE}`);
  }
}
