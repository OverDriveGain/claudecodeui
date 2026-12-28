// rc-channel.js — dispatcher adapter for remote-control agent sessions.
//
// Adapts the chat dispatcher's (command, options, writer) call shape onto the
// remote-control engine (server/remote-control/rc-client.js). Additive — it sits
// beside the local SDK path and is only reached when a command targets a remote
// agent (options.remoteControl = the connected agent's session id).

import {
  driveRemoteSession,
  attachSession,
  abortRemoteSession,
  resolveRemotePermission,
  isActiveRemoteSession,
  emitOutstandingPermission,
  seedRemoteActivity,
} from './remote-control/rc-client.js';
import { watchAgentActivity } from './modules/agent-activity/index.js';
import { checkAgentCapture, isAgentCaptureAllowed, listRemoteAgents } from './services/rc.service.js';
import { landAttachments, fileReferralText } from './services/incoming-files.js';
import { sessionsService } from './modules/providers/services/sessions.service.js';
import { createRemoteSendProgress, remoteSessionTypedInputService } from './modules/providers/index.js';
import { createNormalizedMessage } from './shared/utils.js';
import { notifyTurnCompleted, notifyNeedsInput } from './modules/notifications/index.js';
import { setNeedsInputNotifier } from './remote-control/needs-input-notify.js';

/**
 * Build the entry-level turn-completion callback (mobile push). The rc engine
 * observes the SESSION frame stream and invokes this once when the driven turn
 * ends, passing the accumulated assistant reply preview. Anchoring the observer
 * to the session (not this per-request websocket writer) is deliberate: the
 * writer is pruned the instant the app's socket closes on background — the exact
 * moment we want the push — so the old writer-monkeypatch approach either never
 * fired (socket gone) or was presence-suppressed (socket still open). Fully
 * guarded: a notify failure can never disturb the conversation stream.
 *
 * Shared with the live OpenCode / Codex adapters (oc-channel, cx-channel):
 * `provider` is the push's provider, `label` names the engine in the log line.
 * Their engines pass the turn's actual session id as the second argument (a
 * fresh Codex thread replaces its placeholder id mid-turn).
 */
export function makeTurnCompleteNotifier(sessionId, agentTitle, driverUserId, { provider = 'claude', label = 'relay' } = {}) {
  if (driverUserId == null) return undefined;
  return (preview, actualSessionId) => {
    const sid = actualSessionId || sessionId;
    try {
      console.log(`[push] ${label} turn complete — notifying driver`, {
        userId: driverUserId,
        sessionId: sid,
        agentTitle: agentTitle || null,
        previewLen: preview ? preview.length : 0,
      });
      notifyTurnCompleted({
        userId: driverUserId,
        provider,
        sessionId: sid,
        projectId: `remote:${sid}`,
        // The agent's own name (resolved from the rc roster) is the push
        // title — so the notification reads "Zohreh" rather than "Claude".
        sessionName: agentTitle || null,
        replyPreview: preview || null,
      });
    } catch (err) {
      console.warn('[push] notifyTurnCompleted threw:', err && err.message ? err.message : err);
    }
  };
}

/**
 * Resolve the agent's display name (its cleaned session title) from the rc
 * roster so the mobile push can show WHO replied instead of the provider label.
 * The roster is cache-warmed by the isAgentCaptureAllowed check on this same
 * request, so this is effectively free. Best-effort: null on any miss/error,
 * which lets the push fall back to the provider label.
 */
export async function resolveAgentTitle(sessionId) {
  try {
    const agents = await listRemoteAgents();
    const hit = agents.find((a) => a.id === sessionId);
    return (hit && hit.title) || null;
  } catch {
    return null;
  }
}

/** The agent name inside a live engine id (`ocs_/cxs_/kms_/vbs_/ags_<agent>_<id>`), else null. */
const liveAgentNameOf = (sessionId) => {
  const m = /^(?:ocs|cxs|kms|vbs|ags)_(.+)_[^_]+$/.exec(sessionId || '');
  return m ? m[1] : null;
};

// "An agent is waiting on you" push for every live engine (relay, OpenCode,
// Codex, Kimi, Vibe): the engines observe their open approvals/questions
// (remote-control/needs-input-notify.js) and this delivers one needs_input push
// per user who opened or drove the session. Title = the agent's name.
setNeedsInputNotifier(async ({ userIds, sessionId, provider, toolName, toolInput, requestId }) => {
  const agentTitle = liveAgentNameOf(sessionId) || (await resolveAgentTitle(sessionId));
  for (const userId of userIds) {
    try {
      notifyNeedsInput({
        userId,
        provider,
        sessionId,
        projectId: sessionId ? `remote:${sessionId}` : null,
        sessionName: agentTitle || null,
        toolName,
        toolInput,
        requestId,
      });
    } catch (err) {
      console.warn('[push] notifyNeedsInput threw:', err && err.message ? err.message : err);
    }
  }
});

