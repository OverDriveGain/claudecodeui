// rc.service.ts — app-facing wrapper around the remote-control engine.
//
// The engine (server/remote-control/rc-client.js) knows HOW to talk to Anthropic's
// CCR v2 relay. This service is the thin layer the rest of the app calls: it adds
// brief caching (so the sidebar refresh doesn't hammer the API), never-throws error
// handling (the view degrades to empty instead of crashing), the operator-only
// capture policy, and the `remote:<sessionId>` virtual-project id helpers.

// rc-client.js is plain ESM (allowJs build) — imported as untyped.
import {
  isRemoteControlConfigured,
  listAgents,
  getSessionCwd,
  hasMultipleAccounts,
  getAccountErrors,
  getSessionEventsCached,
} from '@/remote-control/rc-client.js';
// Live OpenCode agents (tenant-local `opencode serve` servers) merge into the
// same roster so capture policy, per-user filtering, and every GUI surface
// treat both harnesses identically.
import {
  listOcAgents,
  isOcSessionId,
  parseOcId,
  getOcSessionCwd,
  getOcAccountErrors,
  getOcSessionRows,
} from '@/remote-control/oc-client.js';
// Live Codex agents (tenant-local `codex app-server` servers) — third harness
// on the same roster, same policy surface.
import {
  listCxAgents,
  isCxSessionId,
  parseCxId,
  getCxSessionCwd,
  getCxAccountErrors,
} from '@/remote-control/cx-client.js';
// Live Kimi Code agents (tenant-local `kimi web` servers) — fourth harness.
import {
  listKmAgents,
  isKmSessionId,
  parseKmId,
  getKmSessionCwd,
  getKmAccountErrors,
} from '@/remote-control/km-client.js';
// Live Mistral Vibe agents (broker-owned `vibe-app-server`) — fifth harness.
import {
  listVbAgents,
  isVbSessionId,
  parseVbId,
  getVbSessionCwd,
  getVbAccountErrors,
} from '@/remote-control/vb-client.js';
// Live Google Antigravity agents (broker-owned `agy acp`) — sixth harness.
import {
  listAgAgents,
  isAgSessionId,
  parseAgId,
  getAgSessionCwd,
  getAgAccountErrors,
  getAgTokenUsage,
} from '@/remote-control/ag-client.js';
import { currentAgentAllow, currentAgentDeny } from '@/services/user-context.js';
import { resolveLocalSession, resolveLocalSessionCwd } from '@/services/local-sessions.js';
import { getAgentIdentity } from '@/modules/agent-identity/index.js';
import {
  claudeContextWindow,
  deriveOpenCodeContextUsage,
  deriveRelayContextUsage,
  registerAgentTokenLoader,
  scheduleAgentTokenRefresh,
} from '@/modules/agent-tokens/index.js';
import { noteAgentConnection, recordRelayActivity } from '@/modules/agent-activity/index.js';

// Paging the whole fleet is heavier than a single request. The roster itself
// changes slowly, but worker_status (the running dot) needs to feel live, and the
// /agent-status poll is served from this same cache — so keep it short enough that
// a working agent lights up within a few seconds, like claude.ai/code.
const LIST_TTL_MS = 5000;
const REMOTE_PREFIX = 'remote:';

export type RemoteAgent = {
  id: string; // cse_… / session_… — the live session id to drive
  title: string; // the agent's name (its session title)
  connected: boolean; // DRIVABLE: connected AND active (an archived session reports
  // connection_status=connected but 409s "not active" on send — so this is the
  // honest "can I talk to it" flag the GUI shows as the online dot)
  running: boolean; // worker_status==='running' — agent is mid-turn (sidebar dot)
  repo?: string | null; // stable identity across restarts (git repo)
  lastEventAt?: string; // recency — what the claude.ai "Recents" view orders by
  createdAt?: string;
  account?: string; // owning claude.ai account label — set only when >1 account
  // is configured (RC_ACCOUNTS), so single-account deployments stay unchanged.
  nameSource?: 'identity'; // set when `title` comes from a fresh agent-identity
  // binding (the publisher's name for this session) instead of the relay title.
};

