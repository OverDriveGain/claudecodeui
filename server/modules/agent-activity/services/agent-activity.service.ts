// What a live agent is doing besides talking, kept in memory per session: its
// usage limit, background tasks, scheduled wake-ups, pinned task list, and the
// effort / fast mode it runs with. Served as one snapshot (GET …/activity), as
// an `activity` stream frame whenever it changes, and summarised on the roster.
//
// For a Claude relay agent everything is derived from the agent's own event
// log (the same raw events history reads), so a snapshot can always be rebuilt:
//   - rate_limit_event                          -> limit
//   - system init                               -> effort, fast mode
//   - system background_tasks_changed, task_*   -> background
//   - CronCreate / CronDelete / ScheduleWakeup  -> scheduled (tool calls + results)
//   - TaskCreate / TaskUpdate / TodoWrite       -> todos
// Two writers: the whole log (recordRelayActivity — a history read or the
// roster's background refresher) and single live frames (observeRelayActivityEvent).
//
// Other agent kinds have no such log; their engines write the few parts they
// know (recordAgentTodos, recordAgentLimit, setHeldEffort).
//
// Like agent-tokens this module holds no I/O and imports nothing, so the relay
// engine, the roster service and the providers module can all depend on it.

type AnyRecord = Record<string, unknown>;

export type AgentActivityLimit = {
  state: 'reached' | 'warning';
  /** five_hour | seven_day | … as the harness names it; 'credit' for a provider out of credit. */
  kind: string;
  resetsAt: string | null;
  /** Share of the window used, 0..1; null when the harness did not say. */
  utilization: number | null;
  /** English sentence, safe to show as is (carries no time — format resetsAt locally). */
  message: string;
};

export type AgentActivityBackgroundTask = {
  id: string;
  type: 'shell' | 'agent' | 'monitor' | 'workflow' | 'mcp' | 'other';
  label: string;
  startedAt: string | null;
  status: 'running';
  agentType?: string;
};

export type AgentActivityScheduledItem = {
  id: string;
  type: 'cron' | 'wakeup';
  /** Next fire time; null when the cron expression could not be evaluated. */
  at: string | null;
  schedule: string | null;
  recurring: boolean;
  label: string;
};

export type AgentActivityTodoItem = { id: string; text: string; status: 'pending' | 'in_progress' | 'completed' };

export type AgentActivityTodos = { items: AgentActivityTodoItem[]; updatedAt: string | null };

export type AgentActivitySnapshot = {
  sessionId: string;
  /** false = nothing has been read for this session yet. */
  known: boolean;
  updatedAt: string | null;
  limit: AgentActivityLimit | null;
  background: AgentActivityBackgroundTask[];
  scheduled: AgentActivityScheduledItem[];
  todos: AgentActivityTodos | null;
  effort: string | null;
  effortSource: 'agent' | 'held' | null;
  fast: boolean | null;
  fastUnavailableReason?: string;
  can: { stopBackground: boolean; cancelScheduled: boolean; rewind: boolean; effort: boolean; fast: boolean };
};

/** The roster's share of a snapshot; every key always present. */
export type AgentActivitySummary = {
  limit: { state: 'reached' | 'warning'; resetsAt: string | null } | null;
  background: number;
  nextWakeAt: string | null;
  effort: string | null;
};

type LimitState = { state: 'reached' | 'warning'; kind: string; resetsAtMs: number | null; utilization: number | null };
type TaskMeta = { type: AgentActivityBackgroundTask['type']; label: string; startedAtMs: number | null; agentType?: string; hidden: boolean };
type CronJob = { cron: string; recurring: boolean; nextFireAtMs: number | null; label: string; createdAtMs: number; maxAgeMs: number | null };
type TodoEntry = { text: string; status: AgentActivityTodoItem['status'] };

