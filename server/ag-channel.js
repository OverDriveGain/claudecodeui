// ag-channel.js — dispatcher adapter for live Google Antigravity agent sessions.
//
// Sibling of vb-channel.js: same call shape, same frontend contract, different
// engine. This adapter drives a tenant's `agy acp` (through its broker) via
// server/remote-control/ag-client.js. Session ids are `ags_<agent>_<session>`
// — the server root muxes between the adapters on that prefix, so the
// frontend stays byte-identical.

import {
  driveAgSession,
  attachAgSession,
  abortAgSession,
  resolveAgPermission,
  isActiveAgSession,
  parseAgId,
  isAgSessionId,
} from './remote-control/ag-client.js';
import { isAgentCaptureAllowed } from './services/rc.service.js';
import { landAttachments, fileReferralText } from './services/incoming-files.js';
import { createNormalizedMessage } from './shared/utils.js';
import { resolveTurnEffort, watchAgentActivity } from './modules/agent-activity/index.js';
import { makeTurnCompleteNotifier, resolveAgentTitle } from './rc-channel.js';

export { isAgSessionId };

export function isAgSession(sessionId) {
  return isAgSessionId(sessionId) || isActiveAgSession(sessionId);
}

/** A composer pick counts only when the user chose something concrete —
 *  'default'/empty means "leave the agent's own setting alone". */
const pickOption = (value) =>
  typeof value === 'string' && value.trim() && value.trim() !== 'default' ? value.trim() : null;

/** Run one live-agent chat turn against the agent's `agy acp` process. */
export async function queryAgChannel(command, options, writer) {
  const opts = options || {};
  const sessionId = opts.remoteControl;
  if (!sessionId || !(await isAgentCaptureAllowed(sessionId))) {
    console.warn('[ag-channel] refused out-of-scope drive', { sessionId: sessionId || null });
    if (sessionId && writer) {
      // Machine-readable outcome first, so a client can mark the bubble "not delivered".
      writer.send(createNormalizedMessage({ kind: 'status', sendState: 'failed', reason: 'not_allowed', sessionId, provider: 'antigravity' }));
      writer.send(createNormalizedMessage({
        kind: 'error',
        content: 'Message not delivered: this server is not allowed to drive this agent.',
        sessionId,
        provider: 'antigravity',
      }));
      writer.send(createNormalizedMessage({ kind: 'complete', exitCode: 1, sessionId, provider: 'antigravity' }));
    }
    return;
  }
  // Attachments land as REAL FILES on the agent's host (registration file gives
  // owner + host) and the message refers the agent to the saved paths — same
  // model as claude/opencode agents. If landing fails, say so LOUDLY.
  let outCommand = command;
  const verified = Array.isArray(opts.attachments) ? opts.attachments : [];
  const legacyInline = (Array.isArray(opts.images) ? opts.images : []).filter(
    (att) => att && typeof att.data === 'string' && !att.path,
  );
  const landed = await landAttachments(sessionId, [...verified, ...legacyInline]);
  if (landed && landed.length > 0) {
    outCommand = [command || '', fileReferralText(landed)].filter(Boolean).join('\n\n');
  } else if ((verified.length > 0 || legacyInline.length > 0) && writer) {
    const n = verified.length + legacyInline.length;
    writer.send(createNormalizedMessage({
      kind: 'error',
      content: `Couldn't attach ${n === 1 ? 'the file' : `${n} files`} to this agent — the write to its host failed. Your message was sent without ${n === 1 ? 'it' : 'them'}.`,
      sessionId,
      provider: 'antigravity',
    }));
  }
  // Mobile push when this driven turn completes — fired from the engine's
  // session frame stream, not this writer (pruned when the app backgrounds).
  // Title = the agent's roster name; a non-leaf session falls back to the
  // agent name in its id.
  const agentTitle = (await resolveAgentTitle(sessionId)) || parseAgId(sessionId)?.agent || null;
  const driverUserId = writer && writer.userId != null ? writer.userId : null;
  watchAgentActivity(sessionId, writer, 'antigravity');
  return driveAgSession({
    ws: writer,
    sessionId,
    onTurnComplete: makeTurnCompleteNotifier(sessionId, agentTitle, driverUserId, { provider: 'antigravity', label: 'antigravity' }),
    command: outCommand,
    // Composer picks → the session's settings (model, thinking effort).
    model: pickOption(opts.model),
    effort: resolveTurnEffort(sessionId, pickOption(opts.effort)),
  });
}

/** Read-only live mirror of an agent session (GUI opened the conversation). */
export async function subscribeAgChannel(sessionId, writer) {
  if (!sessionId || !(await isAgentCaptureAllowed(sessionId))) return;
  try {
    await attachAgSession(sessionId, writer);
    watchAgentActivity(sessionId, writer, 'antigravity');
  } catch {
    // server unreachable — history still renders from the MyMu-side cache;
    // the live mirror resumes on the next open or send.
  }
}

export { abortAgSession, resolveAgPermission };
