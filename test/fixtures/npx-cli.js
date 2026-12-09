// Stands in for npm's npx-cli.js: a wrapper between the client and the server
// that stays alive while the server runs (as npx does).
"use strict";
const { spawn } = require("node:child_process");
const [cmd, ...args] = process.argv.slice(2);
const child = spawn(cmd, args, { stdio: "inherit", windowsHide: true });
child.on("exit", (code) => process.exit(code ?? 1));
