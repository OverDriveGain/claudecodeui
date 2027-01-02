import webPush from 'web-push';

import { notificationPreferencesDb, pushSubscriptionsDb, sessionsDb } from '@/modules/database/index.js';
import { sendDesktopNotification as sendDesktopNotificationToClients } from '@/modules/notifications/services/desktop-notification-clients.service.js';
import { APNS_CHANNEL, isApnsConfigured, sendApnsToUser } from '@/modules/notifications/services/apns.service.js';
import { isUserPresentOnSession } from '@/modules/notifications/services/session-presence.service.js';
// MYMU: devices paired through the relay get sealed pushes (no per-server push keys)
import { relayHasDevices, sendRelayPush } from '@/modules/relay/index.js';
import { UNIFIEDPUSH_CHANNEL, sendUnifiedPushToUser } from '@/modules/notifications/services/unifiedpush.service.js';
import { webhookNotificationsService } from '@/modules/notifications/services/webhook-notifications.service.js';

const PREVIEW_MAX = 140;

const KIND_TO_PREF_KEY = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  kimi: 'Kimi',
  vibe: 'Vibe',
  antigravity: 'Antigravity',
  system: 'System'
};

const recentEventKeys = new Map();
const DEDUPE_WINDOW_MS = 20000;

const cleanupOldEventKeys = () => {
  const now = Date.now();
  for (const [key, timestamp] of recentEventKeys.entries()) {
    if (now - timestamp > DEDUPE_WINDOW_MS) {
      recentEventKeys.delete(key);
    }
  }
};

function isNotificationEventEnabled(preferences, event) {
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return eventEnabled;
}

function isDuplicate(event) {
  cleanupOldEventKeys();
  const key = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
  if (recentEventKeys.has(key)) {
    return true;
  }
  recentEventKeys.set(key, Date.now());
  return false;
}

