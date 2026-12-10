import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { isAlive, killTree } = require("../lib/process.cjs");
const { watchClient } = require("../lib/watch.cjs");

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const opts = (o) => `--opts=${Buffer.from(JSON.stringify(o)).toString("base64")}`;

/** Every process a test starts, killed at the end whatever happens. */
const started = new Set();
after(() => {
  for (const pid of started) killTree(pid);
});

async function waitFor(check, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

/** Start the launcher ("client"), which starts the server; resolve once the needed lines arrived. */
async function launch(mode, serverArgs, { waitForLine, timeoutMs = 30_000 } = {}) {
  const child = spawn(process.execPath, [fixture("launcher.cjs"), mode, ...serverArgs], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  started.add(child.pid);
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  let server = 0;
  try {
    await waitFor(() => {
      const m = /READY (\d+)/.exec(out);
      if (m) {
        server = Number(m[1]);
        started.add(server);
      }
      return server && (!waitForLine || out.includes(waitForLine));
    }, timeoutMs, `server ready${waitForLine ? ` and "${waitForLine}"` : ""}`);
  } catch (e) {
    throw new Error(`${e.message}\n--- output so far ---\n${out}`);
  }
  const shell = Number(/SHELL (\d+)/.exec(out)?.[1] ?? 0);
  if (shell) started.add(shell);
  return { launcher: child, server, shell, output: () => out };
}

const killOnly = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

test("control: without the library the server outlives its client", async () => {
  const { launcher, server } = await launch("direct", []);
  killOnly(launcher.pid);
  await waitFor(() => !isAlive(launcher.pid), 5000, "launcher to die");
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(isAlive(server), true, "control server should still be running (otherwise the other tests prove nothing)");
  killTree(server);
});

test("exits when stdin closes", async () => {
  const child = spawn(process.execPath, [fixture("server.cjs"), opts({ parent: false })], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  started.add(child.pid);
  await new Promise((r) => child.stdout.once("data", r));
  const t = Date.now();
  child.stdin.end();
  const code = await new Promise((r) => child.once("exit", r));
  assert.equal(code, 0);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t}ms`);
});

test("exits when the direct parent is killed (stdin watching off)", async () => {
  const { launcher, server } = await launch("direct", [opts({ stdin: false })]);
  killOnly(launcher.pid);
  await waitFor(() => !isAlive(server), 10_000, "server to exit");
});

test("exits when the client behind an npx wrapper is killed (stdin watching off)", async () => {
  const { launcher, server, shell } = await launch("wrapped", [opts({ stdin: false })], { waitForLine: "watching chain", timeoutMs: 90_000 });
  assert.ok(shell > 0);
  killOnly(launcher.pid);
  await waitFor(() => !isAlive(server), 10_000, "server to exit");
});

test("does not follow the parent when stdin is not a pipe (started by hand, nohup, HTTP)", async () => {
  const { launcher, server, output } = await launch("no-stdin", [opts({})], { waitForLine: "not watching the parent" });
  killOnly(launcher.pid);
  await waitFor(() => !isAlive(launcher.pid), 5000, "launcher to die");
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(isAlive(server), true, `server exited although its stdin was not a pipe
${output()}`);
  killTree(server);
});

test("keeps running while the client is alive", async () => {
  for (const mode of ["direct", "wrapped"]) {
    const { launcher, server, output } = await launch(mode, [opts({})], { waitForLine: mode === "wrapped" ? "watching chain" : undefined });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(isAlive(server), true, `${mode}: server exited while its client was alive\n${output()}`);
    killTree(launcher.pid);
    killTree(server);
  }
});

test("calling it never keeps a process alive by itself", async () => {
  const child = spawn(process.execPath, [fixture("only-library.cjs")], { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  started.add(child.pid);
  const exited = await Promise.race([new Promise((r) => child.once("exit", () => r(true))), new Promise((r) => setTimeout(() => r(false), 8000))]);
  assert.equal(exited, true, "process with only exitWithParent() and an open stdin pipe did not exit");
});

test("a failed process lookup falls back to the direct parent and does not trigger", async () => {
  let triggered = false;
  const logs = [];
  let calls = 0;
  const w = watchClient({ stdin: false, stdout: false, parent: true, pollMs: 50, lookupDelayMs: 0, lookupRetryMs: 20, lookup: async () => (calls++, null), onTrigger: () => (triggered = true), debug: (m) => logs.push(m) });
  await waitFor(() => logs.some((l) => l.includes("watching the direct parent only")), 2000, "lookup failure log");
  assert.equal(calls, 3, "tries three times before giving up");
  await new Promise((r) => setTimeout(r, 300));
  w.stop();
  assert.equal(triggered, false);
});

test("a lookup that fails once is retried and the chain is still found", async () => {
  const logs = [];
  let calls = 0;
  const table = [{ pid: process.ppid, ppid: 0, name: "node", commandLine: "node" }];
  const w = watchClient({ stdin: false, stdout: false, parent: true, pollMs: 50, lookupDelayMs: 0, lookupRetryMs: 20, lookup: async () => (++calls === 1 ? null : table), onTrigger: () => {}, debug: (m) => logs.push(m) });
  await waitFor(() => logs.some((l) => l.includes("watching chain")), 2000, "chain after a retry");
  w.stop();
  assert.equal(calls, 2);
  assert.ok(logs.some((l) => l.includes("attempt 1 of 3")));
});

test("stopping during the retry wait cancels further lookups", async () => {
  let calls = 0;
  const w = watchClient({ stdin: false, stdout: false, parent: true, pollMs: 50, lookupDelayMs: 0, lookupRetryMs: 200, lookup: async () => (calls++, null), onTrigger: () => {} });
  await waitFor(() => calls === 1, 2000, "first lookup");
  w.stop();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(calls, 1);
});
