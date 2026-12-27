// Context-token figure per live agent session, kept in memory so the roster
// poll (/api/projects/agent-status) can carry it. Clients used to read it with
// one history request per agent (42 requests for a list of 42 agents).
//
// The figure is the one history reports as `context.usedTokens`: the context
// position recorded by the newest assistant message of the CURRENT conversation
// (input + cache creation + cache read + output tokens). Entries are keyed by
// session id, so a rotated leaf never inherits its predecessor's number, and a
// /clear drops the figure to 0 until the next answer.
//
// Three writers:
//   1. live relay frames (observeAgentEvent) — immediate, while this server
//      holds an upstream for the session;
//   2. any history read the server does anyway (recordAgentTokenUsage);
//   3. the background refresher (scheduleAgentTokenRefresh), called after each
//      roster refresh: seeds unknown sessions and re-reads a session whose
//      roster activity stamp moved. Bounded concurrency, never awaited by a
//      request.
//
// This module holds no I/O and imports nothing: how to read a session's figure
// is registered by the roster service (registerAgentTokenLoader), which keeps
// it free of import cycles with the relay engine that feeds it frames.

export type AgentTokenUsage = {
  /** Context tokens in use; null = not known (yet, or this agent kind does not report it). */
  usedTokens: number | null;
  /** Context window size in tokens; null when the agent kind does not expose one. */
  contextWindow: number | null;
};

/** Reads one session's current figure from its source of truth. null = unknown. */
export type AgentTokenLoader = (sessionId: string) => Promise<AgentTokenUsage | null>;

type Entry = AgentTokenUsage & {
  /** Roster activity stamp (lastEventAt) the last background read was started for. */
  marker: string | null;
  /** When the last background read finished (ms), 0 = never. */
  checkedAt: number;
  /** When a live frame or history read last wrote the figure (ms), 0 = never. */
  observedAt: number;
  failures: number;
  /** Last time the session was seen in a roster (ms) — drives pruning. */
  seenAt: number;
};

/** Roster facts the refresher needs. */
export type AgentTokenRosterRow = {
  id: string;
  lastEventAt?: string;
  connected?: boolean;
};

type AnyRecord = Record<string, unknown>;

const entries = new Map<string, Entry>();
const loaders: Array<{ prefixes: string[]; load: AgentTokenLoader }> = [];
const queue: string[] = [];
/** Sessions waiting for a read or being read right now. */
const queued = new Set<string>();
let active = 0;

/** Re-read a session whose activity stamp keeps moving at most this often. */
const RECHECK_MIN_MS = 8_000;
/** A figure written by a live frame covers roster activity up to this much later. */
const OBSERVED_COVERS_MS = 5_000;
const FAILURE_BACKOFF_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 10 * 60_000;
/** Forget sessions absent from every roster for this long. */
const PRUNE_AFTER_MS = 30 * 60_000;

function concurrency(): number {
  const raw = Number.parseInt(process.env.AGENT_TOKEN_REFRESH_CONCURRENCY || '', 10);
  return Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 8) : 2;
}

/** The claude context window this deployment reports (same env history uses). */
export function claudeContextWindow(): number {
  return Number.parseInt(process.env.CONTEXT_WINDOW || '', 10) || 200_000;
}

function entryFor(sessionId: string): Entry {
  let entry = entries.get(sessionId);
  if (!entry) {
    entry = { usedTokens: null, contextWindow: null, marker: null, checkedAt: 0, observedAt: 0, failures: 0, seenAt: Date.now() };
    entries.set(sessionId, entry);
  }
  return entry;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Context tokens recorded in one raw claude event's usage, or null when it carries none. */
function claudeEventTokens(raw: unknown): number | null {
  const r = raw as AnyRecord | null;
  if (!r || typeof r !== 'object') return null;
  // A subagent's own messages carry the SUBAGENT's context, not the agent's.
  if (r.parent_tool_use_id) return null;
  const u = (r.message as AnyRecord | undefined)?.usage as AnyRecord | undefined;
  if (!u || typeof u.input_tokens !== 'number') return null;
  const total = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens) + num(u.output_tokens);
  return total > 0 ? total : null;
}

/**
 * Context usage of a claude relay transcript (raw events, oldest first): the
 * newest main-thread usage after the newest `conversation_reset`. A conversation
 * cleared and not yet answered reads 0. null = no usage recorded at all.
 * Consumers: history (sessions.service) and the relay loader (rc.service), so
 * the roster and history always agree.
 */
export function deriveRelayContextUsage(events: unknown[]): { usedTokens: number; windowTokens: number } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as AnyRecord | null;
    if (e && typeof e === 'object' && e.type === 'conversation_reset') {
      return { usedTokens: 0, windowTokens: claudeContextWindow() };
    }
    const tokens = claudeEventTokens(e);
    if (tokens !== null) return { usedTokens: tokens, windowTokens: claudeContextWindow() };
  }
  return null;
}

/**
 * Context usage of an OpenCode session (message rows as `opencode serve` returns
 * them): the newest assistant row's token total. The window is model-specific
 * and not reported, so it stays null. Consumer: rc.service's ocs_ loader.
 */