function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false,
  // Optional allow-list of channel ids this event may deliver through. When
  // present, channels NOT in the list are skipped even if the user enabled them
  // (used to scope relay turn-completion pushes to APNs only, so existing
  // web-push/desktop subscribers see no new behavior).
  channels = null
}) {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    channels: Array.isArray(channels) ? channels : null,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error) {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof error.message === 'string') {
    return error.message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName) {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function rowMatchesProvider(row, provider) {
  return row && (!provider || row.provider === provider);
}

function resolveSessionRow(sessionId, provider) {
  if (!sessionId) {
    return null;
  }

  const appSessionRow = sessionsDb.getSessionById(sessionId);
  if (rowMatchesProvider(appSessionRow, provider)) {
    return appSessionRow;
  }

  const providerSessionRow = sessionsDb.getSessionByProviderSessionId(sessionId);
  if (rowMatchesProvider(providerSessionRow, provider)) {
    return providerSessionRow;
  }

  return null;
}

function normalizeNotificationSession(event) {
  if (!event?.sessionId || !event.provider || event.provider === 'system') {
    return event;
  }

  const row = resolveSessionRow(event.sessionId, event.provider);
  if (!row || row.session_id === event.sessionId) {
    return event;
  }

  return {
    ...event,
    sessionId: row.session_id
  };
}

function resolveSessionName(event) {
  const explicitSessionName = normalizeSessionName(event.meta?.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

function buildNotificationPayload(event) {
  const normalizedEvent = normalizeNotificationSession(event);
  const CODE_MAP = {
    'input.required': 'Action Required: The agent has a question for you',
    'permission.required': normalizedEvent.meta?.toolName
      ? `Action Required: Tool "${normalizedEvent.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': normalizedEvent.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.background_completed': 'Background work finished',
    'run.failed': normalizedEvent.meta?.error ? `Run Failed: ${normalizedEvent.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'You have a new notification',
    'push.enabled': 'Push notifications are now enabled!',
    'flow.needs_you': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'A flow needs you',
    'flow.ready': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'A flow is ready for your approval',
    'flow.done': normalizedEvent.meta?.message ? String(normalizedEvent.meta.message) : 'A flow is done'
  };
  const providerLabel = PROVIDER_LABELS[normalizedEvent.provider] || 'Assistant';
  const sessionName = resolveSessionName(normalizedEvent);
  const message = CODE_MAP[normalizedEvent.code] || 'You have a new notification';

  return {
    title: sessionName || 'CloudCLI',
    body: String(normalizedEvent.code || '').startsWith('flow.') ? message : `${providerLabel}: ${message}`,
    data: {
      ...(normalizedEvent.meta?.flowId ? { flowId: normalizedEvent.meta.flowId } : {}),
      ...(normalizedEvent.meta?.stepId ? { stepId: normalizedEvent.meta.stepId } : {}),
      sessionId: normalizedEvent.sessionId || null,
      code: normalizedEvent.code,
      provider: normalizedEvent.provider || null,
      sessionName,
      tag: `${normalizedEvent.provider || 'assistant'}:${normalizedEvent.sessionId || 'none'}:${normalizedEvent.code}`
    }
  };
}

// A push endpoint URL embeds the device's push token, so logs name only its host.
function describePushService(endpoint) {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unknown push service';
  }
}

const MAX_LOGGED_PUSH_RESPONSE_LENGTH = 200;

// Push services explain a rejection in the response body, e.g. Apple's {"reason":"BadJwtToken"}.
// Network failures have no status code and are described by their error message instead.
function describePushFailure(reason, endpoint) {
  const statusCode = reason?.statusCode;
  const detail = statusCode
    ? `HTTP ${statusCode} ${typeof reason.body === 'string' ? reason.body : ''}`
    : normalizeErrorMessage(reason);
  const redactedDetail = endpoint ? detail.split(endpoint).join('<endpoint>') : detail;

  // The body comes from whichever host the subscription names, so line breaks, terminal escapes
  // and invisible format characters (such as U+202E, which reorders the rest of a line) are
  // flattened to keep it on one plain log line.
  const flattenedDetail = redactedDetail.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
  // Array.from() splits by code point, so the cut never leaves half of a surrogate pair. A code
  // point takes at most two UTF-16 units, so slicing to twice the limit first only keeps a huge
  // body cheap and does not change the result.
  return Array.from(flattenedDetail.slice(0, 2 * MAX_LOGGED_PUSH_RESPONSE_LENGTH))
    .slice(0, MAX_LOGGED_PUSH_RESPONSE_LENGTH)
    .join('');
}

// web-push sets no timeout of its own, so a push service that never answers would keep the whole
// batch from settling: no failure would be logged and no expired subscription removed. Its
// `timeout` option is an idle-socket timeout, not a limit on the whole request: a request whose
// socket stays silent this long fails as "Socket timeout" (a stalled TLS handshake took about
// twice as long when measured), while a service that keeps sending bytes is not cut off.
const WEB_PUSH_REQUEST_TIMEOUT_MS = 30000;

function sendWebPushPayload(userId, payload) {
  const subscriptions = pushSubscriptionsDb.getSubscriptions(userId);
  if (!subscriptions.length) return Promise.resolve();

  const serializedPayload = JSON.stringify(payload);
  return Promise.allSettled(
    subscriptions.map((sub) =>
      webPush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.keys_p256dh,
            auth: sub.keys_auth
          }
        },
        serializedPayload,
        { timeout: WEB_PUSH_REQUEST_TIMEOUT_MS }
      )
    )
  ).then((results) => {
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        const { endpoint } = subscriptions[index];
        const statusCode = result.reason?.statusCode;
        // 404/410: the push service no longer knows this subscription, so forget it quietly.
        if (statusCode === 410 || statusCode === 404) {
          pushSubscriptionsDb.removeSubscription(endpoint);
          return;
        }
        console.warn(
          `[WebPush] Delivery to ${describePushService(endpoint)} failed for user ${userId}: ${describePushFailure(result.reason, endpoint)}`
        );
      }
    });
  });
}

// Codes that mean "the agent is blocked on the user": an approval or a question.
const NEEDS_INPUT_CODES = new Set(['permission.required', 'input.required']);

