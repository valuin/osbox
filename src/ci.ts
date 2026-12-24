// GitHub Actions on sandboxes: each queued job labelled `openscale` gets a fresh box that runs it and is deleted.
// GitHub's side stays here: a box only ever holds the one-job runner config, never the account's token.
import { execFileSync } from "node:child_process";

import { Sandbox, Template, defaultBuildLogger } from "e2b";
import * as v from "valibot";

import { type Config, resolveApiKey } from "./schema.ts";

/** From the release notes of github.com/actions/runner. GitHub refuses runners that fall too far behind; then bump this and run `osbox ci-template`. */
const RUNNER = { version: "2.339.1", sha256: "54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f" };
const RUNNER_LABELS = ["self-hosted", "linux", "x64", "openscale"];
const ROLE_TAG = "osbox-ci";
const POLL_MS = 15_000;
/** The provider deletes a box this old, whatever it is doing; it also ends boxes nobody watches any more. */
const MAX_JOB_MS = 60 * 60_000;
/** A box whose job was cancelled before it started waits this long for another one. */
const IDLE_MS = 5 * 60_000;

const Runs = v.object({ workflow_runs: v.array(v.object({ id: v.number() })) });
const Jobs = v.object({ jobs: v.array(v.object({ status: v.string(), labels: v.array(v.string()) })) });
const JitConfig = v.object({ runner: v.object({ id: v.number() }), encoded_jit_config: v.string() });
const BoxTags = v.object({ repo: v.string(), runner: v.string() });
const Phase = v.picklist(["waiting", "running", "done"]);

export type CiBox = { id: string; repo: string; runner: string; phase: v.InferOutput<typeof Phase>; ageMs: number };

/** True when a runner with our labels may take a job that asks for `labels`. */
export function isOurs(labels: readonly string[]): boolean {
  const asked = labels.map((label) => label.toLowerCase());
  return asked.includes("openscale") && asked.every((label) => RUNNER_LABELS.includes(label));
}

/** Which boxes to delete, and one repo per box to start. A waiting box already covers one queued job of its repo. */
export function plan(queued: ReadonlyMap<string, number>, boxes: readonly CiBox[], max: number): { stop: CiBox[]; start: string[] } {
  const stop = boxes.filter((box) => box.phase === "done" || (box.phase === "waiting" && box.ageMs > IDLE_MS && !queued.get(box.repo)));
  const live = boxes.filter((box) => !stop.includes(box));
  const wanted = [...queued].flatMap(([repo, jobs]) => {
    const waiting = live.filter((box) => box.repo === repo && box.phase === "waiting").length;
    return Array.from({ length: Math.max(0, jobs - waiting) }, () => repo);
  });
  return { stop, start: wanted.slice(0, Math.max(0, max - live.length)) };
}

const etags = new Map<string, { etag: string; body: unknown }>();

/** Unchanged answers come back as 304, which GitHub doesn't count against the hourly limit. */
async function github(token: string, method: "GET" | "POST" | "DELETE", path: string, body?: object): Promise<unknown> {
  const known = method === "GET" ? etags.get(path) : undefined;
  const response = await fetch(`https://api.github.com/repos/${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      ...(known && { "if-none-match": known.etag }),
    },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  if (known && response.status === 304) return known.body;
  if (!response.ok) throw new Error(`GitHub ${method} ${path}: ${response.status} ${(await response.text()).slice(0, 200)}`);
  if (response.status === 204) return undefined;
  const parsed: unknown = await response.json();
  const etag = response.headers.get("etag");
  if (method === "GET" && etag) {
    // Paths carry run ids, so a loop that runs for weeks would otherwise keep every run it ever saw.
    if (etags.size >= 500) etags.clear();
    etags.set(path, { etag, body: parsed });
  }
  return parsed;
}

async function countQueued(token: string, repo: string): Promise<number> {
  // A run with one job running and another still queued is `in_progress`.
  const lists = await Promise.all(
    ["queued", "in_progress"].map(async (status) => v.parse(Runs, await github(token, "GET", `${repo}/actions/runs?status=${status}&per_page=50`))),
  );
  const ids = new Set(lists.flatMap((list) => list.workflow_runs.map((run) => run.id)));
  const jobs = await Promise.all(
    [...ids].map(async (id) => v.parse(Jobs, await github(token, "GET", `${repo}/actions/runs/${id}/jobs?per_page=100`)).jobs),
  );
  return jobs.flat().filter((job) => job.status === "queued" && isOurs(job.labels)).length;
}

async function listBoxes(): Promise<CiBox[]> {
  const pages = Sandbox.list({ query: { metadata: { role: ROLE_TAG } } });
  const found = [];
  while (pages.hasNext) found.push(...(await pages.nextItems()));
  return await Promise.all(
    found.map(async (info) => {
      const { repo, runner } = v.parse(BoxTags, info.metadata);
      const box = { id: info.sandboxId, repo, runner, ageMs: Date.now() - info.startedAt.getTime() };
      try {
        const sbx = await Sandbox.connect(info.sandboxId);
        const { stdout } = await sbx.commands.run(
          "if pgrep -x Runner.Worker >/dev/null; then echo running; elif pgrep -f '[r]unner/run.sh' >/dev/null; then echo waiting; else echo done; fi",
          { timeoutMs: 15_000 },
        );
        return { ...box, phase: v.parse(Phase, stdout.trim()) };
      } catch (error) {
        // A box that doesn't answer may be mid-job; MAX_JOB_MS ends it if it never answers again.
        log(`${info.sandboxId} didn't answer: ${String(error)}`);
        return { ...box, phase: "running" as const };
      }
    }),
  );
}

