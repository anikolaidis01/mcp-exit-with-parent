// @ts-check
"use strict";

const { execFile, spawnSync } = require("node:child_process");
const path = require("node:path");

/**
 * @typedef {{ pid: number, ppid: number, name: string, commandLine: string }} ProcessEntry
 */

/**
 * Processes that only launch something else and would stay alive after the real client is gone:
 * shells, package runners and their node entry points.
 */
const WRAPPER_NAMES = new Set([
  "cmd", "sh", "bash", "dash", "zsh", "fish", "ksh",
  "powershell", "pwsh",
  "npx", "npm", "pnpm", "pnpx", "yarn", "bunx", "uv", "uvx", "pipx",
]);
const WRAPPER_SCRIPTS = /[\\/](npx-cli|npm-cli|pnpm|pnpx|yarn)\.c?js\b|[\\/]\.bin[\\/](npx|pnpx)\b/i;

/** @param {ProcessEntry} p */
function isWrapper(p) {
  const name = path.basename(p.name || "").replace(/\.(exe|cmd|bat)$/i, "").replace(/^-/, "").toLowerCase();
  if (WRAPPER_NAMES.has(name)) return true;
  return (name === "node" || name === "bun") && WRAPPER_SCRIPTS.test(p.commandLine || "");
}

/**
 * True unless the OS says the process does not exist. Permission errors and anything
 * unexpected count as alive: when in doubt, the server stays up.
 * @param {number} pid
 */
function isAlive(pid) {
  // 0 and negative numbers address process groups, never a single process.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code !== "ESRCH";
  }
}

/**
 * Read the process table. Resolves to null on any failure.
 * The helper process is unref'd so it never keeps the caller alive.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<ProcessEntry[] | null>}
 */
function listProcesses(options = {}) {
  const timeout = options.timeoutMs ?? 20_000;
  return new Promise((_resolve) => {
    /** @type {import("node:child_process").ChildProcess} */
    let child;
    let settled = false;
    // execFile's own timeout kills the helper but reports only once its pipes close, which on
    // Windows can be never (a hung WMI query). This timer settles the lookup regardless.
    const guard = setTimeout(() => {
      resolve(null);
      try {
        child?.kill();
      } catch {}
    }, timeout + 1000);
    guard.unref();
    const resolve = (/** @type {ProcessEntry[] | null} */ value) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      _resolve(value);
    };
    const done = (/** @type {Error | null} */ err, /** @type {string} */ stdout) => {
      if (err) return resolve(null);
      try {
        resolve(process.platform === "win32" ? parseWindows(stdout) : parsePs(stdout));
      } catch {
        resolve(null);
      }
    };
    try {
      if (process.platform === "win32") {
        const script =
          "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine | " +
          "Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
        child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, done);
      } else {
        child = execFile("ps", ["-A", "-o", "pid=,ppid=,args="], { timeout, maxBuffer: 64 * 1024 * 1024 }, done);
      }
    } catch {
      return resolve(null);
    }
    child.on("error", () => resolve(null));
    child.unref();
    for (const s of [child.stdin, child.stdout, child.stderr]) /** @type {any} */ (s)?.unref?.();
  });
}

/** @param {string} stdout */
function parseWindows(stdout) {
  const data = JSON.parse(stdout);
  const rows = Array.isArray(data) ? data : [data];
  return rows.map((r) => ({ pid: Number(r.ProcessId), ppid: Number(r.ParentProcessId), name: String(r.Name ?? ""), commandLine: String(r.CommandLine ?? "") }));
}

/** @param {string} stdout */
function parsePs(stdout) {
  /** @type {ProcessEntry[]} */
  const out = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const commandLine = m[3] ?? "";
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), name: commandLine.split(/\s+/)[0] ?? "", commandLine });
  }
  return out;
}

/**
 * The ancestors to watch: the parent, and, while that is a wrapper (shell, npx, cmd…), its parent,
 * up to and including the first real program, normally the MCP client.
 * @param {ProcessEntry[]} table
 * @param {number} startPid  usually process.ppid
 * @param {number} [maxDepth]
 * @returns {ProcessEntry[]}
 */
function ancestorChain(table, startPid, maxDepth = 8) {
  const byPid = new Map(table.map((p) => [p.pid, p]));
  /** @type {ProcessEntry[]} */
  const chain = [];
  let pid = startPid;
  while (pid > 1 && chain.length < maxDepth) {
    const p = byPid.get(pid);
    if (!p || chain.some((c) => c.pid === pid)) break;
    chain.push(p);
    if (!isWrapper(p)) break;
    pid = p.ppid;
  }
  return chain;
}

/**
 * Kill a process and everything it started.
 * Windows: taskkill /T. Elsewhere: the process group if `group` (the child was spawned detached), else the process.
 * @param {number} pid
 * @param {{ group?: boolean, signal?: NodeJS.Signals }} [options]
 */
function killTree(pid, options = {}) {
  // kill(0) and kill(-1) would signal the caller's whole process group, or every process.
  if (!Number.isInteger(pid) || pid <= 1) return;
  // A process group can outlive its leader, so only skip dead single processes.
  if (!(options.group && process.platform !== "win32") && !isAlive(pid)) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  const signal = options.signal ?? "SIGKILL";
  try {
    process.kill(options.group ? -pid : pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

module.exports = { isWrapper, isAlive, listProcesses, parseWindows, parsePs, ancestorChain, killTree };