// Suffixes (`cse_X`/`session_X` → `X`) of every session in the last successful
// relay listing, BEFORE capture policy. null = no listing fetched yet.
let listedRelaySuffixes: Set<string> | null = null;
const relaySuffix = (id: string): string => id.replace(/^(?:cse_|session_)/, '');

/**
 * Whether a relay session id (either form) was in this server's last relay
 * listing — i.e. whether an agent-identity binding for it is in effect. null
 * before the first listing. Consumer: agent-identity routes (publisher feedback).
 */
export function isRelaySessionListed(sessionId: string): boolean | null {
  return listedRelaySuffixes ? listedRelaySuffixes.has(relaySuffix(sessionId)) : null;
}

/** Shape one rc-client relay row into the roster record (title as the relay reports it). */
function mapRelayRow(s: Record<string, unknown>, multi: boolean): RemoteAgent & { active: boolean } {
  return {
    id: String(s.id ?? ''),
    title: String(s.title ?? 'agent').trim() || 'agent',
    connected: Boolean(s.connected),
    active: Boolean(s.active),
    running: Boolean(s.running),
    repo: s.repo ? String(s.repo) : null,
    lastEventAt: s.lastEventAt ? String(s.lastEventAt) : undefined,
    createdAt: s.createdAt ? String(s.createdAt) : undefined,
    account: multi && s.account ? String(s.account) : undefined,
  };
}

/** Drop the leading slash a slash-command launch leaves on a session title. */
function cleanAgentTitle(title: string): string {
  return title.replace(/^\/+\s*/, '').trim();
}

/** Stable virtual-project id for a connected agent. */
export function remoteProjectId(sessionId: string): string {
  return `${REMOTE_PREFIX}${sessionId}`;
}

/** True if a project/session id refers to a remote-control agent. */
export function isRemoteProjectId(projectId: string | null | undefined): boolean {
  return typeof projectId === 'string' && projectId.startsWith(REMOTE_PREFIX);
}

/** Extract the agent session id from a `remote:<sessionId>` project id. */
export function sessionIdFromProjectId(projectId: string): string {
  return projectId.startsWith(REMOTE_PREFIX) ? projectId.slice(REMOTE_PREFIX.length) : projectId;
}

/** Is the proxy usable on this host (operator OAuth present)? */
export function remoteControlEnabled(): boolean {
  try {
    return Boolean(isRemoteControlConfigured());
  } catch {
    return false;
  }
}

/**
 * Operator-only capture policy: which connected agents this deployment is allowed
 * to surface/drive. Configured ONLY via server env (deployment env file / systemd
 * unit) — there is no UI surface, so a CCUI user cannot widen it.
 *
 *   RC_AGENT_ALLOW  comma-separated glob patterns matched on the agent title
 *                   (case-insensitive, `*` = wildcard). UNSET → allow all.
 *                   If set → ONLY titles matching a pattern are shown.
 *   RC_AGENT_DENY   comma-separated globs always excluded (applied after allow).
 *                   Use to hide scratch / personal sessions.
 *
 * Read per-call, so a deployment changes policy with a restart — never at runtime
 * by the user.
 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}
function parsePatterns(raw: string | undefined): RegExp[] {
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean).map(globToRegExp);
}
function captureDenies(title: string): boolean {
  return parsePatterns(process.env.RC_AGENT_DENY).some((re) => re.test(title));
}
// Agents this server started itself for a flow (one broker per fresh session).
// They are part of the deployment's own work, so they pass the allow-list for
// as long as the flow lives; an explicit deny still wins.
const runtimeAllowedNames = new Set<string>();

/** Lets an agent this server just started pass the capture allow-list. Consumer: flows module (fresh flow sessions). */
export function allowAgentNameAtRuntime(name: string): void {
  if (name) runtimeAllowedNames.add(name.toLowerCase());
}

