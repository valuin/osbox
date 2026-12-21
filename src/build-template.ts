// Rebuilds the E2B / OpenScale `osbox` template (8 vCPU / 16 GB, node 24, bun 1.4.5, stable Rust
// with clippy and rustfmt, the en_US.UTF-8 locale, Chromium for each OSBOX_PLAYWRIGHT build, sshd + websocat).
import { randomUUID } from "node:crypto";
import { logEvent } from "./events.ts";
import { readFileSync } from "node:fs";
import { Template, defaultBuildLogger } from "e2b";

import { type Config, resolveApiKey, resolveSshPubKey } from "./schema.ts";

export async function rebuildTemplate(config: Config): Promise<void> {
  process.env.E2B_DOMAIN = config.E2B_DOMAIN;
  process.env.E2B_API_KEY = resolveApiKey(config);

  const pubKey = resolveSshPubKey(config);

  const templateVersion = randomUUID();
  const t = Template()
    .fromUbuntuImage("24.04")
    .setUser("root")
    .runCmd(
      "for i in 1 2 3 4 5; do apt-get -o Acquire::Retries=3 update && break; sleep 20; done && DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates git util-linux openssh-server unzip xz-utils sudo locales && locale-gen en_US.UTF-8",
    )
    .runCmd(
      "curl -fsSL https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1 && node -v",
    )
    .runCmd("curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s bun-v1.4.5 && bun --version")
    .runCmd(
      "export RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo && curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --component clippy,rustfmt --target x86_64-pc-windows-msvc && chmod -R a+rwX /usr/local/rustup /usr/local/cargo && ln -sf /usr/local/cargo/bin/* /usr/local/bin/ && cargo --version",
    )
    .runCmd(
      config.OSBOX_PLAYWRIGHT.map(
        (spec) => `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright npx -y ${spec} install --with-deps chromium chromium-headless-shell`,
      ).join(" && ") + " && chmod -R a+rX /ms-playwright",
    )
    .runCmd("echo PLAYWRIGHT_BROWSERS_PATH=/ms-playwright >> /etc/environment")
    .runCmd(
      `id user || useradd -m -s /bin/bash user; mkdir -p /home/user/.ssh && printf '%s\\n' '${pubKey.replace(/'/g, "'\\''")}' > /home/user/.ssh/authorized_keys && chown -R user:user /home/user/.ssh && chmod 700 /home/user/.ssh && chmod 600 /home/user/.ssh/authorized_keys && echo "user ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/user`,
    )
    .runCmd(
      "curl -fsSL -o /usr/local/bin/websocat https://github.com/vi/websocat/releases/download/v1.14.0/websocat.x86_64-unknown-linux-musl && chmod +x /usr/local/bin/websocat && websocat --version",
    )
    .runCmd(readFileSync(new URL("../scripts/install-test-pg", import.meta.url), "utf8"))
    .runCmd(
      `cat > /usr/local/bin/osbox-test-pg <<'PG_SCRIPT'
${readFileSync(new URL("../scripts/osbox-test-pg", import.meta.url), "utf8")}
PG_SCRIPT
chmod +x /usr/local/bin/osbox-test-pg`,
    )
    .runCmd(`echo ${templateVersion} > /etc/osbox-template-version`)
    .setEnvs({ PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright", RUSTUP_HOME: "/usr/local/rustup", CARGO_HOME: "/usr/local/cargo" })
    .setUser("user");

  const t0 = Date.now();
  const info = await Template.build(t, config.OSBOX_TEMPLATE, {
    cpuCount: 8,
    memoryMB: 16384,
    onBuildLogs: defaultBuildLogger({ minLevel: "info" }),
  });
  logEvent(config.OSBOX_CACHE_DIR, {
    kind: "template", template: config.OSBOX_TEMPLATE, templateVersion,
    templateId: info.templateId, buildId: info.buildId, ms: Date.now() - t0,
  });
  process.stderr.write(`built ${config.OSBOX_TEMPLATE} in ${Math.round((Date.now() - t0) / 1000)}s: ${JSON.stringify(info)}\n`);
}
