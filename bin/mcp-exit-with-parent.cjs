#!/usr/bin/env node
// @ts-check
"use strict";

// Runs an MCP server (any language) and makes sure it goes away with its client:
// when stdin closes, when the client process dies, or on a signal, it follows the
// MCP spec's stdio shutdown (close the server's stdin, wait, SIGTERM, wait, kill) and
// kills the server's whole process tree.

const spawn = require("cross-spawn");
const { watchClient } = require("../lib/watch.cjs");
const { killTree } = require("../lib/process.cjs");

const USAGE = `Usage: mcp-exit-with-parent [options] -- <command> [args...]

Runs an MCP stdio server and stops it, with everything it started, once the
client that launched it is gone: stdin closed, client process exited, or a signal.

Options:
  --grace <ms>   time the server gets to exit after its stdin closes before it
                 is sent SIGTERM (default 1000); 500 ms after that it is killed
  --debug        log decisions to stderr
  -h, --help     show this help
  -v, --version  show the version

Example (Claude Desktop / Cursor / VS Code config):
  "command": "npx",
  "args": ["-y", "github:anikolaidis01/mcp-exit-with-parent", "--", "uvx", "my-python-server"]`;

function parseArgs(/** @type {string[]} */ argv) {
  let graceMs = 1000;
  let debug = Boolean(process.env.MCP_EXIT_WITH_PARENT_DEBUG);
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "-v" || a === "--version") return { version: true };
    if (a === "--debug") debug = true;
    else if (a === "--grace" || a?.startsWith("--grace=")) {
      const v = a.includes("=") ? a.slice(8) : argv[++i];
      graceMs = Number(v);
      if (!Number.isFinite(graceMs) || graceMs < 0) throw new Error(`--grace needs a number of milliseconds, got "${v}"`);
    } else if (a?.startsWith("-")) throw new Error(`unknown option ${a}`);
    else break; // first non-option starts the command, "--" is optional
  }
  return { graceMs, debug, command: argv.slice(i) };
}

function main() {
  /** @type {ReturnType<typeof parseArgs>} */
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`mcp-exit-with-parent: ${/** @type {Error} */ (err).message}\n\n${USAGE}\n`);
    process.exit(2);
  }
  if ("help" in args) return void process.stdout.write(`${USAGE}\n`);
  if ("version" in args) return void process.stdout.write(`${require("../package.json").version}\n`);
  const { graceMs, command } = args;
  if (!command?.length) {
    process.stderr.write(`mcp-exit-with-parent: no command given\n\n${USAGE}\n`);
    process.exit(2);
  }
  const debug = args.debug ? (/** @type {string} */ m) => process.stderr.write(`[mcp-exit-with-parent] ${m}\n`) : () => {};

  const posix = process.platform !== "win32";
  // POSIX: own process group, so the whole tree can be signalled. Windows: the server stays in
  // Node's kill-on-close job object, so it also dies if this wrapper is killed outright.
  const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "inherit", "inherit"], detached: posix, windowsHide: true });
  const pid = child.pid;

  child.on("error", (err) => {
    process.stderr.write(`mcp-exit-with-parent: could not start ${command[0]}: ${err.message}\n`);
    process.exit(127);
  });
  child.stdin?.on("error", () => {}); // EPIPE once the server is gone
  process.stdin.pipe(/** @type {NodeJS.WritableStream} */ (child.stdin));

  // Clients give up quickly: the official SDK closes stdin, waits 2 s, then sends SIGTERM to this
  // wrapper and SIGKILL 2 s later. The whole sequence below fits inside the first wait by default,
  // and a signal skips straight to terminating the server.
  const TERM_WAIT_MS = 500;
  /** @type {"running" | "closing" | "terminating"} */
  let phase = "running";
  let killedOnPurpose = false;

  function terminate(/** @type {string} */ why) {
    if (phase === "terminating" || pid === undefined) return;
    phase = "terminating";
    killedOnPurpose = true;
    debug(`${why}: terminating the server`);
    if (posix) {
      killTree(pid, { group: true, signal: "SIGTERM" });
      setTimeout(() => killTree(pid, { group: true }), TERM_WAIT_MS).unref();
    } else {
      killTree(pid); // taskkill /T /F: Windows has no SIGTERM for console programs
    }
  }

  function close(/** @type {string} */ why) {
    if (phase !== "running" || pid === undefined) return;
    phase = "closing";
    debug(`${why}: closing the server's stdin`);
    process.stdin.unpipe();
    child.stdin?.end();
    setTimeout(() => terminate(`still running after ${graceMs} ms`), graceMs).unref();
  }

  process.stdin.on("end", () => close("stdin closed"));
  const watcher = watchClient({ stdin: false, stdout: false, parent: true, onTrigger: (r) => close(`client gone (${r.type})`), debug });
  for (const sig of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"])) {
    process.on(sig, () => terminate(`received ${sig}`));
  }

  child.on("exit", (code, signal) => {
    // A server we had to kill during a requested shutdown is a clean stop, not a failure.
    const exitCode = killedOnPurpose ? 0 : (code ?? (signal ? 1 : 0));
    watcher.stop();
    debug(`server exited (${signal ?? code})`);
    // Anything the server left behind in its group goes too (Windows: the job object does this).
    if (posix && pid !== undefined) killTree(pid, { group: true });
    process.exit(exitCode);
  });
}

main();