/** Takes back `allowAgentNameAtRuntime` once the agent is stopped. Consumer: flows module. */
export function revokeRuntimeAgentName(name: string): void {
  runtimeAllowedNames.delete(name.toLowerCase());
}

function captureAllows(title: string): boolean {
  const allow = parsePatterns(process.env.RC_AGENT_ALLOW);
  if (captureDenies(title)) return false;
  if (runtimeAllowedNames.has(title.toLowerCase())) return true;
  if (allow.length > 0 && !allow.some((re) => re.test(title))) return false;
  return true;
}

// Claude Code rewrites a session's relay title on its own (an auto-summary, or
// "Asking a question" while a question card is up) and puts the name back a few
// seconds later. The capture policy matches titles, so for those seconds a live
// agent failed the policy: it left the roster and a send to it was refused
// ("not allowed to drive this agent") although nothing about it had changed.
// A relay session whose title passed the policy keeps that name for
// TITLE_HOLD_MS after the title stops matching, as long as the session is still
// listed and its new title is not explicitly denied. A real rename to a name
// outside the policy therefore takes effect after the hold, not at once.
/** A non-negative integer from the environment (0 allowed = feature off), else the default. */
function envMs(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}
const TITLE_HOLD_MS = envMs('RC_TITLE_HOLD_MS', 10 * 60_000);
const passedTitles = new Map<string, { title: string; at: number; holding: boolean }>();

// The other way a live session went missing: a listing that answered fine but
// did not contain it. Relay sessions are never removed from the listing (ended
// ones stay, archived), so a row seen moments ago and absent now is a relay
// hiccup, not news. Such a row is carried over, as last seen, for
// ROW_GRACE_MS; after that the listing is believed.
const ROW_GRACE_MS = envMs('RC_ROW_GRACE_MS', 30_000);
type SeenRow = RemoteAgent & { active: boolean; boundAt?: number };
const seenRelayRows = new Map<string, { row: SeenRow; at: number; carried: boolean }>();

/** The name a relay session keeps while its current title fails the policy, or null. */
function heldTitle(sessionId: string, currentTitle: string, now: number): string | null {
  const passed = passedTitles.get(sessionId);
  if (!passed || now - passed.at >= TITLE_HOLD_MS || captureDenies(currentTitle)) return null;
  if (!passed.holding) {
    passed.holding = true;
    // Lengths only: a rewritten title can be a summary of the conversation.
    console.log('[rc] agent title changed; keeping its name', {
      sessionId, agent: passed.title, newTitleLength: currentTitle.length,
    });
  }
  return passed.title;
}

/**
 * Narrow the (already deployment-filtered) agent list to what the CURRENT user is
 * allowed to see — their per-user `agent_allow` patterns (carried via the request
 * context). null/empty = unrestricted (admin). Applied on every read, so it gates
 * the list AND — because isAgentCaptureAllowed derives from this list — drive,
 * subscribe, history, and file access for that user too. Matches the cleaned
 * title (what the list already exposes).
 */
function filterByUser(agents: RemoteAgent[]): RemoteAgent[] {
  const allow = currentAgentAllow();
  const deny = currentAgentDeny();
  const hasAllow = Boolean(allow && allow.length > 0);
  const hasDeny = Boolean(deny && deny.length > 0);
  if (!hasAllow && !hasDeny) return agents;
  let out = agents;
  if (hasAllow) {
    const res = (allow as string[]).map(globToRegExp);
    out = out.filter((a) => res.some((re) => re.test(a.title)));
  }
  // Deny last, and independent of the allow-list: an account_owner (allow = null)
  // with an agent_deny is still blocked. Because isAgentCaptureAllowed derives
  // from this list, a blocked agent is unreachable for drive/subscribe/history/
  // files too — not merely absent from the sidebar.
  if (hasDeny) {
    const res = (deny as string[]).map(globToRegExp);
    out = out.filter((a) => !res.some((re) => re.test(a.title)));
  }
  return out;
}

