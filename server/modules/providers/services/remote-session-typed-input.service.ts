import { hasPendingRemotePermission } from '@/remote-control/rc-client.js';
import {
  buildLocalCommandHookEnv,
  getLocalCommandHookPath,
  HOOK_EXIT_NO_SESSION,
  HOOK_EXIT_REJECTED,
  lastHookStderrLine,
  runLocalCommandHook,
  type LocalCommandHookResult,
} from '@/modules/providers/services/local-command-hook.service.js';
import { getRemoteAgentCwd, getRemoteAgentState } from '@/services/rc.service.js';

/**
 * Delivering a person's prompt to a live agent as typed terminal input.
 *
 * A prompt posted to the relay with an operator OAuth token reaches the
 * agent's CLI as a PEER message: it is wrapped as "Another Claude session sent
 * a message…", slash commands in it never run, and the agent won't take it as
 * the user's own approval. The CLI only treats input as the human when it is
 * typed into its terminal — so when this host has the local-command hook and
 * the agent's terminal, the prompt is typed there (`hook <agent> <cwd> --send`,
 * prompt on stdin). The agent's transcript then records it as a human turn and
 * the relay streams that record back like any terminal-typed message.
 *
 * Anything that rules typing out returns `fallback: true` so the caller relays
 * the prompt as before (other host, no hook, open dialog, oversized). Only a
 * failure after keystrokes may already have been sent returns
 * `fallback: false` — relaying then could deliver the prompt twice.
 */

/** Typing 64 KiB was verified end to end; larger prompts go via the relay. */
const MAX_TYPED_BYTES = 64 * 1024;
const SEND_HOOK_TIMEOUT_MS = 20_000;

export type TypedDeliveryOutcome =
  | { delivered: true }
  | { delivered: false; fallback: true; reason: string }
  | { delivered: false; fallback: false; error: string };

type TypedInputDependencies = {
  hookPath(): string | null;
  getAgentState(sessionId: string): Promise<{ title: string; connected: boolean; running: boolean } | null>;
  getAgentCwd(sessionId: string): Promise<string | null>;
  hasOpenDialog(sessionId: string): boolean;
  runHook(hookPath: string, args: string[], env: NodeJS.ProcessEnv, input: string): Promise<LocalCommandHookResult>;
};

const defaultDependencies: TypedInputDependencies = {
  hookPath: getLocalCommandHookPath,
  getAgentState: getRemoteAgentState,
  getAgentCwd: getRemoteAgentCwd,
  hasOpenDialog: hasPendingRemotePermission,
  runHook: (hookPath, args, env, input) =>
    runLocalCommandHook(hookPath, args, { env, input, timeoutMs: SEND_HOOK_TIMEOUT_MS }),
};

// Characters the CLI strips from pasted text — and when it strips any, it
// stops and asks the person at the terminal to review instead of submitting,
// so the prompt would sit unsent in the composer. Default-ignorables (zero
// widths, bidi controls, BOM, tags, ...) plus the few extra blanks the CLI
// also treats as invisible. ZWJ/ZWNJ and variation selectors are kept (the
// CLI keeps them too: emoji sequences, Persian script).
const INVISIBLE_CHARACTERS = /[\p{Default_Ignorable_Code_Point}\u{FFF9}-\u{FFFB}\u{16FE4}\u{2800}\u{1D159}\u{13441}\u{13442}\u{FFFC}]/gu;
// eslint-disable-next-line no-misleading-character-class -- single code points listed on purpose
const KEPT_IGNORABLES = /^[\u{200C}\u{200D}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]$/u;
// Control characters other than tab and line feed. ESC especially: it could
// end bracketed paste early and turn the rest of the prompt into keystrokes.
const CONTROL_CHARACTERS = /[\u{0}-\u{8}\u{B}-\u{1F}\u{7F}-\u{9F}]/gu;

/**
 * Makes a prompt safe to type: line endings to LF, control and invisible
 * characters removed, and a leading "/" or "!" defused with a space so the CLI
 * reads the prompt as text instead of running a slash command or a shell
 * command (a dialog-opening command would also trap later typed input).
 */
