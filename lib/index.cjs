// @ts-check
"use strict";

const { watchClient } = require("./watch.cjs");

/**
 * @typedef {import("./watch.cjs").ExitReason} ExitReason
 * @typedef {{
 *   stdin?: boolean,
 *   stdout?: boolean,
 *   parent?: boolean,
 *   pollMs?: number,
 *   graceMs?: number,
 *   exitCode?: number,
 *   onExit?: (reason: ExitReason) => void | Promise<void>,
 *   debug?: boolean | ((msg: string) => void),
 * }} ExitWithParentOptions
 */

/** @type {{ stop: () => void, readonly triggered: boolean } | null} */
let active = null;

/**
 * Exit this process when the MCP client that started it is gone:
 * stdin closed (the spec's first shutdown step), stdout broken, or the parent process
 * (through shells and npx) no longer running. Call it once, at startup.
 *
 * It never reads stdin and never keeps the process alive by itself.
 * @param {ExitWithParentOptions} [options]
 */
function exitWithParent(options = {}) {
  if (active) return active;
  const debugOpt = options.debug ?? Boolean(process.env.MCP_EXIT_WITH_PARENT_DEBUG);
  const debug =
    typeof debugOpt === "function" ? debugOpt : debugOpt ? (/** @type {string} */ m) => process.stderr.write(`[mcp-exit-with-parent] ${m}\n`) : undefined;
  const graceMs = options.graceMs ?? 3000;

  const watcher = watchClient({
    stdin: options.stdin,
    stdout: options.stdout,
    parent: options.parent,
    pollMs: options.pollMs,
    debug,
    onTrigger(reason) {
      const exit = () => process.exit(options.exitCode ?? 0);
      if (!options.onExit) return exit();
      // Give cleanup a bounded amount of time, then exit no matter what.
      const timer = setTimeout(exit, graceMs);
      timer.unref();
      Promise.resolve()
        .then(() => options.onExit?.(reason))
        .catch((err) => debug?.(`onExit failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(exit);
    },
  });
  active = {
    stop() {
      watcher.stop();
      active = null;
    },
    get triggered() {
      return watcher.triggered;
    },
  };
  return active;
}

module.exports = { exitWithParent, watchClient };
