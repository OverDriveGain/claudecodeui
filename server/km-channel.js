// km-channel.js — dispatcher adapter for live Kimi Code agent sessions.
//
// Sibling of cx-channel.js: same call shape, same frontend contract, different
// engine. This adapter drives a tenant's `kimi web` server via
// server/remote-control/km-client.js. Session ids are `kms_<agent>_<uuid>`
// — the server root muxes between the adapters on that prefix, so the
// frontend stays byte-identical.

import {
  driveKmSession,
  attachKmSession,
  abortKmSession,
  resolveKmPermission,
  isActiveKmSession,
  parseKmId,
  isKmSessionId,
} from './remote-control/km-client.js';
import { isAgentCaptureAllowed } from './services/rc.service.js';
import { landAttachments, fileReferralText } from './services/incoming-files.js';
import { createNormalizedMessage } from './shared/utils.js';
import { resolveTurnEffort, watchAgentActivity } from './modules/agent-activity/index.js';
import { makeTurnCompleteNotifier, resolveAgentTitle } from './rc-channel.js';

export { isKmSessionId };

export function isKmSession(sessionId) {
  return isKmSessionId(sessionId) || isActiveKmSession(sessionId);
}

/** A composer pick counts only when the user chose something concrete —
 *  'default'/empty means "leave the agent's own setting alone". */
const pickOption = (value) =>
  typeof value === 'string' && value.trim() && value.trim() !== 'default' ? value.trim() : null;

/** Run one live-agent chat turn against the agent's kimi web server. */
export async function queryKmChannel(command, options, writer) {
  const opts = options || {};
  const sessionId = opts.remoteControl;
  if (!sessionId || !(await isAgentCaptureAllowed(sessionId))) {
    console.warn('[km-channel] refused out-of-scope drive', { sessionId: sessionId || null });
    if (sessionId && writer) {
      // Machine-readable outcome first, so a client can mark the bubble "not delivered".
      writer.send(createNormalizedMessage({ kind: 'status', sendState: 'failed', reason: 'not_allowed', sessionId, provider: 'kimi' }));
      writer.send(createNormalizedMessage({
        kind: 'error',
        content: 'Message not delivered: this server is not allowed to drive this agent.',
        sessionId,
        provider: 'kimi',
      }));
      writer.send(createNormalizedMessage({ kind: 'complete', exitCode: 1, sessionId, provider: 'kimi' }));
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
      provider: 'kimi',
    }));
  }
  // Mobile push when this driven turn completes — fired from the engine's
  // session frame stream, not this writer (pruned when the app backgrounds).
  // Title = the agent's roster name; a non-leaf session falls back to the
  // agent name in its id.
  const agentTitle = (await resolveAgentTitle(sessionId)) || parseKmId(sessionId)?.agent || null;
  const driverUserId = writer && writer.userId != null ? writer.userId : null;
  watchAgentActivity(sessionId, writer, 'kimi');
  return driveKmSession({
    ws: writer,
    sessionId,
    onTurnComplete: makeTurnCompleteNotifier(sessionId, agentTitle, driverUserId, { provider: 'kimi', label: 'kimi' }),
    command: outCommand,
    // Composer picks → the session's settings (model, thinking effort).
    model: pickOption(opts.model),
    effort: resolveTurnEffort(sessionId, pickOption(opts.effort)),
  });
}

/** Read-only live mirror of an agent session (GUI opened the conversation). */
export async function subscribeKmChannel(sessionId, writer) {
  if (!sessionId || !(await isAgentCaptureAllowed(sessionId))) return;
  try {
    await attachKmSession(sessionId, writer);
    watchAgentActivity(sessionId, writer, 'kimi');
  } catch {
    // server unreachable — history still renders from the MyMu-side cache;
    // the live mirror resumes on the next open or send.
  }
}

export { abortKmSession, resolveKmPermission };