// `value` is the collapsed one-leaf-per-agent list the GUI shows; `sessions` is the
// UNCOLLAPSED capture-filtered list (every session of every visible agent, cleaned
// titles). The visibility gate checks `sessions`: an agent restart rotates its leaf
// to a new session id, and a conversation/files view still open on the OLD id must
// keep working (files browse, history, drive) — the policy is per-agent, not
// per-session. Gating on the collapsed list silently 404'd/black-holed those views.
let agentCache: { at: number; value: RemoteAgent[]; sessions: RemoteAgent[] } | null = null;

/**
 * List the operator's agents — every `claude --remote-control` session, online and
 * offline — SUBJECT TO the capture policy, sorted online-first. Cached briefly;
 * returns [] (never throws) on error, serving the last good list if the API is
 * momentarily down.
 */
export async function listRemoteAgents({ force = false } = {}): Promise<RemoteAgent[]> {
  const now = Date.now();
  if (!force && agentCache && now - agentCache.at < LIST_TTL_MS) return filterByUser(agentCache.value);
  // One refresh at a time, shared by every caller. Each caller used to start its
  // own relay fetch; a client reconnecting fired several at once and the relay
  // left one unanswered, so whoever awaited that one (a chat.send, three times
  // over) sat for minutes.
  // A forced read must reflect the present: let a refresh already under way
  // finish, then run its own.
  if (force && rosterRefresh) await rosterRefresh.promise;
  if (!rosterRefresh) {
    const run: RosterRefresh = {
      startedAt: Date.now(),
      promise: refreshRoster(Date.now()).catch(() => undefined).finally(() => {
        if (rosterRefresh === run) rosterRefresh = null;
      }),
    };
    rosterRefresh = run;
  }
  const refresh = rosterRefresh;
  if (force || !agentCache) {
    await refresh.promise;
  } else {
    // A roster we already have beats waiting: give the refresh a short head start
    // (counted from when it began, so a stuck one costs a caller chain nothing
    // more) and otherwise answer from the last good list while it finishes.
    const budget = ROSTER_WAIT_MS - (Date.now() - refresh.startedAt);
    if (budget > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        refresh.promise,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, budget); }),
      ]);
      clearTimeout(timer);
    }
  }
  return filterByUser(agentCache?.value ?? []);
}

type RosterRefresh = { startedAt: number; promise: Promise<void> };
let rosterRefresh: RosterRefresh | null = null;
/** Longest a caller holding a (stale) roster waits for a refresh in flight. */
const ROSTER_WAIT_MS = 1500;

