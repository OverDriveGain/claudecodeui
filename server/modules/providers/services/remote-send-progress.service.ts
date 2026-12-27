/**
 * Telling a client where its message to a live agent is, while it is on the way.
 *
 * A send passes several steps on the server before the agent has it (agent
 * check, file landing, model switch, typing into the terminal or posting to
 * the relay). The client used to hear nothing until the first of them
 * finished, so a slow step looked like a dead agent. These frames close that
 * gap. All are `kind: 'status'` WITHOUT a `text` field (older clients show
 * `text` as the loader caption and would keep it for the whole turn):
 *
 *   sendState 'received'   at once: the server has the message
 *   sendState 'held'       not delivered after `holdAfterMs`; `stage` + `message`
 *                          say what it waits on, `heldMs` for how long. Sent
 *                          again when the stage changes while still held.
 *   sendState 'delivered'  the agent's terminal or the relay took it
 *   sendState 'failed'     it was not delivered (an `error` frame says why);
 *                          `reason` is a short machine word: not_allowed |
 *                          roster_unavailable | terminal_failed | offline |
 *                          auth_expired | relay_timeout | relay_rejected.
 *                          terminal_failed and relay_timeout mean "unconfirmed":
 *                          the message may have reached the agent.
 */

/** A step of the send path that can take time. */
export type RemoteSendStage = 'checking' | 'files' | 'model' | 'typing' | 'relaying';

const HELD_MESSAGES: Record<RemoteSendStage, string> = {
  checking: 'Still sending: the server is checking the agent.',
  files: 'Still sending: copying your files to the agent’s machine.',
  model: 'Still sending: switching the agent’s model first.',
  typing: 'Still sending: typing your message into the agent’s terminal.',
  relaying: 'Still sending: waiting for the Claude relay to take your message.',
};

type SendProgressOptions = {
  sessionId: string;
  /** Writes one frame to the sending client; failures are ignored. */
  send(frame: Record<string, unknown>): void;
  holdAfterMs?: number;
};

/**
 * Creates the progress reporter for ONE send. Consumer: rc-channel
 * (`queryRemoteChannel`), which calls `received()` before its first await,
 * `stage()` as the send moves on, and `finish()` exactly once.
 */
export function createRemoteSendProgress({ sessionId, send, holdAfterMs = 2000 }: SendProgressOptions) {
  const startedAt = Date.now();
  let stage: RemoteSendStage = 'checking';
  let held = false;
  let finished = false;
  let timer: NodeJS.Timeout | null = null;

  const emit = (sendState: string, extra: Record<string, unknown> = {}) => {
    try {
      send({ kind: 'status', sendState, sessionId, provider: 'claude', ...extra });
    } catch {
      // The socket closed under us; the send itself goes on.
    }
  };
  const emitHeld = () => {
    held = true;
    emit('held', { stage, message: HELD_MESSAGES[stage], heldMs: Date.now() - startedAt });
  };

  return {
    received(): void {
      emit('received');
      timer = setTimeout(() => {
        timer = null;
        if (!finished) emitHeld();
      }, holdAfterMs);
    },
    stage(next: RemoteSendStage): void {
      if (finished || next === stage) return;
      stage = next;
      if (held) emitHeld();
    },
    /** `null` ends the report without a frame (the send was refused or was no prompt). */
    finish(outcome: 'delivered' | 'failed' | null, reason?: string): void {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (outcome) emit(outcome, { heldMs: Date.now() - startedAt, ...(outcome === 'failed' && reason ? { reason } : {}) });
    },
  };
}
