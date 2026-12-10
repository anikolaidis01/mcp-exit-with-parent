// @ts-check
"use strict";

const fs = require("node:fs");
const tty = require("node:tty");
const { ancestorChain, isAlive, listProcesses } = require("./process.cjs");

/**
 * @typedef {{ type: "stdin-closed" } | { type: "stdout-closed" } | { type: "parent-exited", pid: number }} ExitReason
 * @typedef {import("./process.cjs").ProcessEntry} ProcessEntry
 */

/**
 * Is fd 0 a pipe or socket (the way MCP clients start stdio servers)?
 * Terminals, files and /dev/null are not: their end says nothing about the client.
 */
function stdinIsPipe() {
  if (tty.isatty(0)) return false;
  let st;
  try {
    st = fs.fstatSync(0);
  } catch {
    return false;
  }
  if (st.isFIFO() || st.isSocket()) return true;
  // Windows reports anonymous pipes as none of the known types.
  return process.platform === "win32" && !st.isFile() && !st.isCharacterDevice() && !st.isDirectory() && !st.isBlockDevice();
}

/**
 * Watch the parent chain (and optionally stdin/stdout) and call `onTrigger` once when the client is gone.
 * Never reads from stdin, never keeps the process alive.
 * @param {{
 *   onTrigger: (reason: ExitReason) => void,
 *   stdin?: boolean,
 *   stdout?: boolean,
 *   parent?: boolean,
 *   pollMs?: number,
 *   lookupDelayMs?: number,
 *   lookupAttempts?: number,
 *   lookupRetryMs?: number,
 *   lookup?: () => Promise<ProcessEntry[] | null>,
 *   debug?: (msg: string) => void,
 * }} options
 */
function watchClient(options) {
  const debug = options.debug ?? (() => {});
  const pollMs = options.pollMs ?? 1000;
  let fired = false;
  /** @type {Array<() => void>} */
  const cleanups = [];

  const fire = (/** @type {ExitReason} */ reason) => {
    if (fired) return;
    fired = true;
    stop();
    debug(`trigger: ${JSON.stringify(reason)}`);
    options.onTrigger(reason);
  };

  function stop() {
    for (const c of cleanups.splice(0)) c();
  }

  // 1. stdin closed: the spec's first shutdown step. Listen only; reading is the server's job.
  if (options.stdin !== false && stdinIsPipe()) {
    const onEnd = () => fire({ type: "stdin-closed" });
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
    cleanups.push(() => {
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
    });
    debug("watching stdin");
  }

  // 2. stdout broken: nobody is reading our responses any more.
  if (options.stdout !== false) {
    const onError = (/** @type {NodeJS.ErrnoException} */ err) => {
      if (err && (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED")) fire({ type: "stdout-closed" });
      else if (process.stdout.listenerCount("error") === 1) throw err; // keep Node's default for other errors
    };
    process.stdout.on("error", onError);
    cleanups.push(() => process.stdout.off("error", onError));
  }

  // 3. Parent chain: the direct parent at once, the full chain (through wrappers) after a lookup.
  // Only a server started over stdio by a client should follow its parent: one started by hand,
  // or serving HTTP under nohup, may be meant to outlive the shell that started it.
  const startPpid = process.ppid;
  const watchParent = options.parent ?? stdinIsPipe();
  if (!watchParent) debug("stdin is not a pipe; not watching the parent (pass parent: true to force)");
  if (watchParent && startPpid > 1 && !isAlive(startPpid)) debug(`parent ${startPpid} already gone at startup; not watching it`);
  if (watchParent && startPpid > 1 && isAlive(startPpid)) {
    /** @type {number[]} */
    let watched = [startPpid];
    debug(`watching parent ${startPpid}`);

    const check = () => {
      if (process.platform !== "win32" && process.ppid !== startPpid) return fire({ type: "parent-exited", pid: startPpid });
      for (const pid of watched) if (!isAlive(pid)) return fire({ type: "parent-exited", pid });
    };
    const interval = setInterval(check, pollMs);
    interval.unref();
    cleanups.push(() => clearInterval(interval));

    // The lookup can fail or time out on a busy machine (PowerShell on Windows can take many
    // seconds to start), so try a few times before settling for the direct parent.
    const lookup = options.lookup ?? listProcesses;
    const attempts = Math.max(1, options.lookupAttempts ?? 3);
    const retryMs = options.lookupRetryMs ?? 2000;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    let stopped = false;
    /** @param {number} n */
    const tryLookup = async (n) => {
      const table = await lookup().catch(() => null);
      if (fired || stopped) return debug("stopped before lookup finished");
      if (!table) {
        if (n < attempts) {
          debug(`process lookup failed (attempt ${n} of ${attempts}); retrying`);
          timer = setTimeout(() => tryLookup(n + 1), retryMs);
          timer.unref();
          return;
        }
        return debug("process lookup failed; watching the direct parent only");
      }
      const chain = ancestorChain(table, startPpid);
      if (chain.length && chain.every((p) => isAlive(p.pid))) {
        watched = chain.map((p) => p.pid);
        debug(`watching chain ${chain.map((p) => `${p.pid}:${p.name}`).join(" <- ")}`);
      } else {
        debug(`lookup found ${table.length} processes but no usable chain from ${startPpid} (${chain.map((p) => `${p.pid}:${p.name}:${isAlive(p.pid) ? "alive" : "gone"}`).join(" <- ") || "parent not in table"}); watching the direct parent only`);
      }
    };
    timer = setTimeout(() => tryLookup(1), options.lookupDelayMs ?? 1000);
    timer.unref();
    cleanups.push(() => {
      stopped = true;
      clearTimeout(timer);
    });
  }

  return {
    stop,
    get triggered() {
      return fired;
    },
  };
}

module.exports = { watchClient, stdinIsPipe };
