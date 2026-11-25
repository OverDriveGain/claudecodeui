import { execFile } from 'node:child_process';

/**
 * The operator-configured local-command hook (`RC_LOCAL_COMMAND_HOOK`).
 *
 * Some things can only be done to a live agent from its own terminal: the
 * relay stamps messages we post as peer-origin, so the agent's CLI neither
 * runs their slash commands nor treats their text as the human speaking. The
 * hook types into the agent's terminal instead. It is host- and
 * launcher-specific (dtach, tmux, ...), so the server only knows the contract:
 *
 *   hook <agent-name> <agent-cwd> <command>   type an allowlisted slash command
 *   hook <agent-name> <agent-cwd> --send      type the prompt read from stdin
 *
 * env RC_SESSION_ID = the relay session id. Exit codes: 0 delivered,
 * 2 input rejected, 3 no live terminal for this agent on this host,
 * 4 delivery failed. Any other code (or a timeout) is a failure.
 */

export type LocalCommandHookResult = {
  /** Exit code, or null when the hook never ran or was killed. */
  code: number | null;
  timedOut: boolean;
  stderr: string;
  /** Set when the hook could not be started at all (ENOENT, EACCES, ...). */
  spawnError?: string;
};

/** Hook exit code: the input was refused (bad name, not allowlisted, too large). */
export const HOOK_EXIT_REJECTED = 2;
/** Hook exit code: the agent has no live terminal on this host (other host / not dtach). */
export const HOOK_EXIT_NO_SESSION = 3;

/**
 * Path of the configured hook, or null when this server has none.
 * Consumers: remote-session-clear and remote-session-typed-input services.
 */
export function getLocalCommandHookPath(): string | null {
  return process.env.RC_LOCAL_COMMAND_HOOK?.trim() || null;
}

// agent name -> tail of its hook queue. Two hooks typing into one terminal at
// once would interleave keystrokes (two users sending at the same moment, or a
// send racing a /clear), so runs are serialized per agent.
const hookQueues = new Map<string, Promise<unknown>>();

/**
 * Runs the hook and resolves with how it ended (never rejects). `args[0]` is
 * the agent name; runs for the same agent are serialized. `input`, when given,
 * is written to the hook's stdin (the prompt for `--send`).
 * Consumers: remote-session-clear and remote-session-typed-input services.
 */
export function runLocalCommandHook(
  hookPath: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; input?: string },
): Promise<LocalCommandHookResult> {
  const key = args[0] ?? '';
  const run = (hookQueues.get(key) ?? Promise.resolve()).then(() => spawnHook(hookPath, args, options));
  hookQueues.set(key, run);
  void run.finally(() => {
    if (hookQueues.get(key) === run) hookQueues.delete(key);
  });
  return run;
}

function spawnHook(
  hookPath: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; input?: string },
): Promise<LocalCommandHookResult> {
  return new Promise((resolve) => {
    const child = execFile(
      hookPath,
      args,
      { env: options.env, timeout: options.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
      (error, _stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        if (!err) {
          resolve({ code: 0, timedOut: false, stderr: String(stderr || '') });
          return;
        }
        if (typeof err.code === 'string') {
          // Spawn failure (ENOENT, EACCES, ...): the hook never ran.
          resolve({ code: null, timedOut: false, stderr: '', spawnError: `${err.code}: ${err.message}` });
          return;
        }
        resolve({
          code: typeof err.code === 'number' ? err.code : null,
          timedOut: Boolean(err.killed),
          stderr: String(stderr || ''),
        });
      },
    );
    // A hook that exits without reading stdin closes the pipe under us; the
    // exit code above is what counts, so swallow the EPIPE.
    child.stdin?.on('error', () => {});
    child.stdin?.end(options.input ?? '');
  });
}

/**
 * Last non-empty stderr line, trimmed to something a chat row can show.
 * Consumers: remote-session-clear and remote-session-typed-input services.
 */
export function lastHookStderrLine(stderr: string): string {
  return stderr.split('\n').map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? '';
}
