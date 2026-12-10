import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { isWrapper, isAlive, parsePs, parseWindows, ancestorChain, listProcesses } = require("../lib/process.cjs");

const p = (pid, ppid, name, commandLine = name) => ({ pid, ppid, name, commandLine });

test("recognises shells and package runners as wrappers", () => {
  for (const name of ["cmd.exe", "CMD.EXE", "sh", "/bin/bash", "-zsh", "npx", "npx.cmd", "uvx", "pwsh.exe", "powershell.exe"]) {
    assert.ok(isWrapper(p(1, 0, name)), name);
  }
  assert.ok(isWrapper(p(1, 0, "node.exe", '"C:\\Program Files\\nodejs\\node.exe" "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js" -y @scope/server')));
  assert.ok(isWrapper(p(1, 0, "/usr/bin/node", "/usr/bin/node /usr/lib/node_modules/npm/bin/npx-cli.js -y x")));
});

test("does not treat real programs as wrappers", () => {
  for (const [name, cmd] of [
    ["node.exe", "node C:\\Users\\me\\.claude\\cli.js"],
    ["Code.exe", "Code.exe --type=utility"],
    ["Cursor", "/Applications/Cursor.app/Contents/MacOS/Cursor"],
    ["python3", "python3 server.py"],
    ["node", "node build/index.js"],
  ]) {
    assert.ok(!isWrapper(p(1, 0, name, cmd)), cmd);
  }
});

test("ancestorChain walks through wrappers up to the first real program", () => {
  const table = [
    p(100, 1, "launchd"),
    p(200, 100, "Claude"),
    p(300, 200, "cmd.exe"),
    p(400, 300, "node.exe", "node C:/npm/bin/npx-cli.js -y @x/server"),
    p(500, 400, "node.exe", "node C:/npx/cache/@x/server/index.js"),
  ];
  assert.deepEqual(ancestorChain(table, 400).map((e) => e.pid), [400, 300, 200]);
  assert.deepEqual(ancestorChain(table, 200).map((e) => e.pid), [200], "direct real parent only");
});

test("ancestorChain stops at missing entries, init and cycles", () => {
  assert.deepEqual(ancestorChain([p(5, 9, "sh")], 5).map((e) => e.pid), [5]);
  assert.deepEqual(ancestorChain([p(5, 1, "sh")], 5).map((e) => e.pid), [5]);
  assert.deepEqual(ancestorChain([p(5, 6, "sh"), p(6, 5, "bash")], 5).map((e) => e.pid), [5, 6]);
  assert.deepEqual(ancestorChain([], 5), []);
});

test("parses ps and PowerShell output", () => {
  assert.deepEqual(parsePs("  12   1 /sbin/launchd\n 345  12 /bin/zsh -l\nbad line\n"), [
    { pid: 12, ppid: 1, name: "/sbin/launchd", commandLine: "/sbin/launchd" },
    { pid: 345, ppid: 12, name: "/bin/zsh", commandLine: "/bin/zsh -l" },
  ]);
  assert.deepEqual(parseWindows('{"ProcessId":4,"ParentProcessId":0,"Name":"System","CommandLine":null}'), [{ pid: 4, ppid: 0, name: "System", commandLine: "" }]);
});

test("never treats 0, 1 or negative numbers as a process to check or kill", () => {
  const { killTree } = require("../lib/process.cjs");
  for (const pid of [0, -1, -process.pid, 1, NaN, 1.5]) {
    if (pid !== 1) assert.equal(isAlive(pid), false, String(pid));
    killTree(pid); // must be a no-op: kill(0) would signal this test's own process group
    killTree(pid, { group: true });
  }
  assert.equal(isAlive(process.pid), true);
});

test("isAlive", () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(2 ** 22 + 12345), false);
});

test("listProcesses finds this process and its parent", async () => {
  const table = await listProcesses();
  assert.ok(table, "lookup failed");
  const me = table.find((e) => e.pid === process.pid);
  assert.ok(me, "own pid missing");
  assert.equal(me.ppid, process.ppid);
});

test("a process lookup with a tiny timeout settles promptly", async () => {
  // The helper and the guard timer are unref'd (they never keep a server alive), so hold the
  // event loop open here as a server's own stdin would.
  const keepAlive = setInterval(() => {}, 1000);
  const started = Date.now();
  await listProcesses({ timeoutMs: 1 }).finally(() => clearInterval(keepAlive));
  assert.ok(Date.now() - started < 5000, "settles promptly");
});