type SessionState = {
  /** True once a whole log or a non-relay engine wrote this session. */
  seeded: boolean;
  limit: LimitState | null;
  /** Last limit window the agent named, used when a refusal arrives without one. */
  lastLimitKind: string | null;
  lastLimitResetMs: number | null;
  tasks: Map<string, TaskMeta>;
  /** Metadata of every task seen starting and not yet finished (foreground too). */
  taskMeta: Map<string, TaskMeta>;
  crons: Map<string, CronJob>;
  wake: { id: string; atMs: number; label: string } | null;
  /** Tool calls whose result decides what they did (tool_use id -> call). */
  pendingTools: Map<string, { name: string; input: AnyRecord }>;
  todos: Map<string, TodoEntry>;
  todosUpdatedMs: number | null;
  effort: string | null;
  fastState: string | null;
  fastReason: string | null;
  /** Roster said the agent is offline: its tasks and schedules died with the process. */
  offline: boolean;
  updatedMs: number | null;
  /** JSON of the last snapshot handed to listeners, to tell real changes. */
  lastEmitted: string | null;
  touchedAt: number;
};

const sessions = new Map<string, SessionState>();
/** Effort picks held for kinds that take effort per turn (session id -> effort). */
const heldEfforts = new Map<string, string>();
const listeners = new Set<(sessionId: string, snapshot: AgentActivitySnapshot) => void>();

const MAX_SESSIONS = 600;
const LABEL_MAX = 200;
const SCHEDULE_LABEL_MAX = 120;
/** A one-shot stays listed this long past its time (the harness adds jitter). */
const FIRED_GRACE_MS = 90_000;
const TRACKED_TOOLS = new Set(['CronCreate', 'CronDelete', 'ScheduleWakeup', 'TaskCreate', 'TaskUpdate']);

function newState(): SessionState {
  return {
    seeded: false, limit: null, lastLimitKind: null, lastLimitResetMs: null,
    tasks: new Map(), taskMeta: new Map(), crons: new Map(), wake: null, pendingTools: new Map(),
    todos: new Map(), todosUpdatedMs: null, effort: null, fastState: null, fastReason: null,
    offline: false, updatedMs: null, lastEmitted: null, touchedAt: Date.now(),
  };
}

function stateFor(sessionId: string): SessionState {
  let state = sessions.get(sessionId);
  if (!state) {
    state = newState();
    sessions.set(sessionId, state);
    if (sessions.size > MAX_SESSIONS) {
      let oldestKey: string | null = null;
      let oldest = Infinity;
      for (const [k, v] of sessions) if (v.touchedAt < oldest) { oldest = v.touchedAt; oldestKey = k; }
      if (oldestKey && oldestKey !== sessionId) sessions.delete(oldestKey);
    }
  }
  state.touchedAt = Date.now();
  return state;
}