/** Rebuild agentCache from the local registries and the relay. Keeps the last good list on failure. */
async function refreshRoster(now: number): Promise<void> {
  // OpenCode/Codex agents (local registrations) join the roster regardless of
  // whether the claude relay is configured — any harness alone is a valid
  // deployment.
  type LocalRow = { id?: string; title: string; connected?: boolean; active?: boolean; running?: boolean; repo?: string | null; lastEventAt?: string; createdAt?: string };
  const mapLocal = (rows: LocalRow[]): Array<RemoteAgent & { active: boolean }> =>
    rows
      .filter((a) => a.id && captureAllows(cleanAgentTitle(a.title)))
      .map((a) => ({
        id: a.id as string,
        title: cleanAgentTitle(a.title) || a.title,
        connected: Boolean(a.connected && a.active),
        active: Boolean(a.active),
        running: Boolean(a.running),
        repo: a.repo ?? null,
        lastEventAt: a.lastEventAt,
        createdAt: a.createdAt,
      }));
  let ocValue: Array<RemoteAgent & { active: boolean }> = [];
  try {
    ocValue = mapLocal(await listOcAgents());
  } catch { /* registry unreadable → skip harness */ }
  try {
    ocValue = ocValue.concat(mapLocal(await listCxAgents()));
  } catch { /* registry unreadable → skip harness */ }
  try {
    ocValue = ocValue.concat(mapLocal(await listKmAgents()));
  } catch { /* registry unreadable → skip harness */ }
  try {
    ocValue = ocValue.concat(mapLocal(await listVbAgents()));
  } catch { /* registry unreadable → skip harness */ }
  try {
    ocValue = ocValue.concat(mapLocal(await listAgAgents()));
  } catch { /* registry unreadable → skip harness */ }
  if (!remoteControlEnabled()) {
    agentCache = { at: now, value: ocValue, sessions: ocValue };
    refreshTokenFigures(ocValue);
    return;
  }
  try {
    const raw = await listAgents();
    // Only expose the account label when the deployment actually runs >1 account —
    // keeps single-account deployments visually and behaviourally identical.
    const multi = hasMultipleAccounts();
    type Mapped = RemoteAgent & { active: boolean; boundAt?: number };
    const rows: Array<Record<string, unknown>> = Array.isArray(raw) ? raw : [];
    listedRelaySuffixes = new Set(rows.map((s) => relaySuffix(String(s.id ?? ''))).filter(Boolean));
    const mapped: Mapped[] = rows
      .map((s: Record<string, unknown>) => {
        // Agent identity registry: a fresh binding names this session, whatever
        // its relay title says right now ("Asking a question", auto-summary…).
        // Applied BEFORE capture policy, per-user filters and dedup, so every
        // consumer of the roster sees one consistent name. Only rows from this
        // server's own relay listing get here, so a binding for an unknown
        // session id is never applied.
        const identity = getAgentIdentity(String(s.id ?? ''), String(s.title ?? ''));
        return {
          ...mapRelayRow(s, multi),
          ...(identity ? { title: identity.name, nameSource: 'identity' as const, boundAt: identity.receivedAt } : {}),
        };
      })
      // Capture policy matches the agent NAME, so test the cleaned title — a
      // slash-launched session ("/environment") must still match the "environment"
      // allow pattern, otherwise the live session is filtered out and only dead
      // older sessions remain.
      .flatMap((s): Mapped[] => {
        if (!s.id) return [];
        const clean = cleanAgentTitle(s.title);
        if (captureAllows(clean)) {
          // Only a name the relay title itself earned is held. A name given by an
          // identity binding ends with the binding: its publisher moved it on.
          if (s.boundAt === undefined) passedTitles.set(s.id, { title: s.title, at: now, holding: false });
          return [s];
        }
        const held = heldTitle(s.id, clean, now);
        return held ? [{ ...s, title: held }] : [];
      });
    for (const [id, passed] of passedTitles) {
      if (now - passed.at >= TITLE_HOLD_MS) passedTitles.delete(id);
    }
    // Rows the policy showed a moment ago that this listing left out entirely.
    const listedIds = new Set(rows.map((s) => String(s.id ?? '')));
    const shownIds = new Set(mapped.map((s) => s.id));
    for (const s of mapped) seenRelayRows.set(s.id, { row: s, at: now, carried: false });
    for (const [id, seen] of seenRelayRows) {
      if (listedIds.has(id) || now - seen.at >= ROW_GRACE_MS) {
        if (!shownIds.has(id)) seenRelayRows.delete(id);
        continue;
      }
      if (!seen.carried) {
        seen.carried = true;
        console.log('[rc] relay listing omitted a session seen moments ago; keeping it', {
          sessionId: id, agent: seen.row.title, listed: rows.length,
        });
      }
      mapped.push(seen.row);
    }

    // One agent has many sessions (each restart makes a new one). Collapse to one
    // leaf per agent, keyed on the CLEANED TITLE (the capture filter guarantees every
    // surviving session's cleaned title equals a roster agent name; cleanAgentTitle
    // absorbs the "/name" vs "name" slash drift). Among an agent's sessions, prefer
    // the most DRIVABLE one: connected+active beats connected-but-archived beats
    // disconnected. listAgents is most-recent-first, so within a tier the newest wins.
    // Without this, the newest session is picked even when archived — and a send to it
    // 409s "not active" (the exact bug where a green agent can't be messaged).
    // A session with a fresh identity binding IS its agent: it beats every
    // session that merely carries the same title (zombies, pre-restart ids),
    // whatever their drivability; between two bound sessions the newer binding
    // wins. Unbound titles-alike stay reachable via `sessions` as before.
    const drivabilityTier = (a: Mapped): number =>
      a.connected && a.active ? 2 : a.connected ? 1 : 0;
    const beats = (a: Mapped, cur: Mapped): boolean => {
      if (a.boundAt !== undefined || cur.boundAt !== undefined) {
        return (a.boundAt ?? -1) > (cur.boundAt ?? -1);
      }
      return drivabilityTier(a) > drivabilityTier(cur);
    };
    const byKey = new Map<string, Mapped>();
    for (const a of mapped) {
      const key = cleanAgentTitle(a.title) || a.repo || a.id;
      const cur = byKey.get(key);
      if (!cur || beats(a, cur)) byKey.set(key, a);
    }

    // Sort by recency (most-recently-active first), matching claude.ai "Recents".
    // Display the cleaned title; expose `connected` as the honest DRIVABLE state
    // (connected AND active) so the GUI's online dot reflects "can I message it".
    const value = [...byKey.values()]
      .map(({ boundAt: _boundAt, ...a }) => ({ ...a, title: cleanAgentTitle(a.title) || a.title, connected: a.connected && a.active }))
      .concat(ocValue)
      .sort((a, b) =>
        String(b.lastEventAt ?? '').localeCompare(String(a.lastEventAt ?? '')),
      );
    agentCache = {
      at: now,
      value,
      sessions: mapped
        .map(({ boundAt: _boundAt, ...a }) => ({ ...a, title: cleanAgentTitle(a.title) || a.title }))
        .concat(ocValue),
    };
    refreshTokenFigures(value);
  } catch {
    // Relay unreachable or timed out: the last good list stays, and its age is
    // left alone so the next call tries again. With no list at all yet (cold
    // start), the local harness agents still show; `at: 0` keeps every call
    // retrying, and listedRelaySuffixes === null tells checkAgentCapture the
    // relay part is unknown rather than empty.
    if (!agentCache) agentCache = { at: 0, value: ocValue, sessions: ocValue };
  }
}