// The engine is provider-agnostic; this adapter supplies the claude normalizer so a
// streamed bridge frame renders through the exact same path the local SDK uses.
const normalizeClaude = (rawFrame, sessionId) => {
  const messages = sessionsService.normalizeMessage('claude', rawFrame, sessionId);
  // MYMU: mirror the local runtime's token_budget status frames for relay
  // sessions, so the stock TokenUsageSummary + usage modal light up for
  // agents exactly like local conversations.
  const tokenBudget = extractRelayTokenBudget(rawFrame);
  if (tokenBudget) {
    messages.push(createNormalizedMessage({
      kind: 'status',
      text: 'token_budget',
      tokenBudget,
      sessionId,
      provider: 'claude',
    }));
  }
  return messages;
};

/** Token budget from a raw relay frame's usage payload (same shape the local
 *  claude runtime's extractTokenBudget produces). */
function extractRelayTokenBudget(rawFrame) {
  const usage = rawFrame?.message?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const cacheCreationTokens = n(usage.cache_creation_input_tokens);
  const cacheReadTokens = n(usage.cache_read_input_tokens);
  const inputTokens = n(usage.input_tokens) + cacheCreationTokens + cacheReadTokens;
  const outputTokens = n(usage.output_tokens);
  if (inputTokens + outputTokens === 0) return null;
  const contextWindow = Number.parseInt(process.env.CONTEXT_WINDOW, 10) || 160000;
  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens: cacheCreationTokens + cacheReadTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

/** A chat command targets a remote agent iff it carries options.remoteControl. */
export function isRemoteCommand(options) {
  return Boolean(options && typeof options.remoteControl === 'string' && options.remoteControl.length > 0);
}

/** A composer pick counts only when the user chose something concrete —
 *  'default'/empty means "leave the agent's own setting alone". */
const pickOption = (value) =>
  typeof value === 'string' && value.trim() && value.trim() !== 'default' ? value.trim() : null;

/** True once a remote session is attached (used by the abort path). */
export function isRemoteSession(sessionId) {
  return isActiveRemoteSession(sessionId);
}

/**
 * Run one remote-control chat turn. `options.remoteControl` is the connected agent's
 * session id; we attach + send to it. `writer` is the WebSocketWriter, which is
 * exactly the engine's `ws` contract.
 */
export async function queryRemoteChannel(command, options, writer) {
  const opts = options || {};
  const sessionId = opts.remoteControl;
  // Tell the sender at once that the server has the message, and what it is
  // waiting on if delivery takes more than a moment — every step below can be
  // slow (relay roster, file landing, model switch, terminal hook).
  const progress = sessionId && writer
    ? createRemoteSendProgress({ sessionId, send: (frame) => writer.send(createNormalizedMessage(frame)) })
    : null;
  progress?.received();
  try {
    return await runRemoteChannelQuery(command, opts, writer, sessionId, progress);
  } finally {
    progress?.finish(null); // no-op once the engine reported delivered / failed
  }
}

async function runRemoteChannelQuery(command, opts, writer, sessionId, progress) {
  // Enforce the server-side capture policy: refuse to drive an agent this deployment
  // isn't allowed to surface (can't be bypassed with a crafted frame). The refusal
  // must be LOUD: this used to return void, so a mis-routed send (e.g. a peer-host
  // agent whose message landed on the primary that denies it) vanished while the
  // client showed a working loader forever.
  const capture = sessionId ? await checkAgentCapture(sessionId) : 'not_listed';
  if (capture !== 'allowed') {
    console.warn('[rc-channel] refused out-of-scope drive', { sessionId: sessionId || null, reason: capture });
    if (sessionId && writer) {
      // First the machine-readable outcome, so a client can mark that bubble
      // "not delivered" instead of leaving it looking sent; then the words.
      progress?.finish('failed', capture === 'roster_unavailable' ? 'roster_unavailable' : 'not_allowed');
      writer.send(createNormalizedMessage({
        kind: 'error',
        content: capture === 'roster_unavailable'
          ? 'Message not delivered: this server has not been able to load its agent list yet. Try again in a moment.'
          : 'Message not delivered: this server is not allowed to drive this agent. '
            + 'The agent likely runs on another host — check its host pin and that you are logged into that host.',
        sessionId,
        provider: 'claude',
      }));
      writer.send(createNormalizedMessage({ kind: 'complete', exitCode: 1, sessionId, provider: 'claude' }));
    }
    return;
  }
  // Attachments land as REAL FILES on the agent's host (same-host write, or
  // shipped to the owning peer via /api/federation/upload) and the message just
  // refers the agent to the saved paths — any file type works and the agent
  // reads it from disk like everything else. Only when no host can take the
  // bytes (no peer owns the session, e.g. an agent on a CCUI-less machine) do
  // we fall back to the old content-block embedding so nothing regresses.
  let outCommand = command;
  let outImages = opts.images;
  // Verified upload-store descriptors (the same pipeline project sessions use)
  // come first; legacy inline data-URLs are only appended when they aren't
  // already represented as a stored asset, so a file never lands twice.
  const verified = Array.isArray(opts.attachments) ? opts.attachments : [];
  const legacyInline = (Array.isArray(opts.images) ? opts.images : []).filter(
    (att) => att && typeof att.data === 'string' && !att.path,
  );
  if (verified.length + legacyInline.length > 0) progress?.stage('files');
  const landed = await landAttachments(sessionId, [...verified, ...legacyInline]);
  if (landed && landed.length > 0) {
    outCommand = [command || '', fileReferralText(landed)].filter(Boolean).join('\n\n');
    outImages = undefined;
  } else if (verified.length > 0 && writer) {
    // Stored-asset attachments reach the agent ONLY by landing as real files on
    // its host — unlike inline data-URLs there is no content-block fallback for
    // them. When landing yields nothing (the session is owned by another host,
    // or the write failed) they would vanish while the loader showed success;
    // surface it LOUDLY (same principle as the out-of-scope refusal above). The
    // text message still goes through.
    const n = verified.length;
    writer.send(createNormalizedMessage({
      kind: 'error',
      content: `Couldn't attach ${n === 1 ? 'the file' : `${n} files`} to this agent — it likely runs on another host, and cross-host file delivery isn't available yet. Your message was sent without ${n === 1 ? 'it' : 'them'}.`,
      sessionId,
      provider: 'claude',
    }));
  }
  // Fire a mobile push when this driven turn completes (guarded, additive).
  // Resolve the agent name up front (roster is already warm) so the push title
  // names the agent rather than the generic provider label. The notifier is
  // invoked from the rc engine's session frame stream, not this writer.
  const agentTitle = await resolveAgentTitle(sessionId);
  const driverUserId = writer && writer.userId != null ? writer.userId : null;
  watchActivity(sessionId, writer);
  return driveRemoteSession({
    ws: writer,
    sessionId,
    command: outCommand,
    images: outImages,
    normalize: normalizeClaude,
    // Composer model pick → set_model on the agent when not yet applied (rc-client dedupes).
    model: pickOption(opts.model),
    // Composer effort pick → applied to the running agent when it differs.
    effort: pickOption(opts.effort),
    onTurnComplete: makeTurnCompleteNotifier(sessionId, agentTitle, driverUserId),
    // Type text prompts into the agent's terminal when this host can, so the
    // agent hears the person (not a peer); otherwise the engine relays.
    deliverTyped: remoteSessionTypedInputService.deliverPrompt,
    onStage: (stage, reason) => {
      if (stage === 'delivered' || stage === 'failed') progress?.finish(stage, reason);
      else progress?.stage(stage);
    },
  });
}

/**
 * Bind this viewer to the session's activity snapshot (usage limit, background
 * work, schedules, task list, effort): the current one now, every change after.
 * The first viewer of a session not read yet triggers the read; its result
 * arrives as the first `activity` frame.
 */
function watchActivity(sessionId, writer) {
  if (!writer) return;
  watchAgentActivity(sessionId, writer, 'claude');
  void seedRemoteActivity(sessionId);
}

/**
 * Subscribe (read-only) to a connected agent's session so the GUI mirrors it LIVE
 * — exactly like claude.ai/code, which holds an open subscription per open session
 * and receives every event (user messages typed in the terminal, thinking-token
 * progress, assistant output, result) as it happens. Called when the web UI OPENS
 * an agent, before/without sending anything. Attaches the upstream relay socket and
 * binds it to this writer; the engine is idempotent per session and rebinds the
 * writer on reconnect. No-op (silently) if the capture policy hides the agent.
 */
export async function subscribeRemoteChannel(sessionId, writer) {
  if (!sessionId || !(await isAgentCaptureAllowed(sessionId))) return;
  try {
    await attachSession(sessionId, writer, normalizeClaude);
    watchActivity(sessionId, writer);
    // If the agent is waiting on a question/permission asked before we attached,
    // surface it as an answerable request — the relay won't replay it, so without
    // this the GUI is stuck showing the read-only transcript copy.
    await emitOutstandingPermission(sessionId, writer);
  } catch {
    // relay unreachable / transient — the GUI still has history; live mirror resumes
    // on the next open or send.
  }
}

// Stop + permission answer route straight to the engine (it already strips the
// `rc:` requestId prefix and returns false for non-remote prompts, so other
// permission paths still run).
export { abortRemoteSession, resolveRemotePermission };
