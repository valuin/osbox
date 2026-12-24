<p align="center"><img src="docs/header.png" alt="osbox: pooled SSH devboxes that sleep until you need one" width="100%"></p>

osbox gives you a small pool of SSH devboxes on any E2B-compatible sandbox provider ([OpenScale](https://openscale.so/sandboxes), [E2B](https://e2b.dev)). A box pauses after 30 idle minutes and wakes on the next SSH connection, so on OpenScale a paused box costs nothing.

It doesn't know who's calling it. A test runner, an agent or a shell script can claim a box from the pool, use it over plain `ssh`, and hand it back.

```sh
osbox exec -- bun test        # claim a free box, wake it, run the command there, release it
ssh osbox-1                   # or just ssh in; a paused box resumes on connect
```

## Install

Needs Node 22.18 or newer (osbox runs its TypeScript directly) and [Bun](https://bun.sh) for the install.

```sh
git clone https://github.com/valuin/osbox && cd osbox
bun install
ln -s "$PWD/bin/osbox" ~/.local/bin/osbox
```

Get an API key from your provider's dashboard and put it in `E2B_API_KEY` or in `~/.config/openscale/api-key`. For E2B itself, also set `E2B_DOMAIN=e2b.app`.

## Setup

1. Build the sandbox template on your provider once. It's Ubuntu 24.04 with Node 24, Bun, the `en_US.UTF-8` locale, Chromium for each Playwright build in `OSBOX_PLAYWRIGHT`, `sshd` and `websocat`, sized at 8 vCPU and 16 GB. Your SSH public key goes in at build time, from `OSBOX_SSH_PUBKEY` or `~/.ssh/osbox.pub`.

   ```sh
   ssh-keygen -t ed25519 -N '' -f ~/.ssh/osbox   # if you don't have one yet
   osbox rebuild-template
   ```

2. Add the pool to `~/.ssh/config`. SSH goes through `osbox route`, which tunnels it over the sandbox's WebSocket port.

   ```sshconfig
   Host osbox-*
     User user
     IdentityFile ~/.ssh/osbox
     IdentitiesOnly yes
     StrictHostKeyChecking accept-new
     UserKnownHostsFile ~/.cache/osbox/known_hosts
     ProxyCommand ~/.local/bin/osbox route %n
     ServerAliveInterval 15
   ```

3. Start the first box and check it answers:

   ```sh
   osbox up && ssh osbox-1 uname -a
   ```

## Commands

| Command | What it does |
|---|---|
| `osbox up [slot]` | Wakes the box in that slot, or creates it from the template. Defaults to slot 1. |
| `osbox exec -- <cmd...>` | Claims a free slot, wakes it, runs the command over SSH, then releases the slot. |
| `osbox lease -- <cmd...>` | Claims a free slot and runs the command **locally** with `OSBOX_*` set, for callers that do their own SSH. |
| `osbox ssh [slot] [cmd...]` | `ssh` into a slot. |
| `osbox pause [slot\|all]` | Pauses now instead of waiting for the idle timeout. |
| `osbox down [slot\|all]` | Kills the sandbox. `all` also kills every other sandbox with this `OSBOX_HOST_PREFIX`, including ones another machine started. |
| `osbox status` | Lists every osbox sandbox on the account, its state, and whether this machine's pool uses it. |
| `osbox rebuild-template` | Rebuilds the template. |
| `osbox ci` | Runs GitHub Actions jobs on one-use boxes until stopped. See [CI](#github-actions). |
| `osbox ci-template` | Builds the CI template from the pool's template. |

A slot is `1` to `32`, or its host name (`osbox-3`).

## Local test PostgreSQL

The template includes PostgreSQL 17 binaries. Run `osbox-test-pg` inside a sandbox to initialize or reuse its private cluster as the job user. It checks server identity and version on `127.0.0.1:55432`. Its fixed fixture credentials are for disposable test data only. The image contains no initialized cluster. Each verification run owns its own database names.

For a canary, use a separate host prefix and one slot. Exercise the frozen private install, a native template clone, isolated server tests, checkpoint generation and a browser test with replay disabled. Keep the previous template and routing until that path passes. Existing sandboxes retain the image they were created from.

## GitHub Actions

`osbox ci` gives each queued job labelled `openscale` a fresh box, registers that box with GitHub as a runner for that one job, and deletes it afterwards. The boxes are separate from the SSH pool.

```yaml
jobs:
  test:
    runs-on: [self-hosted, openscale]
```

1. Run `osbox ci-template` once, and again after `osbox rebuild-template`. It adds Docker, the Actions runner and `google-chrome` to the pool's template, so `services:` containers and browser tests work as they do on GitHub's own machines.
2. Run `OSBOX_CI_REPOS=owner/repo,owner/other osbox ci` on a machine that stays on. It uses the GitHub account `gh` is signed in to, which must be an admin of each repo.

| Setting | Default | |
|---|---|---|
| `OSBOX_CI_REPOS` | none | Repos to serve, comma separated |
| `OSBOX_CI_MAX` | `2` | Boxes at once; other jobs wait in GitHub's queue. Boxes share CPU, so more of them make every job slower |
| `OSBOX_CI_TEMPLATE` | `osbox-ci` | |

Jobs wait while `osbox ci` isn't running, and it picks them up when it starts again. A box is deleted after an hour even if its job is still going. Only serve private repos: a job runs whatever its branch says, with root and internet access. The box gets a config that is good for one job, never your GitHub token.

## Pooling from your own tool

`osbox lease` is the primitive. It locks the first free slot whose box has disk space and its CPU to itself (a slot without a box comes last, and one whose box does not answer within 8 s is a last resort), runs your command with these set, and unlocks the slot when the command exits, even on Ctrl-C:

| Variable | Example | Meaning |
|---|---|---|
| `OSBOX_HOST` | `osbox-2` | SSH host of the slot you got |
| `OSBOX_SLOT` | `2` | Slot number |
| `OSBOX_POOL` | `osbox` | Host prefix shared by the whole pool |
| `OSBOX_WAKE` | `osbox up 2` | Run this to make sure the box is awake |
| `OSBOX_DEDICATED` | `1` | `0` when every slot was taken and you're sharing one |

```sh
osbox lease -- sh -c '$OSBOX_WAKE && rsync -a ./ "$OSBOX_HOST:work/" && ssh "$OSBOX_HOST" "cd work && make test"'
```

When all `OSBOX_MAX_POOL` slots are held, a new lease doesn't wait. It shares the slot with the fewest runs, with `OSBOX_DEDICATED=0`, so your tool can decide whether to queue there.

### Full boxes

Before a lease uses a box, it checks that the box has at least `OSBOX_MIN_FREE_MB` of free disk. The check takes about 0.1 s on a running box and wakes a paused one. A box whose disk turned read-only after a disk error counts as full, with 0 MB free.

- A full box that nobody uses is killed and replaced with a fresh one. Everything on it is lost.
- A full box that another run shares, or that is running a command over SSH, is left alone. The lease moves on to the next slot.
- A box the provider is still pausing takes no commands, sometimes for minutes. The lease skips it, and replaces it only when no other slot is free.
- If every box is full and in use, the command doesn't run and `osbox lease` exits with 75.

### Crowded boxes

A provider can put several boxes on one machine and sell its cores more than once. On OpenScale, four busy 8 vCPU boxes on one machine each got a quarter of their CPU. The API doesn't say which boxes share a machine, so a lease measures it. It keeps every core busy for 0.4 s in the free box and in the boxes other leases hold, all at once, and reads how much CPU time the free box lost.

- A box that loses more than 25% is passed over for the next free one, up to `OSBOX_CPU_TRIES` boxes. If all of them are crowded, the lease takes the one that lost least.
- Running boxes are looked at first. A paused box is woken only when every running one is in use or loses more than half its CPU, because the first job in a woken box is slow: on OpenScale it took about 65 s longer.
- A lease that settles for a crowded running box also wakes a paused one in the background. The next lease then finds a box on another machine, so a run split over several boxes soon has one machine for each.
- The check takes about 0.5 s per box, plus the time to wake or create a box that isn't running. `OSBOX_CPU_TRIES=1` turns it off.
- It only sees the pool on this computer, so a lease on another computer can still land next to yours.

## Event log

osbox writes one JSON line per pool or sandbox change to `$OSBOX_CACHE_DIR/events/<UTC day>.jsonl` and keeps 30 days:

- `lease` and `release`: the slot, whether the caller got it to itself, the command and folder, and on release how long it held the slot and its exit code.
- `up` records `warm`, `resumed` or `created` once SSH answers. Its `ms` includes lock and readiness waits. `up-failed` records the last stage and elapsed time.
- `template` maps a unique `templateVersion` baked into each new image to the provider's `templateId` and `buildId`. OSBox reads the marker during the existing daemon check. Older images have no marker.
- `lease` also has `steal`, the percent of its CPU time the box lost in the check, and `crowded` records each box passed over for it.
- `full`: a box without enough disk space, its free megabytes, and whether it was `replaced` or `skipped`.
- `resume-failed` records why a cached box could not be resumed, before `up` creates another. `gone` means the provider no longer has the box, and `pausing` that it had not finished pausing it. `probe-failed` means the disk check got no answer.
- `down` and `pause` from those commands. A pause the provider does on its own after `OSBOX_IDLE_MS` isn't logged, because osbox never sees it.

Match `runId` and `attemptId` to a caller's `TRACEPARENT` (version 00). OSBox generates IDs when no valid context is supplied and passes them to lease children. `osbox.revision` is checkout HEAD when available, and `osbox.digest` fingerprints the TypeScript source. `release.template` is the configured alias. `cachedSandboxId` and `templateVersion` describe the slot cache at release, which can change during shared use. An absent version is unknown. A lease alone does not prove that its remote command started.

```sh
jq -c 'select(.kind == "up")' ~/.cache/osbox/events/*.jsonl   # when each box was resumed or replaced
```

## Configuration

| Variable | Default |
|---|---|
| `E2B_DOMAIN` | `sandbox.openscale.so` |
| `E2B_API_KEY` | read from `OSBOX_KEY_FILE` |
| `OSBOX_KEY_FILE` | `~/.config/openscale/api-key` |
| `OSBOX_TEMPLATE` | `osbox` |
| `OSBOX_HOST_PREFIX` | `osbox` |
| `OSBOX_MAX_POOL` | `4` (1 to 32) |
| `OSBOX_MIN_FREE_MB` | `5000`. A lease skips or replaces a box with less free disk |
| `OSBOX_CPU_TRIES` | `4` (1 to 32). Free boxes a lease measures to find one with its CPU to itself; `1` turns the check off |
| `OSBOX_IDLE_MS` | `1800000` (30 min before a box pauses). Shorter costs less box time, longer wakes fewer boxes |
| `OSBOX_CACHE_DIR` | `~/.cache/osbox` |
| `OSBOX_PLAYWRIGHT` | `playwright@1.65.0`. Comma-separated npm specs whose Chromium the template installs, e.g. `playwright@1.65.0,flashwright@1.64.1-flashwright.12` |
| `OSBOX_SSH_PUBKEY` | `~/.ssh/osbox.pub`, baked into the template by `rebuild-template` |
| `OSBOX_SSH_MUX_PATH` | unset. Set it to your SSH `ControlPath` so osbox closes stale shared connections when a box is recreated |

## Development

```sh
bun test
bun run typecheck   # tsrs, the Rust port of tsc
```

## License

MIT
