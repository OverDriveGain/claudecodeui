// turn-notify.js — turn-completion observer for the live OpenCode / Codex engines
// (oc-client.js, cx-client.js). Mobile push needs "the driven turn ended" even
// when the driving app is backgrounded and its socket already pruned, so the
// observer hangs off the SESSION entry's frame stream (emitFrame), never off a
// GUI writer. Same model as rc-client's noteFrameForNotify.

// Cap on the assistant reply text kept for the push preview.
const NOTIFY_PREVIEW_MAX = 200;

/**
 * Arm the entry for one driven turn. `onComplete(preview, sessionId)` fires once
 * on the turn's successful `complete`; a failed/aborted turn disarms silently.
 * `command` is the prompt text: its echo is never mistaken for the reply.
 */
export function armTurnNotify(entry, onComplete, command) {
  if (!entry || typeof onComplete !== 'function') return;
  entry.turnNotify = {
    pending: true,
    onComplete,
    command: typeof command === 'string' ? command.trim() : '',
    // frame id -> latest text: both engines re-emit a part/item with its final
    // text under the same id, so overwrite rather than append.
    texts: new Map(),
  };
}

/** Observe one emitted session frame. Fully guarded: never disturbs the stream. */
export function noteTurnNotifyFrame(entry, frame) {
  const tn = entry && entry.turnNotify;
  if (!tn || !tn.pending || !frame || typeof frame !== 'object') return;
  try {
    if (frame.kind === 'text' && frame.role !== 'user' && typeof frame.content === 'string') {
      const text = frame.content.trim();
      if (text && text !== tn.command) tn.texts.set(frame.id || `t${tn.texts.size}`, text);
      return;
    }
    if (frame.kind !== 'complete') return;
    tn.pending = false;
    entry.turnNotify = null;
    if (frame.aborted || frame.exitCode !== 0) return;
    const preview = [...tn.texts.values()].join(' ').slice(0, NOTIFY_PREVIEW_MAX).trim();
    tn.onComplete(preview, frame.sessionId || null);
  } catch { /* notification bookkeeping must never disturb the stream */ }
}
