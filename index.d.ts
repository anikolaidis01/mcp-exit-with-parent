export type ExitReason =
  | { type: "stdin-closed" }
  | { type: "stdout-closed" }
  | { type: "parent-exited"; pid: number };

export interface ExitWithParentOptions {
  /** Exit when stdin (a pipe) ends. Only fires while something reads stdin, as MCP servers do. Default true. */
  stdin?: boolean;
  /** Exit when writing to stdout fails with EPIPE. Default true. */
  stdout?: boolean;
  /**
   * Exit when the parent process, or the client behind a shell/npx wrapper, is gone.
   * Default: on when stdin is a pipe (started by an MCP client over stdio), off otherwise.
   */
  parent?: boolean;
  /** How often to check the parent, in ms. Default 1000. */
  pollMs?: number;
  /** How long onExit may take before the process exits anyway, in ms. Default 1500, inside the 2 s the SDK client waits before SIGTERM. */
  graceMs?: number;
  /** Exit code to use. Default 0. */
  exitCode?: number;
  /** Cleanup to run before exiting (close browsers, flush logs). */
  onExit?: (reason: ExitReason) => void | Promise<void>;
  /** Log decisions to stderr (or to this function). Also on with MCP_EXIT_WITH_PARENT_DEBUG=1. */
  debug?: boolean | ((message: string) => void);
}

export interface Watcher {
  stop(): void;
  readonly triggered: boolean;
}

export interface ProcessEntry {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
}

/** Exit this process when the MCP client that started it is gone. Call once, at startup. */
export function exitWithParent(options?: ExitWithParentOptions): Watcher;

/** Lower-level: call onTrigger once when the client is gone, without exiting. */
export function watchClient(options: {
  onTrigger: (reason: ExitReason) => void;
  stdin?: boolean;
  stdout?: boolean;
  parent?: boolean;
  pollMs?: number;
  lookupDelayMs?: number;
  /** How many times to try the process lookup before watching only the direct parent. Default 3. */
  lookupAttempts?: number;
  /** Wait between lookup attempts, in ms. Default 2000. */
  lookupRetryMs?: number;
  lookup?: () => Promise<ProcessEntry[] | null>;
  debug?: (message: string) => void;
}): Watcher;

