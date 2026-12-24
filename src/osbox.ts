import { rebuildTemplate } from "./build-template.ts";
import { buildCiTemplate, cmdCi } from "./ci.ts";
import { cmdExec, cmdLease } from "./pool.ts";
import { cmdDown, cmdPause, cmdSsh, cmdStatus, cmdUp } from "./sandbox.ts";
import { parseCli, parseConfig } from "./schema.ts";
import { runWsProxy } from "./ws-proxy.ts";

async function main(): Promise<number> {
  let config;
  let command;
  try {
    config = parseConfig();
    command = parseCli(process.argv.slice(2), config.OSBOX_HOST_PREFIX);
  } catch (err) {
    process.stderr.write(`osbox: ${(err as Error).message}\n`);
    return 2;
  }

  try {
    switch (command.kind) {
      case "up":
        await cmdUp(config, command.slot);
        return 0;
      case "down":
        await cmdDown(config, command.target);
        return 0;
      case "pause":
        await cmdPause(config, command.target);
        return 0;
      case "status":
        await cmdStatus(config);
        return 0;
      case "ssh":
        return cmdSsh(config, command.slot, command.args);
      case "lease":
        return await cmdLease(config, command.argv);
      case "exec":
        return await cmdExec(config, command.argv);
      case "route":
        runWsProxy(command.target, config.OSBOX_CACHE_DIR);
        return 0;
      case "rebuild-template":
        await rebuildTemplate(config);
        return 0;
      case "ci":
        return await cmdCi(config);
      case "ci-template":
        await buildCiTemplate(config);
        return 0;
    }
  } catch (err) {
    process.stderr.write(`osbox: ${(err as Error).message}\n`);
    return 1;
  }
}

const code = await main();
if (code !== 0) process.exit(code);