const firstString = (...values) => values.find((v) => typeof v === 'string' && v.trim())?.trim() || '';

/**
 * The line a "needs you" push shows: the question itself, `Run: <command>` for a
 * shell approval, `<Tool>: <file>` for a file tool, else the tool name.
 */
function describeNeedsInput(toolName, input) {
  const tool = typeof toolName === 'string' && toolName ? toolName : 'a tool';
  const args = input && typeof input === 'object' ? input : {};
  if (tool === 'AskUserQuestion') {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    const question = firstString(questions[0]?.question, args.question);
    return question || 'The agent has a question for you';
  }
  // Kimi approvals carry their target in a structured `display` object.
  const display = args.display && typeof args.display === 'object' ? args.display : {};
  const command = firstString(args.command, args.cmd, display.command);
  if (command) return `Run: ${command}`;
  const file = firstString(args.file_path, args.filePath, args.path, args.notebook_path, display.path, display.file_path);
  if (file) return `${tool}: ${file}`;
  const action = firstString(args.action, typeof args.display === 'string' ? args.display : '');
  if (action) return `${tool}: ${action}`;
  return `Approve ${tool}`;
}

function buildApnsAlert(event) {
  const providerLabel = PROVIDER_LABELS[event.provider] || 'Assistant';
  const title = resolveSessionName(event)
    || normalizeSessionName(event.meta?.sessionName)
    || providerLabel;

  const flowAlert = String(event.code || '').startsWith('flow.');
  const needsInput = event.kind === 'action_required' && (NEEDS_INPUT_CODES.has(event.code) || event.code === 'flow.needs_you');
  const preview = flowAlert
    ? String(event.meta?.message || '')
    : needsInput
    ? describeNeedsInput(event.meta?.toolName, event.meta?.toolInput)
    : (typeof event.meta?.replyPreview === 'string' ? event.meta.replyPreview.trim() : '');
  let body = preview;
  if (!body) {
    // No captured reply text (e.g. a local run.stopped) — fall back to the same
    // human string the web/desktop payload uses so the notification still reads.
    body = buildNotificationPayload(event).body;
  }
  if (body.length > PREVIEW_MAX) {
    body = `${body.slice(0, PREVIEW_MAX - 1)}…`;
  }

  const projectId = typeof event.meta?.projectId === 'string' && event.meta.projectId
    ? event.meta.projectId
    : null;

  return {
    title,
    body,
    sessionId: event.sessionId || null,
    projectId,
    // A waiting agent's alert must survive the session's next push (turn
    // complete), so it never shares the session's collapse id.
    collapseId: needsInput ? null : (event.sessionId || null),
    ...(needsInput ? { kind: 'needs_input' } : {}),
    ...(flowAlert && event.meta?.flowId ? { flowId: event.meta.flowId } : {}),
    ...(flowAlert && event.meta?.stepId ? { stepId: event.meta.stepId } : {})
  };
}

// Suppress the push when the user is already watching this session over a live
// websocket (WhatsApp-style: no buzz for the chat you have open). Then deliver
// to every registered device.
function sendApnsForEvent(userId, event) {
  if (event?.sessionId && isUserPresentOnSession(userId, event.sessionId)) {
    console.log('[push] suppressed — user present (live socket) on session', {
      userId,
      sessionId: event.sessionId,
    });
    return Promise.resolve({ attempted: 0, sent: 0, suppressed: true });
  }
  console.log('[push] delivering APNs', { userId, sessionId: event?.sessionId || null });
  return Promise.resolve(sendApnsToUser(userId, buildApnsAlert(event))).then((result) => {
    console.log('[push] APNs delivery result', {
      userId,
      sessionId: event?.sessionId || null,
      attempted: result?.attempted ?? 0,
      sent: result?.sent ?? 0,
    });
    return result;
  });
}

