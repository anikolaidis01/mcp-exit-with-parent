// Plays the MCP client: starts the server (directly or through a fake npx) and stays alive
// until the test kills it. Relays the server's stdout and stderr lines on its own stdout.
"use strict";
const { spawn } = require("node:child_process");
const path = require("node:path");
const [mode, ...serverArgs] = process.argv.slice(2);
const server = path.join(__dirname, "server.cjs");
const stdio = /** @type {const} */ ([mode === "no-stdin" ? "ignore" : "pipe", "pipe", "pipe"]);
// On Windows, Node puts every child it starts into a job object that is killed when Node dies,
// so a Node client never leaves orphans there. A client in another language has no such job
// unless it creates one; `detached` starts the server outside it, as such a client would.
const detached = process.platform === "win32";
const child =
  mode === "cli"
    ? spawn(process.execPath, [path.join(__dirname, "..", "..", "bin", "mcp-exit-with-parent.cjs"), "--grace", "500", "--", process.execPath, path.join(__dirname, "echo-server.cjs")], { stdio, windowsHide: true, detached })
    : mode === "wrapped"
    ? spawn(process.execPath, [path.join(__dirname, "npx-cli.js"), process.execPath, server, ...serverArgs], { stdio, windowsHide: true, detached })
    : spawn(process.execPath, [server, ...serverArgs], { stdio, windowsHide: true, detached });
process.stdout.write(`LAUNCHER ${process.pid} SHELL ${mode === "direct" ? 0 : child.pid}\n`);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stdout);
setInterval(() => {}, 1000);
