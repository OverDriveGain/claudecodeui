// MYMU: live agents (FORK.md F1) carry their harness in the session-id prefix.
// The projects payload reports every live-agent row as `claude`, so anything
// that needs the real harness (model catalog, labels, logo, capability matrix)
// must resolve it from the id — one rule, used everywhere.
import type { LLMProvider, LiveHarnessProvider } from '../types/app';

const LIVE_AGENT_PREFIXES: ReadonlyArray<readonly [string, LLMProvider]> = [
  ['ocs_', 'opencode'],
  ['cxs_', 'codex'],
  ['kms_', 'kimi'],
  ['vbs_', 'vibe'],
  ['cse_', 'claude'],
  ['session_', 'claude'],
];

const LIVE_HARNESS_PROVIDERS: readonly LiveHarnessProvider[] = ['kimi', 'vibe'];

const PROVIDER_DISPLAY_NAMES: Record<LLMProvider, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  kimi: 'Kimi',
  vibe: 'Vibe',
};

/** The harness behind a live agent session id, or null when the id is not a live agent's. */
export const liveAgentProviderOf = (sessionId: string | null | undefined): LLMProvider | null => {
  if (typeof sessionId !== 'string') {
    return null;
  }
  for (const [prefix, provider] of LIVE_AGENT_PREFIXES) {
    if (sessionId.startsWith(prefix)) {
      return provider;
    }
  }
  return null;
};

/** True when the session belongs to a running agent (its machine owns the model, mode and run). */
export const isLiveAgentSessionId = (sessionId: string | null | undefined): boolean => (
  liveAgentProviderOf(sessionId) !== null
);

/**
 * Whether a reasoning-effort pick reaches this session. Relay (claude) agents
 * have no per-turn effort control — only their own terminal sets it — so the
 * composer must not offer a picker that would silently do nothing.
 */
export const sessionAcceptsEffort = (sessionId: string | null | undefined): boolean => {
  const liveProvider = liveAgentProviderOf(sessionId);
  return liveProvider === null || liveProvider !== 'claude';
};

/** True for harnesses that only exist as live agents (no local runtime, settings or login here). */
export const isLiveHarnessProvider = (provider: unknown): provider is LiveHarnessProvider => (
  (LIVE_HARNESS_PROVIDERS as readonly unknown[]).includes(provider)
);

/**
 * The provider a session really runs on: the id prefix wins for live agents,
 * otherwise the recorded provider, otherwise `fallback`.
 */
export const resolveSessionProvider = (
  session: { id?: unknown; __provider?: unknown; provider?: unknown } | null | undefined,
  fallback: LLMProvider = 'claude',
): LLMProvider => {
  const liveProvider = liveAgentProviderOf(typeof session?.id === 'string' ? session.id : null);
  if (liveProvider) {
    return liveProvider;
  }
  const recorded = session?.__provider ?? session?.provider;
  return typeof recorded === 'string' && recorded.trim() ? recorded as LLMProvider : fallback;
};

/** Human name of a provider/harness for labels and placeholders. */
export const providerDisplayName = (provider: LLMProvider | string | null | undefined): string => (
  PROVIDER_DISPLAY_NAMES[provider as LLMProvider] ?? PROVIDER_DISPLAY_NAMES.claude
);

const PLACEHOLDER_SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  ['ocs_', '_ses_none'],
  ['cxs_', '_none'],
  ['kms_', '_none'],
  ['vbs_', '_none'],
];

/**
 * A registered harness agent that has no session yet is listed under a
 * placeholder id (`kms_<agent>_none`, `ocs_<agent>_ses_none`). Its first turn
 * creates the real session and the agent's row rotates to that id.
 * Returns the id stem every session of that agent starts with, or null.
 */
export const liveAgentPlaceholderStem = (sessionId: string | null | undefined): string | null => {
  if (typeof sessionId !== 'string') {
    return null;
  }
  for (const [prefix, suffix] of PLACEHOLDER_SUFFIXES) {
    if (sessionId.startsWith(prefix) && sessionId.endsWith(suffix) && sessionId.length > prefix.length + suffix.length) {
      // `ocs_<agent>_ses_none` → `ocs_<agent>_ses_`; `kms_<agent>_none` → `kms_<agent>_`.
      return sessionId.slice(0, sessionId.length - 'none'.length);
    }
  }
  return null;
};

/**
 * Where a placeholder id went: the agent's real session among the listed
 * agent rows. `agentName` (the placeholder's row name) breaks a tie between
 * agents whose names share a stem (`a` vs `a_b`). Null when the agent still
 * has no session, or the match is ambiguous.
 */
export const resolveLiveAgentPlaceholder = (
  placeholderId: string,
  rows: ReadonlyArray<{ sessionId: string; agentName?: string | null }>,
): string | null => {
  const stem = liveAgentPlaceholderStem(placeholderId);
  if (!stem) {
    return null;
  }
  const suffixLength = placeholderId.endsWith('_ses_none') ? '_ses_none'.length : '_none'.length;
  const agentName = placeholderId.slice(4, placeholderId.length - suffixLength);
  const candidates = rows.filter((row) => (
    row.sessionId.startsWith(stem) && row.sessionId !== placeholderId && !liveAgentPlaceholderStem(row.sessionId)
  ));
  const named = candidates.filter((row) => row.agentName === agentName);
  if (named.length === 1) {
    return named[0].sessionId;
  }
  return candidates.length === 1 ? candidates[0].sessionId : null;
};