async function startBox(config: Config, token: string, repo: string): Promise<void> {
  const name = `openscale-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const jit = v.parse(
    JitConfig,
    await github(token, "POST", `${repo}/actions/runners/generate-jitconfig`, { name, runner_group_id: 1, labels: RUNNER_LABELS }),
  );
  let sbx: Sandbox | undefined;
  try {
    sbx = await Sandbox.create(config.OSBOX_CI_TEMPLATE, {
      timeoutMs: MAX_JOB_MS,
      lifecycle: { onTimeout: "kill" },
      metadata: { role: ROLE_TAG, repo, runner: String(jit.runner.id) },
    });
    // dockerd needs both switches: the sandbox kernel has neither nftables NAT nor the iptables `raw` table.
    await sbx.commands.run("sudo sh -c 'DOCKER_INSECURE_NO_IPTABLES_RAW=1 nohup dockerd >/tmp/dockerd.log 2>&1 &'; for i in $(seq 40); do docker info >/dev/null 2>&1 && exit 0; sleep 0.25; done; tail -3 /tmp/dockerd.log >&2; exit 1", { timeoutMs: 30_000 });
    await sbx.commands.run('nohup ~/runner/run.sh --jitconfig "$JIT" >/tmp/runner.log 2>&1 </dev/null &', {
      envs: { JIT: jit.encoded_jit_config },
      timeoutMs: 15_000,
    });
    log(`${repo}: started ${sbx.sandboxId} as ${name}`);
  } catch (error) {
    await sbx?.kill().catch(() => {});
    await github(token, "DELETE", `${repo}/actions/runners/${jit.runner.id}`).catch(() => {});
    throw error;
  }
}

async function tick(config: Config): Promise<void> {
  const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  const [boxes, counts] = await Promise.all([
    listBoxes(),
    Promise.all(config.OSBOX_CI_REPOS.map(async (repo) => [repo, await countQueued(token, repo)] as const)),
  ]);
  const { stop, start } = plan(new Map(counts), boxes, config.OSBOX_CI_MAX);
  const results = await Promise.allSettled([
    ...stop.map(async (box) => {
      // GitHub refuses this if it has just given the box a job, which keeps the box. After a job it removes the runner itself.
      if (box.phase === "waiting") await github(token, "DELETE", `${box.repo}/actions/runners/${box.runner}`);
      await Sandbox.kill(box.id);
      log(`${box.repo}: deleted ${box.id} (${box.phase}, ${Math.round(box.ageMs / 1000)}s)`);
    }),
    ...start.map((repo) => startBox(config, token, repo)),
  ]);
  for (const result of results) if (result.status === "rejected") log(String(result.reason));
}

function log(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function useProvider(config: Config): void {
  process.env.E2B_DOMAIN = config.E2B_DOMAIN;
  process.env.E2B_API_KEY = resolveApiKey(config);
}

/** Serves the queues of OSBOX_CI_REPOS until stopped. Boxes and jobs outlive it: the next start picks them up again. */
export async function cmdCi(config: Config): Promise<never> {
  if (config.OSBOX_CI_REPOS.length === 0) throw new Error("set OSBOX_CI_REPOS to the owner/repo names to serve, comma separated");
  useProvider(config);
  log(`serving ${config.OSBOX_CI_REPOS.join(", ")}, up to ${config.OSBOX_CI_MAX} boxes`);
  for (;;) {
    await tick(config).catch((error: unknown) => log(String(error)));
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Builds OSBOX_CI_TEMPLATE: the pool's template plus Docker and the Actions runner. The pool's own template is untouched. */
export async function buildCiTemplate(config: Config): Promise<void> {
  useProvider(config);
  const template = Template()
    .fromTemplate(config.OSBOX_TEMPLATE)
    .setUser("root")
    .runCmd("curl -fsSL https://get.docker.com | sh && update-alternatives --set iptables /usr/sbin/iptables-legacy && usermod -aG docker user")
    // Where GitHub's own image has Chrome; Bun.WebView and Playwright's `channel: chrome` look there.
    .runCmd('ln -sf "$(ls -d /ms-playwright/chromium-*/chrome-linux64/chrome | sort -V | tail -1)" /usr/bin/google-chrome && google-chrome --version')
    .runCmd(
      `mkdir -p /home/user/runner && cd /home/user/runner && curl -fsSL https://github.com/actions/runner/releases/download/v${RUNNER.version}/actions-runner-linux-x64-${RUNNER.version}.tar.gz -o r.tgz && echo "${RUNNER.sha256}  r.tgz" | sha256sum -c && tar xzf r.tgz && rm r.tgz && ./bin/installdependencies.sh && chown -R user:user /home/user/runner`,
    )
    .setUser("user");
  await Template.build(template, config.OSBOX_CI_TEMPLATE, { cpuCount: 8, memoryMB: 16_384, onBuildLogs: defaultBuildLogger() });
}