let tokenLoadersRegistered = false;
/**
 * Hand the roster to the background token-figure refresher (never awaited). The
 * loaders read what the server caches anyway: the relay transcript for claude
 * sessions, the agent's own message rows for OpenCode, the agent's own usage
 * report for Antigravity. Codex, Kimi and Vibe expose no context figure in
 * their history, so they stay null.
 */
function refreshTokenFigures(rows: RemoteAgent[]): void {
  try {
    if (!tokenLoadersRegistered) {
      tokenLoadersRegistered = true;
      registerAgentTokenLoader(['cse_', 'session_'], async (sessionId) => {
        const events = await getSessionEventsCached(sessionId);
        // The same read feeds the activity snapshot (limit, background work,
        // schedules, task list, effort) the roster summarises.
        recordRelayActivity(sessionId, events);
        const usage = deriveRelayContextUsage(events);
        return usage ? { usedTokens: usage.usedTokens, contextWindow: usage.windowTokens } : { usedTokens: null, contextWindow: claudeContextWindow() };
      });
      registerAgentTokenLoader(['ocs_'], async (sessionId) =>
        deriveOpenCodeContextUsage(await getOcSessionRows(sessionId)));
      // Antigravity reports context use itself (`usage_update`); the engine keeps the last one.
      registerAgentTokenLoader(['ags_'], async (sessionId) => getAgTokenUsage(sessionId));
    }
    scheduleAgentTokenRefresh(rows);
    // An agent that went offline lost its background tasks and schedules.
    for (const row of rows) {
      if (row.id.startsWith('cse_') || row.id.startsWith('session_')) noteAgentConnection(row.id, row.connected !== false);
    }
  } catch { /* the figure is a nicety; the roster must not fail over it */ }
}

/**
 * True if a session id is allowed by the capture policy — used to gate driving and
 * history so the policy can't be bypassed by guessing a cse_ id from the browser.
 */
export async function isAgentCaptureAllowed(sessionId: string): Promise<boolean> {
  return (await checkAgentCapture(sessionId)) === 'allowed';
}

