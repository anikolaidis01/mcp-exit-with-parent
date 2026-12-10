# mcp-exit-with-parent

[![CI](https://github.com/anikolaidis01/mcp-exit-with-parent/actions/workflows/ci.yml/badge.svg)](https://github.com/anikolaidis01/mcp-exit-with-parent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Make MCP stdio servers exit when the client that started them goes away.

When an MCP client crashes, is force-quit, or starts the server through `npx` or a
shell, the server often keeps running: an idle `node`, `python` or Playwright process
holding memory until you find it in Task Manager. Cleanup tools find these orphans
after the fact. This stops them from appearing: one line in a Node server, or a
wrapper in front of a server written in any language.

```js
import { exitWithParent } from "mcp-exit-with-parent";

exitWithParent(); // at startup, when serving over stdio
```

```jsonc
// Any server, any language: put the wrapper in front of the command in your client config
{
  "command": "npx",
  "args": ["-y", "github:anikolaidis01/mcp-exit-with-parent", "--", "uvx", "my-python-server"]
}
```

## Why servers outlive their clients

The [MCP spec](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#shutdown)
says a client should shut a stdio server down by closing its stdin first, then waiting,
then sending `SIGTERM`, then `SIGKILL`. That only works while the client is alive to do it, and
only if the server notices. Common ways it goes wrong:

- **The client is killed** (crash, force-quit, `kill -9`). Nobody sends anything. On Linux and
  macOS nothing kills the children of a dead process.
- **stdin closes but the server keeps running.** The official TypeScript SDK's stdio transport has
  no handler for the end of input, so the process exits only if nothing else keeps it alive, and
  a browser, a database pool or a timer usually does.
- **A wrapper sits in between.** With `npx`, `uvx` or `cmd /c`, the client's signals and
  `taskkill` reach the wrapper, not always the server behind it.

On Windows, clients written in Node.js are partly protected: Node puts each child
process in a job object that Windows kills when Node exits. A client in another language is
protected only if it sets up such a job itself.

## What it watches

| Trigger | How | Exits after |
| --- | --- | --- |
| stdin closed | `end`/`close` on `process.stdin`, only if stdin is a pipe | immediately |
| stdout broken | `EPIPE` when writing a response | immediately |
| parent gone (stdin a pipe) | polls the parent process | up to `pollMs` (1 s) |
| client behind a wrapper gone | looks up the ancestors once at startup; if the parent is `npx`, `uvx`, `sh`, `cmd` and the like, it also watches the program above them | up to `pollMs` |

It never reads from stdin (the server does), never keeps the process alive by itself
(all timers and helper processes are `unref`'d), and when in doubt it stays up:

- if stdin is not a pipe (a terminal, a file, `/dev/null`), the server was not started over
  stdio by a client, so neither stdin nor the parent is watched; it may be meant to outlive the
  shell that started it (`nohup`, an HTTP server). Pass `parent: true` to watch the parent anyway;
- a parent PID of 0 or 1 at startup means there is no parent to watch;
- a failed or slow process lookup is tried up to 3 times, 2 s apart, then falls back to
  watching the direct parent;
- a permission error when checking a process counts as "alive".

## Library

Works from ESM and CommonJS, Node.js 20 or later, no build step. The library has no
dependencies; the wrapper uses `cross-spawn` to start `.cmd` commands on Windows.

```js
const { exitWithParent } = require("mcp-exit-with-parent");

exitWithParent({
  // Cleanup before exiting; it gets graceMs, then the process exits anyway.
  onExit: async (reason) => {
    await browser?.close();
  },
  graceMs: 1500, // default; the SDK client sends SIGTERM 2 s after closing stdin
  pollMs: 1000, // default
  stdin: true, // watch stdin end (default)
  stdout: true, // watch EPIPE on stdout (default)
  parent: undefined, // watch the parent chain; default: only when stdin is a pipe
  exitCode: 0, // default
  debug: false, // or a function; also on with MCP_EXIT_WITH_PARENT_DEBUG=1
});
```

`reason` is `{ type: "stdin-closed" }`, `{ type: "stdout-closed" }` or
`{ type: "parent-exited", pid }`. `watchClient()` is the same watcher without the exit,
if you want to decide yourself.

## Wrapper

```text
mcp-exit-with-parent [--grace <ms>] [--debug] -- <command> [args...]
```

The wrapper starts the server with its stdin proxied, and stdout and stderr passed straight
through. When its own stdin closes, its client dies, or it gets `SIGINT`, `SIGTERM` or `SIGHUP`,
it does what the spec asks of the client: closes the server's stdin, waits `--grace`
(default 1000 ms), sends `SIGTERM` to the server's process group (Windows: `taskkill /T /F`),
and 500 ms later kills whatever is left, including processes the server started. A signal skips
the wait. It exits with the server's exit code, or 0 if it had to kill the server during a
shutdown it was asked for.

The defaults fit inside the 2 s the official SDK waits after closing stdin before it sends
`SIGTERM`, so the wrapper is done before the client starts on it. A wrapper killed outright with
`SIGKILL` cannot clean up: on Linux and macOS its server then keeps running (on Windows the job
object still takes it down).

Not on npm yet. `npx -y github:anikolaidis01/mcp-exit-with-parent -- ...` works, but checks
GitHub every time the client starts the server (about 14 s the first time and 5–7 s after that,
measured on Windows). To skip that, install it once and use the
command directly:

```sh
npm install -g github:anikolaidis01/mcp-exit-with-parent
```

```jsonc
{ "command": "mcp-exit-with-parent", "args": ["--", "uvx", "my-python-server"] }
```

For the library: `npm install github:anikolaidis01/mcp-exit-with-parent`.

## What it cannot do

- **Servers a running client forgot.** If the client is alive and simply never closes a
  server (one set per conversation, kept until the app quits), nothing here fires: the
  parent is alive and stdin is open. That is a client bug; for cleaning those up, see
  [mcp-janitor](https://github.com/Rober1208/mcp-janitor).
- **The first second or few.** The ancestor lookup starts 1 s after startup and takes
  well under a second on Linux and macOS (`ps`) and 2–3 s on Windows (PowerShell, measured on a
  Windows 10 laptop). On a busy machine PowerShell can take much longer to start, so a failed
  lookup is retried twice. If the client dies behind a wrapper before the lookup succeeds, only
  the direct parent is watched; stdin closing usually still catches it.
- **stdin closing, if the server never reads stdin.** Node only reports the end of a stream
  that is being read. Every MCP stdio server reads stdin, so in practice this matters only for
  servers that stop reading early; the parent watch still covers them.
- **PID reuse and zombies.** On Windows a dead parent's PID can be reused by a new process,
  and on Linux and macOS a dead ancestor can linger as a zombie; both look alive. That can
  delay an exit, never cause a wrong one.

## How it is tested

Each trigger is tested end to end against a server that keeps running after stdin ends,
started by a stand-in client that is then killed. A control test runs the same server without
the library and checks that it survives, so the other tests prove something. Other tests check
that the server stays up while its client is alive, and that a script calling only
`exitWithParent()` still exits by itself.

CI runs the tests on Windows and Linux with Node.js 22 and 24 on every push, plus a smoke test
on Node.js 20. macOS (Node.js 22 and 24) runs weekly and on demand on Intel Macs in a
[separate workflow](.github/workflows/macos.yml), because GitHub's macOS runners are often
unavailable.

## License

MIT
