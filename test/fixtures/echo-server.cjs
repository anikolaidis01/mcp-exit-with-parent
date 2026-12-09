// Echoes stdin lines to stdout, ignores stdin ending, and keeps a grandchild running:
// the worst case for cleanup.
"use strict";
const { spawn } = require("node:child_process");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
process.stdin.on("data", (d) => process.stdout.write(d));
process.stdin.on("end", () => {});
setInterval(() => {}, 1000);
process.stdout.write(`READY ${process.pid} ${grandchild.pid}\n`);