/**
 * The capture verdict with its reason, for the send path: 'allowed', 'not_listed'
 * (a roster was fetched and the policy does not show this session), or
 * 'roster_unavailable' (a relay session, and this server has not managed to
 * fetch a relay listing since it started — unknown, not forbidden). A listing
 * that fails later never lands here: the last good roster keeps answering.
 * Consumer: rc-channel (refusal wording + the `reason` of its failed frame).
 */
export async function checkAgentCapture(
  sessionId: string,
): Promise<'allowed' | 'not_listed' | 'roster_unavailable'> {
  if (!sessionId) return 'not_listed';
  if (await isSessionInRoster(sessionId)) return 'allowed';
  const relayId = /^(?:cse_|session_)/.test(sessionId);
  return relayId && remoteControlEnabled() && listedRelaySuffixes === null ? 'roster_unavailable' : 'not_listed';
}

async function isSessionInRoster(sessionId: string): Promise<boolean> {
  const agents = await listRemoteAgents(); // refreshes the cache (TTL-guarded)
  if (agents.some((a) => a.id === sessionId)) return true;
  // OpenCode: the policy is per-agent — any session of a visible agent (older
  // conversations on the same server) stays browsable/drivable.
  if (isOcSessionId(sessionId)) {
    const parsed = parseOcId(sessionId);
    return Boolean(parsed && agents.some((a) => a.title === parsed.agent));
  }
  // Codex: same per-agent policy — any thread of a visible agent stays
  // browsable/drivable.
  if (isCxSessionId(sessionId)) {
    const parsed = parseCxId(sessionId);
    return Boolean(parsed && agents.some((a) => a.title === parsed.agent));
  }
  if (isKmSessionId(sessionId)) {
    const parsed = parseKmId(sessionId);
    return Boolean(parsed && agents.some((a) => a.title === parsed.agent));
  }
  if (isVbSessionId(sessionId)) {
    const parsed = parseVbId(sessionId);
    return Boolean(parsed && agents.some((a) => a.title === parsed.agent));
  }
  if (isAgSessionId(sessionId)) {
    const parsed = parseAgId(sessionId);
    return Boolean(parsed && agents.some((a) => a.title === parsed.agent));
  }
  // Not the current leaf — allow any OTHER session of a visible agent too (same
  // capture + per-user title filters). An agent restart rotates the leaf id; views
  // still open on the previous session must keep browsing/driving it.
  const sessions = agentCache?.sessions ?? [];
  return filterByUser(sessions).some((a) => a.id === sessionId);
}

/**
 * Roster facts for one claude relay session the CURRENT user may see: the agent
 * name (cleaned title), whether it is drivable (connected AND active) and its
 * running flag. Checks the collapsed leaf list first, then every other visible
 * session of a visible agent (a view can sit on a pre-restart id). null = not
 * visible / unknown. Consumer: providers module's remote-session clear service
 * (busy/offline gating + the local-command hook's agent-name argument).
 */
export async function getRemoteAgentState(
  sessionId: string,
): Promise<{ title: string; connected: boolean; running: boolean } | null> {
  if (!sessionId) return null;
  const agents = await listRemoteAgents();
  const leaf = agents.find((a) => a.id === sessionId);
  if (leaf) return { title: leaf.title, connected: leaf.connected, running: leaf.running };
  const other = filterByUser(agentCache?.sessions ?? []).find((a) => a.id === sessionId) as
    (RemoteAgent & { active?: boolean }) | undefined;
  if (!other) return null;
  return {
    title: other.title,
    connected: Boolean(other.connected && other.active),
    running: other.running,
  };
}

/**
 * The agent's working directory (session_context.cwd from the relay), or null.
 * Capture-gated so a browser can't read an arbitrary agent's path by guessing an id.
 * Used to point the file browser at the live agent's real directory.
 */