function prepareTypedPrompt(text: string): string {
  const cleaned = text
    .replace(/\r\n?|[\u{2028}\u{2029}]/gu, '\n')
    .replace(CONTROL_CHARACTERS, '')
    .replace(INVISIBLE_CHARACTERS, (ch) => (KEPT_IGNORABLES.test(ch) ? ch : ''));
  return /^[/!]/.test(cleaned) ? ` ${cleaned}` : cleaned;
}

const isRemoteAgentSessionId = (sessionId: string): boolean =>
  sessionId.startsWith('cse_') || sessionId.startsWith('session_');

/**
 * Creates the typed-input service. Consumer: rc-channel, which hands
 * `deliverPrompt` to the relay engine's send path for live claude agents.
 */
export const createRemoteSessionTypedInputService = (overrides: Partial<TypedInputDependencies> = {}) => {
  const deps: TypedInputDependencies = { ...defaultDependencies, ...overrides };

  return {
    /**
     * Types `text` into the agent's terminal. Never throws; see
     * TypedDeliveryOutcome for how the caller proceeds.
     */
    deliverPrompt: async (sessionId: string, text: string): Promise<TypedDeliveryOutcome> => {
      const id = sessionId.trim();
      // Every relay fallback is logged with its reason: the relayed prompt reaches
      // the agent peer-wrapped, and without this line that looks like success.
      const fallback = (reason: string, agentTitle?: string): TypedDeliveryOutcome => {
        console.log('[rc-typed] relaying prompt instead of typing it', { sessionId: id, agent: agentTitle, reason });
        return { delivered: false, fallback: true, reason };
      };
      if (!isRemoteAgentSessionId(id)) return fallback('not a relay agent session');
      const hookPath = deps.hookPath();
      if (!hookPath) return fallback('no local-command hook configured');
      const prompt = prepareTypedPrompt(text);
      if (!prompt.trim()) return fallback('nothing typeable in the prompt');
      if (Buffer.byteLength(prompt, 'utf8') > MAX_TYPED_BYTES) return fallback('prompt too large to type');
      if (deps.hasOpenDialog(id)) return fallback('agent is showing a permission prompt');
      const agent = await deps.getAgentState(id).catch(() => null);
      // Unknown/offline agents: the relay path owns the readable error.
      if (!agent || !agent.connected) return fallback('agent not connected');
      const cwd = (await deps.getAgentCwd(id).catch(() => null)) || '';

      const hook = await deps.runHook(hookPath, [agent.title, cwd, '--send'], buildLocalCommandHookEnv(id), prompt);
      if (hook.code === 0) {
        console.log('[rc-typed] prompt typed into agent terminal', { sessionId: id, agent: agent.title, bytes: prompt.length });
        return { delivered: true };
      }
      if (hook.spawnError) {
        console.warn('[rc-typed] local-command hook could not run', { sessionId: id, hookPath, error: hook.spawnError });
        return fallback(`hook could not run: ${hook.spawnError}`, agent.title);
      }
      // 3 = no terminal for this agent here (it runs on another host or isn't
      // under the launcher); 2 = the hook refused the input (e.g. an older hook
      // without --send). Nothing was typed in either case.
      if (hook.code === HOOK_EXIT_NO_SESSION || hook.code === HOOK_EXIT_REJECTED) {
        return fallback(`hook exit ${hook.code}: ${lastHookStderrLine(hook.stderr) || 'no reason given'}`, agent.title);
      }
      const reason = hook.timedOut
        ? `the terminal didn’t take the input within ${SEND_HOOK_TIMEOUT_MS / 1000}s`
        : lastHookStderrLine(hook.stderr) || `the hook exited with code ${hook.code}`;
      console.warn('[rc-typed] typing into agent terminal failed', { sessionId: id, agent: agent.title, code: hook.code, reason });
      return {
        delivered: false,
        fallback: false,
        error: `Couldn’t type your message into ${agent.title}’s terminal: ${reason}. Check the agent before resending — part of it may have arrived.`,
      };
    },
  };
};

/** Shared instance. Consumer: rc-channel (live claude agent sends). */
export const remoteSessionTypedInputService = createRemoteSessionTypedInputService();