// Android counterpart of sendApnsForEvent — same presence suppression, same
// alert fields (the app parses the JSON body keys verbatim).
function sendUnifiedPushForEvent(userId, event) {
  if (event?.sessionId && isUserPresentOnSession(userId, event.sessionId)) {
    console.log('[push] UnifiedPush suppressed — user present (live socket) on session', {
      userId,
      sessionId: event.sessionId,
    });
    return Promise.resolve({ attempted: 0, sent: 0, suppressed: true });
  }
  console.log('[push] delivering UnifiedPush', { userId, sessionId: event?.sessionId || null });
  return Promise.resolve(sendUnifiedPushToUser(userId, buildApnsAlert(event))).then((result) => {
    console.log('[push] UnifiedPush delivery result', {
      userId,
      sessionId: event?.sessionId || null,
      attempted: result?.attempted ?? 0,
      sent: result?.sent ?? 0,
    });
    return result;
  });
}

const notificationChannels = [
  {
    id: 'webPush',
    // TODO: Web push still uses push_subscriptions. Do not remove that table until
    // browser push subscriptions are migrated into notification_channel_endpoints.
    isEnabled: (preferences) => Boolean(preferences?.channels?.webPush),
    send: ({ userId, payload }) => sendWebPushPayload(userId, payload)
  },
  {
    id: 'desktop',
    isEnabled: (preferences) => Boolean(preferences?.channels?.desktop),
    send: ({ userId, payload }) => sendDesktopNotificationToClients(userId, payload)
  },
  {
    id: APNS_CHANNEL,
    isEnabled: (preferences) => isApnsConfigured() && Boolean(preferences?.channels?.[APNS_CHANNEL]),
    send: ({ userId, event }) => sendApnsForEvent(userId, event)
  },
  {
    // No server-side config needed: the endpoint URL is the capability.
    id: UNIFIEDPUSH_CHANNEL,
    isEnabled: (preferences) => Boolean(preferences?.channels?.[UNIFIEDPUSH_CHANNEL]),
    send: ({ userId, event }) => sendUnifiedPushForEvent(userId, event)
  },
  {
    // Relay-paired phones: sealed with the pairing's push key and handed to the
    // relay. Rides on the mobile channels' scope; same presence suppression.
    id: 'mymuRelay',
    mobile: true,
    isEnabled: (_preferences, userId) => relayHasDevices(userId),
    send: ({ userId, event }) => {
      if (event?.sessionId && isUserPresentOnSession(userId, event.sessionId)) return Promise.resolve({ attempted: 0, sent: 0, suppressed: true });
      return sendRelayPush(userId, buildApnsAlert(event));
    }
  },
  {
    id: 'webhook',
    // Gated by the webhook endpoint row's own `enabled` flag instead of
    // preferences.channels, which the Settings client rewrites with only its
    // known keys. The channel sends run lifecycle events only.
    isEnabled: () => true,
    // The dedupe window keeps a person from being pinged twice, but it also
    // swallows a second run of the same session that ends the same way within
    // 20 s. Each run reports its end once at the source, and receivers dedupe
    // on the event id, so every run is sent.
    bypassesDedupe: true,
    send: ({ userId, event }) => webhookNotificationsService.sendForEvent({ userId, event })
  }
];