export async function getRemoteAgentCwd(sessionId: string): Promise<string | null> {
  if (!sessionId || !(await isAgentCaptureAllowed(sessionId))) return null;
  // OpenCode agents: cwd comes from the registration file (or the session's
  // own directory on the live server) — no relay involved.
  if (isOcSessionId(sessionId)) {
    try {
      return (await getOcSessionCwd(sessionId)) || null;
    } catch {
      return null;
    }
  }
  if (isCxSessionId(sessionId)) {
    try {
      return (await getCxSessionCwd(sessionId)) || null;
    } catch {
      return null;
    }
  }
  if (isKmSessionId(sessionId)) {
    try {
      return (await getKmSessionCwd(sessionId)) || null;
    } catch {
      return null;
    }
  }
  if (isVbSessionId(sessionId)) {
    try {
      return (await getVbSessionCwd(sessionId)) || null;
    } catch {
      return null;
    }
  }
  if (isAgSessionId(sessionId)) {
    try {
      return (await getAgSessionCwd(sessionId)) || null;
    } catch {
      return null;
    }
  }
  // Prefer claude's own per-host session registry (~/.claude/sessions/*.json): it
  // holds the real cwd for a bridge session, which the relay reports as empty. This
  // resolves any agent running on THIS host with no relay round-trip. Cross-host
  // agents miss here and fall through to the relay (and, later, the peer mesh).
  const localCwd = resolveLocalSessionCwd(sessionId);
  if (localCwd) return localCwd;
  try {
    return (await getSessionCwd(sessionId)) || null;
  } catch {
    return null;
  }
}

/**
 * True when the live agent behind `sessionId` runs on THIS host, so its handed-over
 * files (delivered-file) and the user's uploads are served from this host's own
 * disk. Same resolution those two paths use: a live-harness id (ocs_/cxs_/kms_/vbs_
 * — those rosters come only from this host's registrations) or a Claude session in
 * this host's session registries, foreign-user tenants included. false = the agent
 * is listed here only through the shared claude.ai relay and runs elsewhere (a peer
 * may still forward its delivered files, but uploads cannot land). Cheap: the
 * registry read is cached. Consumer: projects module — `remoteLocal` on
 * /api/projects agent rows and `local` on /api/projects/agent-status, which the
 * app and the web client use to route an agent to the account whose host runs it.
 */
export function isAgentHostedHere(sessionId: string): boolean {
  if (!sessionId) return false;
  if (isOcSessionId(sessionId) || isCxSessionId(sessionId) || isKmSessionId(sessionId) || isVbSessionId(sessionId) || isAgSessionId(sessionId)) {
    return true;
  }
  try {
    return resolveLocalSession(sessionId) !== null;
  } catch {
    return false;
  }
}

export type AccountError = { label: string; status: number; message: string };

/**
 * Per-account roster-fetch errors from the last agent-list fanout — e.g. an expired
 * token on one login. Empty when every account is healthy. Lets the UI warn
 * "account X failed" without hiding the accounts that DID load. NOT gated on
 * multi-account: a single-account deployment whose lone login dies used to report
 * `{agents: [], accountErrors: []}` — an empty roster with zero diagnostic signal
 * (that exact silence cost a day on the 2026-07-22 box outage).
 */
export function listAccountErrors(): AccountError[] {
  let errors: AccountError[] = [];
  try {
    errors = (getAccountErrors() as AccountError[]) ?? [];
  } catch {
    errors = [];
  }
  try {
    errors = errors.concat((getOcAccountErrors() as AccountError[]) ?? []);
  } catch { /* oc registry probe errors unavailable */ }
  try {
    errors = errors.concat((getCxAccountErrors() as AccountError[]) ?? []);
  } catch { /* cx registry probe errors unavailable */ }
  try {
    errors = errors.concat((getKmAccountErrors() as AccountError[]) ?? []);
  } catch { /* km registry probe errors unavailable */ }
  try {
    errors = errors.concat((getVbAccountErrors() as AccountError[]) ?? []);
  } catch { /* vb registry probe errors unavailable */ }
  try {
    errors = errors.concat((getAgAccountErrors() as AccountError[]) ?? []);
  } catch { /* ag registry probe errors unavailable */ }
  return errors;
}
