// A stdio "server" that reads stdin like an MCP server but, like many real ones,
// keeps running after stdin ends because something else holds the event loop.
// --opts=<base64 JSON> turns on exitWithParent with those options; without it this is the control.
"use strict";
const arg = process.argv.find((a) => a.startsWith("--opts="));
if (arg) {
  const { exitWithParent } = require("../../lib/index.cjs");
  const opts = JSON.parse(Buffer.from(arg.slice(7), "base64").toString());
  exitWithParent({ ...opts, pollMs: 200, debug: (m) => process.stderr.write(`DEBUG ${m}\n`) });
}
process.stdin.on("data", () => {});
setInterval(() => {}, 1000); // the "browser" or "database pool" that keeps it alive
process.stdout.write(`READY ${process.pid}\n`);
