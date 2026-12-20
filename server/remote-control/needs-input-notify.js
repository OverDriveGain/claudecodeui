// needs-input-notify.js — "an agent is waiting on you" push for every live-agent
// engine (rc-client relay, oc/cx/km/vb clients).
//
// A live agent that opens an approval or a question blocks until someone answers,
// so the people who use that agent from MyMu are told even when no app is open.
// Who: every MyMu user who opened (subscribed to) or drove the session on this
// server — remembered on the session entry, because the app's socket is pruned
// the moment it backgrounds, which is exactly when the push matters. The
// orchestrator's presence check then skips whoever is watching right now.
//
// The engines only observe frames (noteNeedsInputFrame from their emit path);
// the actual push is registered by rc-channel.js (setNeedsInputNotifier), which
// owns the notifications module and the agent-title lookup.

const NOTIFIED_MAX = 200;

let notifier = null;

/** rc-channel registers the function that turns one open request into pushes. */
export function setNeedsInputNotifier(fn) {
  notifier = typeof fn === 'function' ? fn : null;
}

/** Remember the MyMu user behind a writer that attached to (or drove) the session. */
export function rememberWatcher(entry, writer) {
  if (!entry || !writer || writer.userId == null) return;
  if (!entry.watchUsers) entry.watchUsers = new Set();
  entry.watchUsers.add(writer.userId);
}

/**
 * Observe one emitted frame; an open permission_request (approval or
 * AskUserQuestion) notifies the session's users once per request id. Fully
 * guarded: never disturbs the stream.
 */
export function noteNeedsInputFrame(entry, frame) {
  try {
    if (!notifier || !entry || !frame || frame.kind !== 'permission_request' || !frame.requestId) return;
    if (!entry.notifiedRequests) entry.notifiedRequests = new Set();
    if (entry.notifiedRequests.has(frame.requestId)) return;
    entry.notifiedRequests.add(frame.requestId);
    if (entry.notifiedRequests.size > NOTIFIED_MAX) {
      entry.notifiedRequests.delete(entry.notifiedRequests.values().next().value);
    }
    // Live writers count too, and are remembered for later requests: by then
    // their sockets may be pruned (backgrounded app).
    for (const w of entry.writers || []) rememberWatcher(entry, w);
    const userIds = new Set(entry.watchUsers || []);
    if (userIds.size === 0) return;
    Promise.resolve(notifier({
      userIds: [...userIds],
      sessionId: frame.sessionId || null,
      provider: frame.provider || 'claude',
      toolName: frame.toolName || null,
      toolInput: frame.input ?? null,
      requestId: frame.requestId,
    })).catch((err) => console.warn('[push] needs-input notify failed:', err?.message || err));
  } catch { /* notification bookkeeping must never disturb the stream */ }
}
