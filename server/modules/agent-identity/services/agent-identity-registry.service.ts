// Agent identity registry — an external publisher's statement "relay session X
// IS the agent named N".
//
// Why: a live claude agent is otherwise identified by its relay session TITLE,
// which Claude Code rewrites on its own ("Asking a question" while a question
// card is pending, auto-summaries), and dead sessions keep stale titles. A
// supervisor that knows which process is the agent can publish the binding
// here; while it is fresh, rc.service names that session by the binding, not
// by its title. No binding => exactly the old title behaviour.
//
// Trust: a binding is only ever APPLIED to a session id that already appears in
// this server's own relay listing (rc.service does the override over relay rows
// only), so a publisher cannot conjure sessions — it can only name ones this
// deployment's own accounts already see. Entries are in-memory with a TTL;
// publishers refresh every ~60s, so a restart heals within a minute.

/** How long a binding stays authoritative without a refresh (publishers refresh every ~60s). */
const DEFAULT_TTL_MS = 5 * 60_000;
/** Hard cap on stored bindings so a misbehaving publisher can't grow memory unbounded. */
const MAX_BINDINGS = 5000;
const MAX_NAME_LENGTH = 200;
const MAX_ID_LENGTH = 200;

/**
 * One fresh publisher statement. `sessionId` is stored as published; lookups
 * match on the id SUFFIX because relay ids come in `cse_…` and `session_…`
 * forms that share it.
 */
export type AgentIdentityBinding = {
  name: string;
  sessionId: string;
  localSessionId: string | null;
  pid: number | null;
  host: string | null;
  user: string | null;
  cwd: string | null;
  /** Publisher's own clock (epoch seconds) — informational only; freshness uses receivedAt. */
  publishedAt: number | null;
  /** This server's clock (epoch ms) when the binding was last received. */
  receivedAt: number;
};

const bindings = new Map<string, AgentIdentityBinding>();

function ttlMs(): number {
  const raw = Number.parseInt(process.env.RC_IDENTITY_TTL_MS || '', 10);
  return Number.isFinite(raw) && raw >= 10_000 ? raw : DEFAULT_TTL_MS;
}

/** `cse_X` / `session_X` → `X` (the part both relay id forms share). */
function sessionKey(sessionId: string): string {
  return sessionId.replace(/^(?:cse_|session_)/, '');
}

/** Same normalisation the roster applies to titles: drop a slash-launch prefix, trim. */
function cleanName(name: string): string {
  return name.replace(/^\/+\s*/, '').trim();
}

function optionalString(value: unknown, max = 1024): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function isFresh(binding: AgentIdentityBinding, now: number): boolean {
  return now - binding.receivedAt < ttlMs();
}

function pruneExpired(now: number): void {
  for (const [key, binding] of bindings) {
    if (!isFresh(binding, now)) bindings.delete(key);
  }
}

/**
 * Validate a publisher POST body into a binding. Requires a non-empty `name`
 * and `session_id` (relay id, `cse_…`/`session_…`); every other field is
 * optional metadata. Returns a human-readable error instead of throwing.
 * Consumer: agent-identity routes (POST /api/agent-identity).
 */
export function parseAgentIdentityPayload(
  body: unknown,
  now = Date.now(),
): { ok: true; binding: AgentIdentityBinding } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const raw = body as Record<string, unknown>;
  const name = typeof raw.name === 'string' ? cleanName(raw.name) : '';
  if (!name) return { ok: false, error: 'name is required' };
  if (name.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, error: 'name is too long or contains control characters' };
  }
  const sessionId = typeof raw.session_id === 'string' ? raw.session_id.trim() : '';
  if (!/^(?:cse_|session_)[A-Za-z0-9_-]+$/.test(sessionId) || sessionId.length > MAX_ID_LENGTH) {
    return { ok: false, error: 'session_id must be a relay session id (cse_… or session_…)' };
  }
  const pid = typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null;
  const publishedAt = typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : null;
  return {
    ok: true,
    binding: {
      name,
      sessionId,
      localSessionId: optionalString(raw.local_session_id, MAX_ID_LENGTH),
      pid,
      host: optionalString(raw.host, 255),
      user: optionalString(raw.user, 64),
      cwd: optionalString(raw.cwd),
      publishedAt,
      receivedAt: now,
    },
  };
}

/**
 * Store (or refresh) a binding, keyed by relay session id. A later binding for
 * the same session replaces the earlier one (an agent can be renamed by its
 * publisher). Consumer: agent-identity routes.
 */
export function recordAgentIdentity(binding: AgentIdentityBinding): void {
  pruneExpired(binding.receivedAt);
  const key = sessionKey(binding.sessionId);
  bindings.delete(key); // re-insert so Map order tracks recency for the cap below
  bindings.set(key, binding);
  while (bindings.size > MAX_BINDINGS) {
    const oldest = bindings.keys().next().value;
    if (oldest === undefined) break;
    bindings.delete(oldest);
  }
}

/**
 * The fresh binding for a relay session id (either id form), or null. Consumer:
 * rc.service — names a relay session by its binding before capture policy,
 * per-user filters and dedup.
 */
export function getAgentIdentity(sessionId: string, now = Date.now()): AgentIdentityBinding | null {
  if (!sessionId) return null;
  const binding = bindings.get(sessionKey(sessionId));
  return binding && isFresh(binding, now) ? binding : null;
}

/**
 * Every fresh binding, newest first. Consumer: agent-identity routes (GET, the
 * publisher's verification view).
 */
export function listAgentIdentities(now = Date.now()): AgentIdentityBinding[] {
  pruneExpired(now);
  return [...bindings.values()].sort((a, b) => b.receivedAt - a.receivedAt);
}

/** Drop every binding. Consumer: tests only (module-level state between cases). */
export function clearAgentIdentities(): void {
  bindings.clear();
}
