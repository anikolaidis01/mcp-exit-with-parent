import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { isAlive, killTree } = require("../lib/process.cjs");

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const bin = path("../bin/mcp-exit-with-parent.cjs");
const echo = path("./fixtures/echo-server.cjs");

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

function run(args, stdio = ["pipe", "pipe", "pipe"]) {
  const child = spawn(process.execPath, [bin, ...args], { stdio, windowsHide: true });
  started.add(child.pid);
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => (out += d));
  child.stderr?.on("data", (d) => (err += d));
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  return { child, exited, out: () => out, err: () => err };
}

async function ready(r) {
  let m;
  await waitFor(() => (m = /READY (\d+) (\d+)/.exec(r.out())), 15_000, "echo server ready");
  const [server, grandchild] = [Number(m[1]), Number(m[2])];
  started.add(server);
  if (grandchild > 0) started.add(grandchild);
  return { server, grandchild };
}

test("passes the protocol through both ways", async () => {
  const r = run(["--", process.execPath, echo]);
  await ready(r);
  r.child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await waitFor(() => r.out().includes('"method":"ping"'), 5000, "echo");
  r.child.stdin.end();
  await r.exited;
});

test("stdin close stops a server that ignores it, grandchildren included, inside the SDK's 2 s wait", async () => {
  const r = run(["--", process.execPath, echo]);
  const { server, grandchild } = await ready(r);
  const t = Date.now();
  r.child.stdin.end();
  assert.equal(await r.exited, 0, "a requested shutdown is a clean exit");
  await waitFor(() => !isAlive(server) && !isAlive(grandchild), 5000, "server and grandchild to exit");
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t}ms; the SDK sends SIGTERM to the wrapper after 2000ms`);
});

const posixOnly = { skip: process.platform === "win32" ? "signals are POSIX-only" : false };

test("a server that ignores stdin end and SIGTERM is killed inside 2 s", posixOnly, async () => {
  const r = run(["--", process.execPath, path("./fixtures/stubborn-server.cjs")]);
  const { server } = await ready(r);
  const t = Date.now();
  r.child.stdin.end();
  await r.exited;
  await waitFor(() => !isAlive(server), 3000, "server to die");
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t}ms`);
});

test("SIGTERM to the wrapper terminates the server at once", posixOnly, async () => {
  const r = run(["--grace", "10000", "--", process.execPath, path("./fixtures/stubborn-server.cjs")]);
  const { server } = await ready(r);
  const t = Date.now();
  r.child.kill("SIGTERM");
  await r.exited;
  await waitFor(() => !isAlive(server), 3000, "server to die");
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t}ms`);
});

test("stops the server when the client process dies", async () => {
  const launcher = spawn(process.execPath, [path("./fixtures/launcher.cjs"), "cli"], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  started.add(launcher.pid);
  let out = "";
  launcher.stdout.on("data", (d) => (out += d));
  let m;
  await waitFor(() => (m = /READY (\d+) (\d+)/.exec(out)), 15_000, "server ready");
  const [server, grandchild] = [Number(m[1]), Number(m[2])];
  const wrapper = Number(/SHELL (\d+)/.exec(out)[1]);
  started.add(server).add(grandchild).add(wrapper);
  process.kill(launcher.pid, "SIGKILL");
  await waitFor(() => !isAlive(server) && !isAlive(grandchild) && !isAlive(wrapper), 15_000, "wrapper, server and grandchild to exit");
});

test("exits with the server's exit code", async () => {
  const r = run(["--", process.execPath, "-e", "process.exit(3)"], ["ignore", "ignore", "ignore"]);
  assert.equal(await r.exited, 3);
});

test("reports a command that cannot start", async () => {
  const r = run(["--", "definitely-not-a-real-command-xyz"], ["ignore", "ignore", "pipe"]);
  assert.notEqual(await r.exited, 0);
});

test("usage errors exit 2", async () => {
  assert.equal(await run([], ["ignore", "ignore", "ignore"]).exited, 2);
  assert.equal(await run(["--grace", "soon", "--", "x"], ["ignore", "ignore", "ignore"]).exited, 2);
  assert.equal(await run(["--help"], ["ignore", "ignore", "ignore"]).exited, 0);
});