export function deriveOpenCodeContextUsage(rows: unknown[]): AgentTokenUsage | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i] as AnyRecord | null;
    const info = (row?.info ?? row) as AnyRecord | undefined;
    if (!info || info.role !== 'assistant') continue;
    const t = info.tokens as AnyRecord | undefined;
    if (!t || typeof t !== 'object') continue;
    const cache = (t.cache ?? {}) as AnyRecord;
    const total = num(t.total) || num(t.input) + num(t.output) + num(t.reasoning) + num(cache.read) + num(cache.write);
    if (total > 0) return { usedTokens: total, contextWindow: null };
  }
  return null;
}

/**
 * Write a figure learned outside the refresher (a history read, a live frame).
 * Consumers: sessions.service (history), observeAgentEvent below.
 */
export function recordAgentTokenUsage(sessionId: string, usage: AgentTokenUsage): void {
  if (!sessionId) return;
  const entry = entryFor(sessionId);
  entry.usedTokens = usage.usedTokens;
  if (usage.contextWindow !== null) entry.contextWindow = usage.contextWindow;
  entry.observedAt = Date.now();
}

/**
 * Feed one raw live relay frame. A usage-bearing main-thread message moves the
 * figure at once; a `conversation_reset` (/clear) zeroes it. Everything else is
 * ignored. Consumer: the relay engine's upstream handler (rc-client.js).
 */
export function observeAgentEvent(sessionId: string, raw: unknown): void {
  if (!sessionId || !raw || typeof raw !== 'object') return;
  if ((raw as AnyRecord).type === 'conversation_reset') {
    recordAgentTokenUsage(sessionId, { usedTokens: 0, contextWindow: claudeContextWindow() });
    return;
  }
  const tokens = claudeEventTokens(raw);
  if (tokens !== null) recordAgentTokenUsage(sessionId, { usedTokens: tokens, contextWindow: claudeContextWindow() });
}

/**
 * What the roster reports for a session. Both keys are always present; null
 * means "not known". Consumer: projects routes (/agent-status, /api/projects).
 */
export function getAgentTokenUsage(sessionId: string): AgentTokenUsage {
  const entry = entries.get(sessionId);
  return { usedTokens: entry?.usedTokens ?? null, contextWindow: entry?.contextWindow ?? null };
}

/**
 * Register how sessions whose id starts with one of `prefixes` are read.
 * Kinds with no loader stay null. Consumer: rc.service (wiring), tests.
 */
export function registerAgentTokenLoader(prefixes: string[], load: AgentTokenLoader): void {
  loaders.push({ prefixes, load });
}

function loaderFor(sessionId: string): AgentTokenLoader | null {
  return loaders.find((l) => l.prefixes.some((p) => sessionId.startsWith(p)))?.load ?? null;
}

function pump(): void {
  while (active < concurrency() && queue.length > 0) {
    const sessionId = queue.shift() as string;
    const load = loaderFor(sessionId);
    const entry = entries.get(sessionId);
    if (!load || !entry) {
      queued.delete(sessionId);
      continue;
    }
    active += 1;
    const startedAt = Date.now();
    load(sessionId)
      .then((usage) => {
        // A live frame that landed while this read ran is newer than the read.
        if (usage && entry.observedAt <= startedAt) {
          entry.usedTokens = usage.usedTokens;
          if (usage.contextWindow !== null) entry.contextWindow = usage.contextWindow;
        }
        entry.failures = 0;
      })
      .catch(() => {
        entry.failures += 1;
      })
      .finally(() => {
        entry.checkedAt = Date.now();
        queued.delete(sessionId);
        active -= 1;
        pump();
      });
  }
}

/**
 * Called after every roster refresh with the sessions the roster shows. Queues a
 * background read for each session never read, and for each whose activity
 * stamp moved since its last read (throttled, with backoff after failures).
 * Returns at once. Consumer: rc.service (refreshRoster).
 */
export function scheduleAgentTokenRefresh(rows: AgentTokenRosterRow[]): void {
  const now = Date.now();
  const due: AgentTokenRosterRow[] = [];
  for (const row of rows) {
    if (!row.id || !loaderFor(row.id)) continue;
    const entry = entryFor(row.id);
    entry.seenAt = now;
    if (queued.has(row.id)) continue;
    const marker = row.lastEventAt || '';
    if (entry.checkedAt > 0 || entry.failures > 0) {
      if (entry.marker === marker && entry.failures === 0) continue;
      const wait = entry.failures > 0
        ? Math.min(FAILURE_BACKOFF_MS * 2 ** (entry.failures - 1), FAILURE_BACKOFF_MAX_MS)
        : RECHECK_MIN_MS;
      if (now - entry.checkedAt < wait) continue;
      // Activity this server streamed itself is already counted.
      const stamp = Date.parse(marker);
      if (entry.failures === 0 && entry.observedAt > 0 && Number.isFinite(stamp)
        && stamp <= entry.observedAt + OBSERVED_COVERS_MS) {
        entry.marker = marker;
        continue;
      }
    }
    entry.marker = marker;
    due.push(row);
  }
  // Agents that are online first: those are the rows a user is looking at.
  due.sort((a, b) => Number(Boolean(b.connected)) - Number(Boolean(a.connected)));
  for (const row of due) {
    queued.add(row.id);
    queue.push(row.id);
  }
  for (const [id, entry] of entries) {
    if (now - entry.seenAt > PRUNE_AFTER_MS && !queued.has(id)) entries.delete(id);
  }
  pump();
}

/** Tests only: drop every entry, loader and queued read. */
export function resetAgentTokenUsage(): void {
  entries.clear();
  loaders.length = 0;
  queue.length = 0;
  queued.clear();
  active = 0;
}
