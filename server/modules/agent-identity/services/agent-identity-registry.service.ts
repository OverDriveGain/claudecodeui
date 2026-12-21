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
//
// Publishers (see identity-tokens.service): the shared RC_IDENTITY_TOKEN is
// unrestricted. A SCOPED token (RC_IDENTITY_TOKENS[_FILE]) may only bind names
// matching its globs (else refused, never stored), and its binding is applied
// only to a session it has CLAIMED: a session is claimed by the first scoped
// publisher whose globs match the session's own relay title while it holds a
// fresh binding for it. The claim then sticks for the life of the process, so a
// later retitle ("Asking a question") keeps the binding, while a tenant can
// never rename or hijack a session whose title never matched its globs — e.g.
// bind another tenant's session under its own prefix to expose it to its users.
// Bindings are stored per (session, publisher), so a squatter's binding cannot
// displace the rightful publisher's; a shared-token binding outranks scoped ones.
// Claims are in memory: after a restart a scoped binding re-applies once the
// session's title matches the publisher's globs again.

import { publisherAllowsName } from '@/modules/agent-identity/services/identity-tokens.service.js';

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
  /** Who published it: null = the unrestricted shared token, else the scoped token's label. */
  publisher: string | null;
};

/**
 * Outcome of a publish. `claimed` = the binding is eligible to apply (shared
 * token, or a scoped publisher that holds the session's claim); false = stored
 * but waiting for the session's relay title to match the publisher's globs.
 * Consumer: agent-identity routes (POST status + body).
 */
export type AgentIdentityRecordResult =
  | { ok: true; claimed: boolean }
  | { ok: false; reason: 'name_out_of_scope' | 'session_claimed'; error: string };

// sessionKey → (publisherKey → binding). publisherKey '' = shared token.
const bindings = new Map<string, Map<string, AgentIdentityBinding>>();
// sessionKey → scoped publisher label that claimed the session (insertion order = age).
const claims = new Map<string, string>();
let bindingCount = 0;

const publisherKey = (publisher: string | null): string => publisher ?? '';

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
  for (const [key, perPublisher] of bindings) {
    for (const [pub, binding] of perPublisher) {
      if (!isFresh(binding, now)) {
        perPublisher.delete(pub);
        bindingCount -= 1;
      }
    }
    if (perPublisher.size === 0) bindings.delete(key);
  }
}

/** Drop the globally oldest binding (cap enforcement; only reached by a misbehaving publisher). */
function evictOldest(): void {
  let oldest: { key: string; pub: string; at: number } | null = null;
  for (const [key, perPublisher] of bindings) {
    for (const [pub, binding] of perPublisher) {
      if (!oldest || binding.receivedAt < oldest.at) oldest = { key, pub, at: binding.receivedAt };
    }
  }
  if (!oldest) return;
  const perPublisher = bindings.get(oldest.key);
  perPublisher?.delete(oldest.pub);
  if (perPublisher && perPublisher.size === 0) bindings.delete(oldest.key);
  bindingCount -= 1;
}

function rememberClaim(key: string, publisher: string): void {
  claims.set(key, publisher);
  while (claims.size > MAX_BINDINGS) {
    const first = claims.keys().next().value;
    if (first === undefined) break;
    claims.delete(first);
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
      publisher: null,
    },
  };
}

/**
 * Store (or refresh) `publisher`'s binding for a relay session (null = the
 * shared unrestricted token). A scoped publisher is refused — nothing stored —
 * when the name is outside its globs or another scoped publisher holds the
 * session's claim. A later binding from the same publisher replaces its earlier
 * one (an agent can be renamed). Consumer: agent-identity routes (POST).
 */
export function recordAgentIdentity(
  binding: AgentIdentityBinding,
  publisher: string | null,
): AgentIdentityRecordResult {
  const key = sessionKey(binding.sessionId);
  if (publisher !== null) {
    if (!publisherAllowsName(publisher, binding.name)) {
      return { ok: false, reason: 'name_out_of_scope', error: `this token may not bind the name "${binding.name}"` };
    }
    const claimant = claims.get(key);
    if (claimant !== undefined && claimant !== publisher) {
      return { ok: false, reason: 'session_claimed', error: 'this session is claimed by another publisher' };
    }
  }
  pruneExpired(binding.receivedAt);
  let perPublisher = bindings.get(key);
  if (!perPublisher) {
    perPublisher = new Map();
    bindings.set(key, perPublisher);
  }
  const pub = publisherKey(publisher);
  if (!perPublisher.has(pub)) bindingCount += 1;
  perPublisher.set(pub, { ...binding, publisher });
  while (bindingCount > MAX_BINDINGS) evictOldest();
  return { ok: true, claimed: publisher === null || claims.get(key) === publisher };
}

/**
 * The binding in effect for a relay session id (either id form), or null:
 * a fresh shared-token binding first; else the fresh binding of the scoped
 * publisher that holds the session's claim (name still within its globs).
 * `relayTitle` (the session's current relay title) lets an unclaimed session be
 * claimed now by a publisher whose globs match it; omit it for a read-only look.
 * Consumer: rc.service — names a relay session by its binding before capture
 * policy, per-user filters and dedup.
 */
export function getAgentIdentity(
  sessionId: string,
  relayTitle?: string,
  now = Date.now(),
): AgentIdentityBinding | null {
  if (!sessionId) return null;
  const key = sessionKey(sessionId);
  const perPublisher = bindings.get(key);
  if (!perPublisher) return null;
  const shared = perPublisher.get('');
  if (shared && isFresh(shared, now)) return shared;
  let claimant = claims.get(key);
  if (claimant === undefined && relayTitle) {
    const title = cleanName(relayTitle);
    const candidates = [...perPublisher.values()]
      .filter((b) => b.publisher !== null && isFresh(b, now))
      .sort((a, b) => b.receivedAt - a.receivedAt);
    for (const candidate of candidates) {
      const pub = candidate.publisher as string;
      if (publisherAllowsName(pub, title) && publisherAllowsName(pub, candidate.name)) {
        rememberClaim(key, pub);
        claimant = pub;
        break;
      }
    }
  }
  if (claimant === undefined) return null;
  const binding = perPublisher.get(claimant);
  return binding && isFresh(binding, now) && publisherAllowsName(claimant, binding.name) ? binding : null;
}

/**
 * Every fresh binding, newest first — all of them when `publisher` is
 * undefined (shared-token view), else only that publisher's own (null = the
 * shared token's). Consumer: agent-identity routes (GET, the publisher's
 * verification view).
 */
export function listAgentIdentities(publisher?: string | null, now = Date.now()): AgentIdentityBinding[] {
  pruneExpired(now);
  const all: AgentIdentityBinding[] = [];
  for (const perPublisher of bindings.values()) all.push(...perPublisher.values());
  return all
    .filter((b) => publisher === undefined || b.publisher === publisher)
    .sort((a, b) => b.receivedAt - a.receivedAt);
}

/**
 * Whether this binding is the one in effect for its session right now (read
 * only — never creates a claim). Consumer: agent-identity routes (GET `applied`).
 */
export function isAgentIdentityApplied(binding: AgentIdentityBinding, now = Date.now()): boolean {
  return getAgentIdentity(binding.sessionId, undefined, now) === binding;
}

/** Drop every binding and claim. Consumer: tests only (module-level state between cases). */
export function clearAgentIdentities(): void {
  bindings.clear();
  claims.clear();
  bindingCount = 0;
}