function notifyUserIfEnabled({ userId, event }) {
  if (!userId || !event) {
    return;
  }

  const normalizedEvent = normalizeNotificationSession(event);
  // Only log the APNs-scoped (mobile push) drop paths — the local webPush/desktop
  // notifications are high-volume and already-understood; this keeps the [push]
  // trace tight enough to grep during a device E2E.
  const apnsScoped = Array.isArray(normalizedEvent.channels)
    && normalizedEvent.channels.includes(APNS_CHANNEL);
  const preferences = notificationPreferencesDb.getPreferences(userId);
  if (!isNotificationEventEnabled(preferences, normalizedEvent)) {
    if (apnsScoped) {
      console.log('[push] dropped — event kind disabled by user prefs', {
        userId, sessionId: normalizedEvent.sessionId || null, kind: normalizedEvent.kind,
      });
    }
    return;
  }
  const duplicate = isDuplicate(normalizedEvent);
  if (duplicate && apnsScoped) {
    console.log('[push] dropped — duplicate within dedupe window', {
      userId, sessionId: normalizedEvent.sessionId || null,
    });
  }

  const allowedChannels = Array.isArray(normalizedEvent.channels)
    ? new Set(normalizedEvent.channels)
    : null;

  const payload = buildNotificationPayload(normalizedEvent);
  for (const channel of notificationChannels) {
    const mobileScoped = channel.mobile && allowedChannels
      && (allowedChannels.has(APNS_CHANNEL) || allowedChannels.has(UNIFIEDPUSH_CHANNEL));
    if (allowedChannels && !allowedChannels.has(channel.id) && !mobileScoped) {
      continue;
    }
    if (duplicate && !channel.bypassesDedupe) {
      continue;
    }
    if (!channel.isEnabled(preferences, userId)) {
      if (apnsScoped && channel.id === APNS_CHANNEL) {
        console.log('[push] dropped — APNs channel disabled', {
          userId,
          configured: isApnsConfigured(),
          prefOn: Boolean(preferences?.channels?.[APNS_CHANNEL]),
        });
      }
      if (apnsScoped && channel.id === UNIFIEDPUSH_CHANNEL) {
        console.log('[push] dropped — UnifiedPush channel disabled (no Android endpoint)', { userId });
      }
      continue;
    }
    Promise.resolve(channel.send({ userId, event: normalizedEvent, payload })).catch((err) => {
      console.error(`Notification channel "${channel.id}" send error:`, err);
    });
  }
}

/**
 * @param {{
 *   userId: string | number | null,
 *   provider: string,
 *   sessionId?: string | null,
 *   stopReason?: string,
 *   sessionName?: string | null
 * }} input
 */
