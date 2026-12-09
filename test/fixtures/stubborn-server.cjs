// Ignores the end of stdin and SIGTERM: only SIGKILL (or taskkill /F) stops it.
"use strict";
process.on("SIGTERM", () => {});
process.stdin.on("data", () => {});
setInterval(() => {}, 1000);
process.stdout.write(`READY ${process.pid} 0\n`);