const isRelayId = (sessionId: string): boolean => sessionId.startsWith('cse_') || sessionId.startsWith('session_');
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (ms: number | null): string | null => (ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const clip = (text: string, max: number): string => {
  const line = text.trim().split('\n')[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function eventTimeMs(e: AnyRecord): number | null {
  const t = Date.parse(str(e.created_at) || str(e.timestamp));
  return Number.isFinite(t) ? t : null;
}

function taskType(raw: unknown): AgentActivityBackgroundTask['type'] {
  switch (raw) {
    case 'local_bash': return 'shell';
    case 'local_agent': return 'agent';
    case 'monitor_ws': return 'monitor';
    case 'local_workflow': return 'workflow';
    case 'mcp_task': return 'mcp';
    default: return 'other';
  }
}

function taskMetaFrom(t: AnyRecord, fallbackStartMs: number | null): TaskMeta {
  const agentType = str(t.subagent_type);
  return {
    type: taskType(t.task_type),
    label: clip(str(t.description) || str(t.summary) || 'Background task', LABEL_MAX),
    startedAtMs: finite(t.start_time) ?? fallbackStartMs,
    ...(agentType ? { agentType } : {}),
    // The harness's own housekeeping (auto-mode scans, ambient tasks) is not the agent's work.
    hidden: Boolean(t.ambient) || Boolean(t.skip_transcript) || t.task_type === 'auto_mode_scan',
  };
}

function todoStatus(raw: unknown): AgentActivityTodoItem['status'] | null {
  return raw === 'pending' || raw === 'in_progress' || raw === 'completed' ? raw : null;
}

/** A user event typed by a person (not a tool result, not a slash-command record). */
function isHumanTurn(e: AnyRecord): boolean {
  if (e.type !== 'user') return false;
  const content = (e.message as AnyRecord | undefined)?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? (content.some((p) => (p as AnyRecord)?.type === 'tool_result') ? null : str((content.find((p) => (p as AnyRecord)?.type === 'text') as AnyRecord | undefined)?.text))
      : null;
  return text !== null && !/^\s*<(?:command-name|local-command-)/.test(text);
}

function applyToolResult(state: SessionState, call: { name: string; input: AnyRecord }, toolUseId: string, resultText: string, structured: AnyRecord | null, atMs: number | null): void {
  const input = call.input;
  switch (call.name) {
    case 'CronCreate': {
      const id = str(structured?.id) || (/\b(?:job|task) ([0-9a-f]{6,})\b/.exec(resultText)?.[1] ?? '');
      if (!id) return;
      state.crons.set(id, {
        cron: str(input.cron),
        recurring: typeof structured?.recurring === 'boolean' ? structured.recurring : input.recurring !== false,
        nextFireAtMs: finite(structured?.nextFireAt),
        label: clip(str(input.prompt) || str(structured?.humanSchedule) || 'Scheduled task', SCHEDULE_LABEL_MAX),
        createdAtMs: atMs ?? Date.now(),
        maxAgeMs: finite(structured?.maxAgeMs),
      });
      return;
    }
    case 'CronDelete':
      state.crons.delete(str(structured?.id) || str(input.id));
      return;
    case 'ScheduleWakeup': {
      const delay = finite(structured?.clampedDelaySeconds) ?? finite(input.delaySeconds);
      const at = finite(structured?.scheduledFor) ?? (atMs !== null && delay !== null ? atMs + Math.min(Math.max(delay, 60), 3600) * 1000 : null);
      if (at === null) return;
      // One wake-up per loop: a new one replaces the pending one.
      state.wake = { id: `wake_${toolUseId}`, atMs: at, label: clip(str(input.reason) || str(input.prompt) || 'Wake-up', SCHEDULE_LABEL_MAX) };
      return;
    }
    case 'TaskCreate': {
      const task = structured?.task as AnyRecord | undefined;
      const id = str(task?.id) || (/Task #(\w+)/.exec(resultText)?.[1] ?? '');
      if (!id) return;
      state.todos.set(id, { text: clip(str(input.subject) || str(task?.subject) || `Task ${id}`, LABEL_MAX), status: 'pending' });
      state.todosUpdatedMs = atMs;
      return;
    }
    case 'TaskUpdate': {
      const id = str(input.taskId) || str(structured?.taskId);
      const entry = state.todos.get(id);
      if (input.status === 'deleted') { state.todos.delete(id); state.todosUpdatedMs = atMs; return; }
      if (!entry) return;
      const status = todoStatus(input.status);
      if (status) entry.status = status;
      if (str(input.subject)) entry.text = clip(str(input.subject), LABEL_MAX);
      state.todosUpdatedMs = atMs;
      return;
    }
    default:
  }
}

/** Fold one raw relay event into a session's state. */
function applyRelayEvent(state: SessionState, raw: unknown): void {
  const e = raw as AnyRecord | null;
  if (!e || typeof e !== 'object') return;
  // A subagent's own events describe the subagent, not the agent.
  if (e.parent_tool_use_id) return;
  const atMs = eventTimeMs(e);

  if (e.type === 'rate_limit_event') {
    const info = (e.rate_limit_info ?? {}) as AnyRecord;
    const kind = str(info.rateLimitType) || 'unknown';
    const resetSec = finite(info.resetsAt);
    const windows = (info.unifiedWindows ?? {}) as AnyRecord;
    const utilization = finite(info.utilization) ?? finite((windows[kind] as AnyRecord | undefined)?.utilization);
    state.lastLimitKind = kind;
    state.lastLimitResetMs = resetSec !== null ? resetSec * 1000 : null;
    state.limit = info.status === 'rejected' || info.status === 'allowed_warning'
      ? { state: info.status === 'rejected' ? 'reached' : 'warning', kind, resetsAtMs: state.lastLimitResetMs, utilization }
      : null;
    return;
  }

  if (e.type === 'conversation_reset') {
    // /clear starts a new conversation in the same process: the list and the
    // loop's wake-up go, background tasks and cron jobs keep running.
    state.todos.clear();
    state.todosUpdatedMs = null;
    state.wake = null;
    state.pendingTools.clear();
    return;
  }

  if (e.type === 'system') {
    switch (e.subtype) {
      case 'init':
        if ('effort' in e) state.effort = str(e.effort) || null;
        if ('fast_mode_state' in e) state.fastState = str(e.fast_mode_state) || null;
        state.fastReason = str(e.fast_mode_disabled_reason) || null;
        return;
      case 'background_tasks_changed': {
        // The agent's own full list: authoritative.
        const next = new Map<string, TaskMeta>();
        for (const t of Array.isArray(e.tasks) ? (e.tasks as AnyRecord[]) : []) {
          const id = str(t?.task_id);
          if (!id) continue;
          const known = state.taskMeta.get(id);
          const meta = taskMetaFrom(t, known?.startedAtMs ?? atMs);
          if (known?.agentType && !meta.agentType) meta.agentType = known.agentType;
          state.taskMeta.set(id, meta);
          if (!meta.hidden) next.set(id, meta);
        }
        state.tasks = next;
        return;
      }
      case 'task_started': {
        const id = str(e.task_id);
        if (!id) return;
        // The agent's list may have named the task first, with its real start time.
        const meta = taskMetaFrom(e, state.taskMeta.get(id)?.startedAtMs ?? atMs);
        state.taskMeta.set(id, meta);
        if (e.is_backgrounded === true && !meta.hidden) state.tasks.set(id, meta);
        return;
      }
      case 'task_updated': {
        const id = str(e.task_id);
        const patch = (e.patch ?? {}) as AnyRecord;
        if (patch.status === 'completed' || patch.status === 'failed' || patch.status === 'killed') {
          state.tasks.delete(id);
          state.taskMeta.delete(id);
        } else if (patch.is_backgrounded === true) {
          const meta = state.taskMeta.get(id);
          if (meta && !meta.hidden) state.tasks.set(id, meta);
        } else if (patch.is_backgrounded === false) {
          state.tasks.delete(id);
        }
        return;
      }
      case 'task_notification':
        state.tasks.delete(str(e.task_id));
        state.taskMeta.delete(str(e.task_id));
        return;
      case 'worker_shutting_down':
        // The agent's process is exiting: its background tasks, cron jobs and
        // wake-up die with it, even if the session id comes back later.
        state.tasks.clear();
        state.taskMeta.clear();
        state.crons.clear();
        state.wake = null;
        return;
      default:
        return;
    }
  }

  const content = (e.message as AnyRecord | undefined)?.content;
  if (e.type === 'assistant') {
    // The CLI's own "you hit your limit" answer, when no limit event named it.
    if (e.error === 'rate_limit' && state.limit?.state !== 'reached') {
      state.limit = { state: 'reached', kind: state.lastLimitKind || 'unknown', resetsAtMs: state.lastLimitResetMs, utilization: null };
    }
    if (!Array.isArray(content)) return;
    for (const part of content as AnyRecord[]) {
      if (part?.type !== 'tool_use') continue;
      const name = str(part.name);
      const input = (part.input ?? {}) as AnyRecord;
      if (name === 'TodoWrite' && Array.isArray(input.todos)) {
        state.todos.clear();
        (input.todos as AnyRecord[]).forEach((t, i) => {
          const status = todoStatus(t?.status);
          if (status && str(t?.content)) state.todos.set(String(i + 1), { text: clip(str(t.content), LABEL_MAX), status });
        });
        state.todosUpdatedMs = atMs;
      } else if (TRACKED_TOOLS.has(name) && str(part.id)) {
        state.pendingTools.set(str(part.id), { name, input });
        if (state.pendingTools.size > 64) state.pendingTools.delete(state.pendingTools.keys().next().value as string);
      }
    }
    return;
  }

  if (e.type === 'user') {
    if (isHumanTurn(e)) {
      // A finished list is history once the person moves on.
      if (state.todos.size > 0 && [...state.todos.values()].every((t) => t.status === 'completed')) {
        state.todos.clear();
        state.todosUpdatedMs = null;
      }
      return;
    }
    if (!Array.isArray(content)) return;
    const results = (content as AnyRecord[]).filter((p) => p?.type === 'tool_result');
    for (const part of results) {
      const id = str(part.tool_use_id);
      const call = state.pendingTools.get(id);
      if (!call) continue;
      state.pendingTools.delete(id);
      if (part.is_error) continue;
      const text = typeof part.content === 'string'
        ? part.content
        : Array.isArray(part.content) ? (part.content as AnyRecord[]).map((c) => str(c?.text)).join('\n') : '';
      // The structured result belongs to the event's single tool result.
      const structured = results.length === 1 && e.tool_use_result && typeof e.tool_use_result === 'object'
        ? (e.tool_use_result as AnyRecord)
        : null;
      applyToolResult(state, call, id, text, structured, atMs);
    }
  }
}

// ---- cron ---------------------------------------------------------------

function cronField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    if (!step) return null;
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b === undefined ? (m[2] ? max : a) : b;
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/**
 * Next time a 5-field cron expression matches after `afterMs`, in this
 * server's local time (the agent's host). null = not evaluable (names, an
 * impossible date, more than a year ahead). The harness adds a few minutes of
 * jitter of its own, so this is the scheduled minute, not the exact second.
 */
export function nextCronTime(expression: string, afterMs: number): number | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = cronField(fields[0], 0, 59);
  const hours = cronField(fields[1], 0, 23);
  const days = cronField(fields[2], 1, 31);
  const months = cronField(fields[3], 1, 12);
  const weekdays = cronField(fields[4].replace(/\b7\b/g, '0'), 0, 6);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  const dayAny = fields[2] === '*';
  const weekdayAny = fields[4] === '*';
  const d = new Date(afterMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let guard = 0; guard < 366 * 24 * 60; guard++) {
    const dayOk = dayAny && weekdayAny
      ? true
      : dayAny ? weekdays.has(d.getDay())
        : weekdayAny ? days.has(d.getDate())
          : days.has(d.getDate()) || weekdays.has(d.getDay());
    if (!months.has(d.getMonth() + 1) || !dayOk) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (minutes.has(d.getMinutes())) return d.getTime();
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

// ---- snapshot -----------------------------------------------------------

const LIMIT_NAMES: Record<string, string> = {
  five_hour: '5-hour usage limit',
  seven_day: 'Weekly usage limit',
  seven_day_overage_included: 'Weekly usage limit',
  credit: 'Provider credit',
};

function limitMessage(limit: LimitState): string {
  if (limit.kind === 'credit') return 'The provider account has no credit left.';
  const name = LIMIT_NAMES[limit.kind] || 'Usage limit';
  if (limit.state === 'reached') return `${name} reached.`;
  const pct = limit.utilization !== null ? ` (${Math.round(limit.utilization * 100)}% used)` : '';
  return `Approaching the ${name.charAt(0).toLowerCase()}${name.slice(1)}${pct}.`;
}

function buildSnapshot(sessionId: string, state: SessionState | undefined, now: number): AgentActivitySnapshot {
  const relay = isRelayId(sessionId);
  const held = heldEfforts.get(sessionId) ?? null;
  const live = state && !state.offline;

  let limit: AgentActivityLimit | null = null;
  if (state?.limit && !(state.limit.resetsAtMs !== null && state.limit.resetsAtMs <= now)) {
    limit = {
      state: state.limit.state,
      kind: state.limit.kind,
      resetsAt: iso(state.limit.resetsAtMs),
      utilization: state.limit.utilization,
      message: limitMessage(state.limit),
    };
  }

  const background: AgentActivityBackgroundTask[] = [];
  const scheduled: AgentActivityScheduledItem[] = [];
  if (state && live) {
    for (const [id, t] of state.tasks) {
      background.push({ id, type: t.type, label: t.label, startedAt: iso(t.startedAtMs), status: 'running', ...(t.agentType ? { agentType: t.agentType } : {}) });
    }
    for (const [id, job] of state.crons) {
      if (job.maxAgeMs !== null && job.createdAtMs + job.maxAgeMs < now) continue;
      const first = job.nextFireAtMs;
      if (!job.recurring && first !== null && first + FIRED_GRACE_MS < now) continue;
      const at = first !== null && first > now ? first : nextCronTime(job.cron, now);
      if (!job.recurring && first === null && at === null) continue;
      scheduled.push({ id, type: 'cron', at: iso(at), schedule: job.cron || null, recurring: job.recurring, label: job.label });
    }
    if (state.wake && state.wake.atMs + FIRED_GRACE_MS > now) {
      scheduled.push({ id: state.wake.id, type: 'wakeup', at: iso(state.wake.atMs), schedule: null, recurring: false, label: state.wake.label });
    }
    scheduled.sort((a, b) => (a.at ?? '9').localeCompare(b.at ?? '9'));
  }

  const todos: AgentActivityTodos | null = state && state.todos.size > 0
    ? { items: [...state.todos].map(([id, t]) => ({ id, text: t.text, status: t.status })), updatedAt: iso(state.todosUpdatedMs) }
    : null;

  // A fast mode the agent can switch: it reports a state and no reason against it.
  const fastSwitchable = relay && Boolean(state?.fastState) && !state?.fastReason;
  const effort = relay ? (state?.effort ?? null) : held;
  return {
    sessionId,
    known: Boolean(state?.seeded),
    updatedAt: iso(state?.updatedMs ?? null),
    limit,
    background,
    scheduled,
    todos,
    effort,
    effortSource: effort === null ? null : relay ? 'agent' : 'held',
    fast: fastSwitchable ? state?.fastState === 'on' : null,
    ...(relay && state?.fastReason ? { fastUnavailableReason: state.fastReason } : {}),
    can: {
      stopBackground: relay,
      cancelScheduled: false,
      rewind: false,
      effort: true,
      fast: fastSwitchable,
    },
  };
}

// ---- viewers ------------------------------------------------------------

/** What this module needs of a chat-socket writer (the gateway's writer objects). */
export type AgentActivityWriter = { send(frame: unknown): void; ws?: { readyState?: number } | null };

/** Viewers per session. Every (re)subscribe hands in a fresh writer for the same socket. */
const watchers = new Map<string, Set<{ writer: AgentActivityWriter; provider: string }>>();
const SOCKET_OPEN = 1;

function activityFrame(provider: string, snapshot: AgentActivitySnapshot): AnyRecord {
  // The whole snapshot each time, never a diff. Same envelope as every other
  // normalized frame (id, timestamp, provider); it carries no text.
  return { kind: 'activity', id: `activity_${snapshot.sessionId}_${Date.now()}`, timestamp: new Date().toISOString(), provider, ...snapshot };
}

function sendToWatchers(sessionId: string, snapshot: AgentActivitySnapshot): void {
  const set = watchers.get(sessionId);
  if (!set) return;
  for (const w of set) {
    const raw = w.writer.ws;
    if (raw && typeof raw.readyState === 'number' && raw.readyState !== SOCKET_OPEN) { set.delete(w); continue; }
    try { w.writer.send(activityFrame(w.provider, snapshot)); } catch { /* writer race — pruned next time */ }
  }
  if (set.size === 0) watchers.delete(sessionId);
}

/**
 * Subscribe a chat-socket writer to a session's activity: it gets the current
 * snapshot now (when one is known) and an `activity` frame on every change.
 * One entry per socket. Consumers: the five engine channels, on subscribe and
 * on send.
 */
export function watchAgentActivity(sessionId: string, writer: AgentActivityWriter | null | undefined, provider: string): void {
  if (!sessionId || !writer || typeof writer.send !== 'function') return;
  let set = watchers.get(sessionId);
  if (!set) { set = new Set(); watchers.set(sessionId, set); }
  for (const w of set) {
    const closed = w.writer.ws && typeof w.writer.ws.readyState === 'number' && w.writer.ws.readyState !== SOCKET_OPEN;
    if (closed || w.writer === writer || (w.writer.ws && w.writer.ws === writer.ws)) set.delete(w);
  }
  set.add({ writer, provider });
  // Kinds without an event log have nothing to read first: what is held in
  // memory is all there is, so the snapshot is known from the first viewer on.
  if (!isRelayId(sessionId)) stateFor(sessionId).seeded = true;
  const snapshot = buildSnapshot(sessionId, sessions.get(sessionId), Date.now());
  if (snapshot.known) {
    try { writer.send(activityFrame(provider, snapshot)); } catch { /* writer race */ }
  }
}

/** Tell viewers and listeners when the snapshot really changed; `atMs` stamps the change. */
function publish(sessionId: string, state: SessionState, atMs: number | null): void {
  const snapshot = buildSnapshot(sessionId, state, Date.now());
  const { updatedAt: _ignored, ...comparable } = snapshot;
  const json = JSON.stringify(comparable);
  if (json === state.lastEmitted) return;
  state.lastEmitted = json;
  state.updatedMs = atMs ?? Date.now();
  snapshot.updatedAt = iso(state.updatedMs);
  sendToWatchers(sessionId, snapshot);
  for (const listener of listeners) {
    try { listener(sessionId, snapshot); } catch { /* a listener must not break the writer */ }
  }
}

/**
 * Rebuild a relay session's state from its whole raw event log (oldest first).
 * Consumers: sessions.service (history read) and rc.service (roster refresher).
 */
export function recordRelayActivity(sessionId: string, events: unknown[]): void {
  if (!sessionId || !Array.isArray(events)) return;
  const previous = sessions.get(sessionId);
  const next = newState();
  for (const e of events) applyRelayEvent(next, e);
  next.seeded = true;
  next.offline = previous?.offline ?? false;
  next.lastEmitted = previous?.lastEmitted ?? null;
  next.updatedMs = previous?.updatedMs ?? null;
  sessions.set(sessionId, next);
  const last = events.length > 0 ? eventTimeMs(events[events.length - 1] as AnyRecord) : null;
  publish(sessionId, next, last);
}

/**
 * Feed one raw live relay frame. Consumer: the relay engine's upstream handler
 * (rc-client.js), for every frame of a session it streams.
 */
export function observeRelayActivityEvent(sessionId: string, raw: unknown): void {
  if (!sessionId || !raw || typeof raw !== 'object') return;
  const state = stateFor(sessionId);
  // Any frame from the agent proves its process is up again.
  state.offline = false;
  applyRelayEvent(state, raw);
  if (state.seeded) publish(sessionId, state, eventTimeMs(raw as AnyRecord));
}

/**
 * The roster's view of whether the agent's process is up. Going offline ends
 * its background tasks and schedules for good (they live in the process).
 * Consumer: rc.service, after each roster refresh.
 */
export function noteAgentConnection(sessionId: string, connected: boolean): void {
  const state = sessions.get(sessionId);
  if (!state || state.offline === !connected) return;
  state.offline = !connected;
  if (!connected) {
    state.tasks.clear();
    state.taskMeta.clear();
    state.crons.clear();
    state.wake = null;
  }
  if (state.seeded) publish(sessionId, state, null);
}

/**
 * The current list of an agent kind without an event log (Codex plan, OpenCode
 * todowrite, Kimi todo). `items` null or all-empty clears it. Consumers: the
 * cx / oc / km engines.
 */
export function recordAgentTodos(sessionId: string, items: Array<{ text: string; status: string }> | null): void {
  if (!sessionId) return;
  const state = stateFor(sessionId);
  state.seeded = true;
  state.todos.clear();
  (items ?? []).forEach((item, i) => {
    const status = todoStatus(item?.status === 'inProgress' ? 'in_progress' : item?.status);
    if (status && str(item?.text).trim()) state.todos.set(String(i + 1), { text: clip(item.text, LABEL_MAX), status });
  });
  state.todosUpdatedMs = state.todos.size > 0 ? Date.now() : null;
  publish(sessionId, state, null);
}

/**
 * A limit an engine learned from its harness's error (Vibe: provider out of
 * credit), or null once a turn succeeds again. Consumer: the vb engine.
 */
export function recordAgentLimit(sessionId: string, limit: { kind: string; resetsAt?: number | null } | null): void {
  if (!sessionId) return;
  const state = stateFor(sessionId);
  if (!limit && !state.limit) return;
  state.seeded = true;
  state.limit = limit ? { state: 'reached', kind: limit.kind, resetsAtMs: limit.resetsAt ?? null, utilization: null } : null;
  publish(sessionId, state, null);
}

/**
 * Hold an effort pick for a kind that takes effort per turn ('' / 'default'
 * drops it). Consumers: the providers routes (POST active-model) and the
 * per-turn channels, which read it back with getHeldEffort on every send.
 */
export function setHeldEffort(sessionId: string, effort: string | null): void {
  if (!sessionId) return;
  const value = (effort ?? '').trim();
  if (!value || value === 'default') heldEfforts.delete(sessionId);
  else heldEfforts.set(sessionId, value);
  const state = stateFor(sessionId);
  state.seeded = true;
  publish(sessionId, state, null);
}

/** The effort held for a per-turn kind, or null. Consumer: the providers activity service. */
export function getHeldEffort(sessionId: string): string | null {
  return heldEfforts.get(sessionId) ?? null;
}

/**
 * The effort a per-turn kind sends with this turn: the composer's pick when it
 * made one (which also becomes the held value), else the held value.
 * Consumers: the oc / cx / km / vb channels, on every send.
 */
export function resolveTurnEffort(sessionId: string, picked: string | null | undefined): string | undefined {
  const value = typeof picked === 'string' ? picked.trim() : '';
  if (value) {
    if (heldEfforts.get(sessionId) !== value) setHeldEffort(sessionId, value);
    return value;
  }
  return heldEfforts.get(sessionId);
}

/**
 * Write what a relay agent just accepted (effort / fast mode) without waiting
 * for its next `init` event to say so. Consumer: the providers activity service.
 */
export function noteRelayFlags(sessionId: string, flags: { effort?: string | null; fast?: boolean }): void {
  const state = sessions.get(sessionId);
  if (!state) return;
  if ('effort' in flags && flags.effort) state.effort = flags.effort;
  if (typeof flags.fast === 'boolean') state.fastState = flags.fast ? 'on' : 'off';
  if (state.seeded) publish(sessionId, state, null);
}

/**
 * The snapshot of any session id; unknown sessions answer the empty snapshot
 * with `known: false`. Consumers: the providers activity route, the engines'
 * subscribe replay.
 */
export function getAgentActivity(sessionId: string): AgentActivitySnapshot {
  const state = sessions.get(sessionId);
  if (state) state.touchedAt = Date.now();
  return buildSnapshot(sessionId, state, Date.now());
}

/** The roster's share of the snapshot. Consumer: projects routes (/agent-status). */
export function getAgentActivitySummary(sessionId: string): AgentActivitySummary {
  const snapshot = buildSnapshot(sessionId, sessions.get(sessionId), Date.now());
  const times = snapshot.scheduled.map((s) => s.at).filter((at): at is string => Boolean(at)).sort();
  return {
    limit: snapshot.limit ? { state: snapshot.limit.state, resetsAt: snapshot.limit.resetsAt } : null,
    background: snapshot.background.length,
    nextWakeAt: times[0] ?? null,
    effort: snapshot.effort,
  };
}

/** True when a running background task with this id is listed. Consumer: the stop route. */
export function hasBackgroundTask(sessionId: string, taskId: string): boolean {
  const state = sessions.get(sessionId);
  return Boolean(state && !state.offline && state.tasks.has(taskId));
}

/**
 * Be told whenever a session's snapshot changes. Returns the unsubscribe.
 * Consumers: the engines, which fan the snapshot out as an `activity` frame.
 */
export function onAgentActivityChange(listener: (sessionId: string, snapshot: AgentActivitySnapshot) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test hook: drop all state and listeners. */
export function resetAgentActivity(): void {
  sessions.clear();
  heldEfforts.clear();
  listeners.clear();
  watchers.clear();
}