function notifyRunStopped({ userId, provider, sessionId = null, stopReason = 'completed', sessionName = null }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason, sessionName },
      severity: 'info',
      dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`
    })
  });
}

/**
 * Tells the user that a tool waits for their approval, through every channel
 * they enabled.
 *
 * @param {object} input
 * @param {string | number | null} input.userId - Owner of the run; nothing is sent without one.
 * @param {string} input.provider - Provider whose tool waits.
 * @param {string | null} [input.sessionId] - App session id the notification opens.
 * @param {string} input.requestId - Id of the approval request; each request is reported once.
 * @param {string} input.toolName - Tool the approval is for.
 * @param {unknown} [input.toolInput] - The tool's input, when known.
 * @param {string | null} [input.sessionName] - Session title; looked up from the session when absent.
 */
function notifyApprovalRequired({ userId, provider, sessionId = null, requestId, toolName, toolInput = null, sessionName = null }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'action_required',
      code: 'permission.required',
      meta: { toolName, toolInput, sessionName }, // MYMU: the input lets the phone alert say what is asked
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `${provider}:permission:${sessionId || 'none'}:${requestId}`
    })
  });
}

/**
 * Reports background work that finished after its turn had already completed.
 *
 * Uses the `stop` kind so it rides the existing "run stopped" preference rather
 * than needing a new opt-in that would default to off. No explicit dedupeKey, so
 * the default composite key collapses repeats inside the dedupe window (on the
 * channels that dedupe; the webhook sends each).
 */
function notifyBackgroundWorkCompleted({ userId, provider, sessionId = null, sessionName = null }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.background_completed',
      meta: { sessionName },
      severity: 'info'
    })
  });
}

/**
 * Reports a turn that finished with the final assistant message committed — the
 * signal that stops the "working" spinner. Carries the reply preview + the
 * client's project id so the mobile push can deep-link into the conversation.
 *
 * Delivery is scoped to the mobile push channels only (APNs + UnifiedPush): this
 * is the mobile push feature, and existing web-push/desktop subscribers must not
 * start receiving turn-completion popups they never got before. It rides the
 * existing `stop` event preference and the standard dedupe window.
 * @param {{ userId: number, provider: string, sessionId?: string | null, projectId?: string | null,
 *   sessionName?: string | null, replyPreview?: string | null }} args
 */
function notifyTurnCompleted({ userId, provider, sessionId = null, projectId = null, sessionName = null, replyPreview = null }) {
  console.log('[push] notifyTurnCompleted invoked', {
    userId,
    provider,
    sessionId,
    previewLen: typeof replyPreview === 'string' ? replyPreview.length : 0,
  });
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'stop',
      code: 'run.stopped',
      meta: { stopReason: 'completed', sessionName, projectId, replyPreview },
      severity: 'info',
      channels: [APNS_CHANNEL, UNIFIEDPUSH_CHANNEL],
      dedupeKey: `${provider}:turn:complete:${sessionId || 'none'}`
    })
  });
}

/**
 * Reports a live agent blocked on the user — an open approval or question — to
 * the mobile push channels (APNs + UnifiedPush) as a `needs_input` alert. One
 * push per request (dedupe key carries the request id); the usual presence
 * suppression skips a user already watching the session.
 * @param {{ userId: number, provider: string, sessionId?: string | null, projectId?: string | null,
 *   sessionName?: string | null, toolName?: string | null, toolInput?: unknown, requestId?: string | null }} args
 */
function notifyNeedsInput({ userId, provider, sessionId = null, projectId = null, sessionName = null, toolName = null, toolInput = null, requestId = null }) {
  console.log('[push] notifyNeedsInput invoked', { userId, provider, sessionId, toolName });
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'action_required',
      code: toolName === 'AskUserQuestion' ? 'input.required' : 'permission.required',
      meta: { toolName, toolInput, sessionName, projectId },
      severity: 'warning',
      requiresUserAction: true,
      channels: [APNS_CHANNEL, UNIFIEDPUSH_CHANNEL],
      dedupeKey: `${provider}:needs-input:${sessionId || 'none'}:${requestId || toolName || 'none'}`
    })
  });
}

/**
 * A flow waits on the person: a step needs them (`needs_you`, with the session
 * to open), the result is ready for approval (`ready`), or the step after the
 * approval has finished (`done`). Web push, desktop and
 * both mobile channels; the alert carries `flowId` (and `stepId` for a step) so a
 * client can open the flow. Only ids, the flow's short title and a one-line
 * message — never document text.
 *
 * @param {{ userId: string | number | null, flowId: string, stepId?: string | null, projectId?: string | null, title: string, message: string, kind: 'needs_you' | 'ready' | 'done', sessionId?: string | null }} input
 */
function notifyFlowAttention({ userId, flowId, stepId = null, projectId = null, title, message, kind, sessionId = null }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider: 'system',
      sessionId,
      kind: 'action_required',
      code: `flow.${kind}`,
      meta: { message, sessionName: title, flowId, stepId, projectId },
      severity: kind === 'done' ? 'info' : 'warning',
      requiresUserAction: kind !== 'done',
      dedupeKey: `flow:${flowId}:${kind}:${sessionId || 'none'}:${message}`
    })
  });
}

/**
 * Reports a failed agent run through every channel the user enabled.
 *
 * @param {object} input
 * @param {string | number | null} input.userId - Owner of the run; nothing is sent without one.
 * @param {string} input.provider - Provider whose run failed.
 * @param {string | null} [input.sessionId] - App session id the notification opens.
 * @param {unknown} input.error - Error or message text; repeats of the same text are deduplicated.
 * @param {string | null} [input.sessionName] - Session title; looked up from the session when absent.
 */
function notifyRunFailed({ userId, provider, sessionId = null, error, sessionName = null }) {
  const errorMessage = normalizeErrorMessage(error);

  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider,
      sessionId,
      kind: 'error',
      code: 'run.failed',
      meta: { error: errorMessage, sessionName },
      severity: 'error',
      dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`
    })
  });
}

export {
  buildNotificationPayload,
  createNotificationEvent,
  notifyUserIfEnabled,
  notifyApprovalRequired,
  notifyRunStopped,
  notifyRunFailed,
  notifyNeedsInput,
  notifyFlowAttention,
  notifyBackgroundWorkCompleted,
  notifyTurnCompleted
};
