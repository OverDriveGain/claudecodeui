/**
 * Per-agent figures from the `agent-status` poll (useProjectsState): context
 * tokens, usage limit, background-task count, next wake-up. Read by the agents
 * list rows and the composer's token count. Keyed by host key + session id so a
 * second signed-in account never overwrites the first one's agents.
 */
import { useSyncExternalStore } from 'react';

export type AgentStatusFigures = {
  usedTokens: number | null;
  contextWindow: number | null;
  limit: { state: 'reached' | 'warning'; resetsAt: string | null } | null;
  background: number;
  nextWakeAt: string | null;
};

type StatusRow = { id: string } & Partial<AgentStatusFigures>;

const figures = new Map<string, AgentStatusFigures>();
const listeners = new Set<() => void>();
const keyOf = (hostKey: string | null | undefined, id: string) => `${hostKey ?? ''}\u001f${id}`;

const same = (a: AgentStatusFigures | undefined, b: AgentStatusFigures) =>
  Boolean(a)
  && a!.usedTokens === b.usedTokens && a!.contextWindow === b.contextWindow
  && a!.background === b.background && a!.nextWakeAt === b.nextWakeAt
  && (a!.limit?.state ?? null) === (b.limit?.state ?? null)
  && (a!.limit?.resetsAt ?? null) === (b.limit?.resetsAt ?? null);

/** Replace one host's figures with what its poll just answered. */
export function setAgentStatusFigures(hostKey: string | null, rows: StatusRow[]): void {
  let changed = false;
  const prefix = keyOf(hostKey, '');
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string') continue;
    const next: AgentStatusFigures = {
      usedTokens: typeof row.usedTokens === 'number' ? row.usedTokens : null,
      contextWindow: typeof row.contextWindow === 'number' ? row.contextWindow : null,
      limit: row.limit && (row.limit.state === 'reached' || row.limit.state === 'warning')
        ? { state: row.limit.state, resetsAt: row.limit.resetsAt ?? null }
        : null,
      background: typeof row.background === 'number' ? row.background : 0,
      nextWakeAt: typeof row.nextWakeAt === 'string' ? row.nextWakeAt : null,
    };
    const key = keyOf(hostKey, row.id);
    seen.add(key);
    if (!same(figures.get(key), next)) {
      figures.set(key, next);
      changed = true;
    }
  }
  for (const key of [...figures.keys()]) {
    if (key.startsWith(prefix) && !seen.has(key)) {
      figures.delete(key);
      changed = true;
    }
  }
  if (changed) listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** One agent's figures on one host ('' or null = the primary login). */
export function useAgentStatusFigures(hostKey: string | null | undefined, sessionId: string | null | undefined): AgentStatusFigures | null {
  return useSyncExternalStore(subscribe, () => (sessionId ? figures.get(keyOf(hostKey, sessionId)) ?? null : null));
}

/** The figures for a session id on whichever host lists it (the composer does not know the host). */
export function useAgentStatusFiguresAnyHost(sessionId: string | null | undefined): AgentStatusFigures | null {
  return useSyncExternalStore(subscribe, () => {
    if (!sessionId) return null;
    const suffix = `\u001f${sessionId}`;
    for (const [key, value] of figures) if (key.endsWith(suffix)) return value;
    return null;
  });
}

/** 63K / 1.2M — the same short form the composer uses. */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}K`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return value.toLocaleString();
}
