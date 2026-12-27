/**
 * What a live agent is doing besides talking — usage limit, background tasks,
 * scheduled wake-ups, pinned task list — as the server pushes it in `activity`
 * frames (whole snapshot each time). One entry per session id, outside React
 * state so a frame for a session nobody is looking at costs nothing.
 */
import { useSyncExternalStore } from 'react';

export type AgentActivityLimit = {
  state: 'reached' | 'warning';
  kind: string;
  resetsAt: string | null;
  utilization: number | null;
  message: string;
};

export type AgentActivityBackgroundTask = {
  id: string;
  type: string;
  label: string;
  startedAt: string | null;
  status: string;
  agentType?: string;
};

export type AgentActivityScheduledItem = {
  id: string;
  type: 'cron' | 'wakeup';
  at: string | null;
  schedule: string | null;
  recurring: boolean;
  label: string;
};

export type AgentActivityTodoItem = { id: string; text: string; status: 'pending' | 'in_progress' | 'completed' };

export type AgentActivity = {
  sessionId: string;
  known: boolean;
  limit: AgentActivityLimit | null;
  background: AgentActivityBackgroundTask[];
  scheduled: AgentActivityScheduledItem[];
  todos: { items: AgentActivityTodoItem[]; updatedAt: string | null } | null;
  effort: string | null;
  /** Fast mode on/off; null when the agent's model has none. */
  fast?: boolean | null;
  can: { stopBackground: boolean; cancelScheduled: boolean; rewind: boolean; effort: boolean; fast: boolean };
};

const snapshots = new Map<string, AgentActivity>();
const listeners = new Set<() => void>();

/** True for a frame the server sends as an activity snapshot. */
export function isAgentActivityFrame(frame: unknown): frame is AgentActivity & { kind: 'activity' } {
  const f = frame as { kind?: unknown; sessionId?: unknown; background?: unknown; scheduled?: unknown } | null;
  return Boolean(f) && f?.kind === 'activity' && typeof f.sessionId === 'string'
    && Array.isArray(f.background) && Array.isArray(f.scheduled);
}

/** Replace a session's snapshot (frames are never diffs). */
export function setAgentActivity(snapshot: AgentActivity): void {
  snapshots.set(snapshot.sessionId, snapshot);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The latest snapshot of one session, or null when none arrived yet. */
export function useAgentActivity(sessionId: string | null | undefined): AgentActivity | null {
  return useSyncExternalStore(subscribe, () => (sessionId ? snapshots.get(sessionId) ?? null : null));
}
