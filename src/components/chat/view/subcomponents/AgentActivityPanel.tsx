import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlarmClockIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleDashedIcon,
  CircleIcon,
  ListChecksIcon,
  Loader2,
  SquareIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from 'lucide-react';

import { useWebSocket } from '../../../../contexts/WebSocketContext';
import { authenticatedFetch } from '../../../../utils/api';
import { hostForSession, useSessionHostKey } from '../../../../utils/remoteHosts';
import { isAgentActivityFrame, setAgentActivity, useAgentActivity } from '../../../../stores/agentActivityStore';
import type { AgentActivity } from '../../../../stores/agentActivityStore';

interface AgentActivityPanelProps {
  sessionId: string | null;
  provider: string;
}

/** "20:20" today, "Mon 20:20" on another day — in the viewer's own time zone. */
function formatWhen(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/**
 * The strip above the composer of a live agent: its usage limit, background
 * work (with Stop), scheduled wake-ups and pinned task list. Fed by the
 * server's `activity` frames; renders nothing when there is nothing to show.
 */
export default function AgentActivityPanel({ sessionId, provider }: AgentActivityPanelProps) {
  const { t } = useTranslation('chat');
  const { subscribe } = useWebSocket();
  const activity = useAgentActivity(sessionId);
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState<Record<string, boolean>>({});
  const [stopError, setStopError] = useState<string | null>(null);
  // Re-render once a minute so a passed reset time or wake-up drops out.
  const [, setTick] = useState(0);

  useEffect(() => subscribe((frame) => {
    if (isAgentActivityFrame(frame)) setAgentActivity(frame as AgentActivity);
  }), [subscribe]);

  // An agent on another signed-in account: this chat's subscription runs on the
  // primary host, which may not see that agent at all, so its frames never come.
  // Read the snapshot from the owning host instead, every few seconds.
  const ownerHostKey = useSessionHostKey(sessionId);
  useEffect(() => {
    const host = hostForSession(sessionId);
    if (!sessionId || !host) return undefined;
    let cancelled = false;
    const read = async () => {
      try {
        const response = await authenticatedFetch(
          `/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/activity`,
          {},
          host,
        );
        const body = await response.json().catch(() => null);
        const snapshot = body?.data;
        if (!cancelled && response.ok && isAgentActivityFrame({ ...snapshot, kind: 'activity' })) {
          setAgentActivity(snapshot as AgentActivity);
        }
      } catch {
        // The host is unreachable right now; the next read tries again.
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [ownerHostKey, provider, sessionId]);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    setOpen(false);
    setStopError(null);
    setStopping({});
  }, [sessionId]);

  const stopTask = useCallback(async (taskId: string) => {
    if (!sessionId) return;
    setStopError(null);
    setStopping((s) => ({ ...s, [taskId]: true }));
    try {
      const response = await authenticatedFetch(
        `/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/activity/background/${encodeURIComponent(taskId)}/stop`,
        { method: 'POST' },
        hostForSession(sessionId),
      );
      const body = await response.json().catch(() => ({}));
      // The task leaves the list through the next activity frame, not here.
      if (!response.ok || !body.success) {
        throw new Error(body.error?.message || `HTTP ${response.status}`);
      }
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
      setStopping((s) => ({ ...s, [taskId]: false }));
    }
  }, [provider, sessionId]);

  if (!activity || !sessionId) return null;

  const now = Date.now();
  const limit = activity.limit && !(activity.limit.resetsAt && Date.parse(activity.limit.resetsAt) <= now)
    ? activity.limit
    : null;
  const scheduled = activity.scheduled.filter((s) => !s.at || s.recurring || Date.parse(s.at) > now - 90_000);
  const todos = activity.todos?.items ?? [];
  const done = todos.filter((item) => item.status === 'completed').length;
  const current = todos.find((item) => item.status === 'in_progress');
  const hasStrip = activity.background.length > 0 || scheduled.length > 0 || todos.length > 0;
  if (!limit && !hasStrip) return null;

  const nextAt = scheduled.map((s) => s.at).filter(Boolean).sort()[0] ?? null;
  const resets = limit ? formatWhen(limit.resetsAt) : null;

  return (
    <div className="mx-auto mb-2 max-w-[54.25rem] space-y-1.5" data-testid="agent-activity-panel">
      {limit && (
        <div
          role="status"
          data-testid="agent-activity-limit"
          className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs ${
            limit.state === 'reached'
              ? 'border-red-500/30 bg-red-500/[0.07] text-red-700 dark:text-red-300'
              : 'border-amber-500/30 bg-amber-500/[0.07] text-amber-700 dark:text-amber-300'
          }`}
        >
          <TriangleAlertIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            {limit.message}
            {resets && (
              <span className="opacity-80"> {t('activity.resetsAt', { defaultValue: 'Resets {{time}}.', time: resets })}</span>
            )}
          </span>
        </div>
      )}

      {hasStrip && (
        <div className="rounded-xl border border-border/50 bg-card/60 text-xs text-muted-foreground">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            data-testid="agent-activity-toggle"
            className="flex w-full items-center gap-3 px-3 py-1.5 text-left hover:text-foreground"
          >
            {activity.background.length > 0 && (
              <span className="flex shrink-0 items-center gap-1.5" data-testid="agent-activity-background-count">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                {t('activity.backgroundCount', { defaultValue: '{{count}} in background', count: activity.background.length })}
              </span>
            )}
            {scheduled.length > 0 && (
              <span className="flex shrink-0 items-center gap-1.5" data-testid="agent-activity-scheduled-count">
                <AlarmClockIcon className="h-3 w-3" aria-hidden />
                {formatWhen(nextAt)
                  ? t('activity.nextWake', { defaultValue: 'Next wake-up {{time}}', time: formatWhen(nextAt) })
                  : t('activity.scheduledCount', { defaultValue: '{{count}} scheduled', count: scheduled.length })}
              </span>
            )}
            {todos.length > 0 && (
              <span className="flex min-w-0 items-center gap-1.5" data-testid="agent-activity-todos-count">
                <ListChecksIcon className="h-3 w-3 shrink-0" aria-hidden />
                <span className="shrink-0">{done}/{todos.length}</span>
                {current && <span className="truncate text-foreground/80">{current.text}</span>}
              </span>
            )}
            <ChevronDownIcon className={`ml-auto h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
          </button>

          {open && (
            <div className="max-h-64 space-y-2.5 overflow-y-auto border-t border-border/40 px-3 py-2" data-testid="agent-activity-details">
              {todos.length > 0 && (
                <section>
                  <h4 className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">
                    {t('activity.tasks', { defaultValue: 'Tasks' })}
                  </h4>
                  <ul className="space-y-0.5">
                    {todos.map((item) => (
                      <li key={item.id} className="flex items-start gap-2">
                        {item.status === 'completed'
                          ? <CheckIcon className="mt-0.5 h-3 w-3 shrink-0 text-emerald-500" aria-label={t('activity.done', { defaultValue: 'Done' })} />
                          : item.status === 'in_progress'
                            ? <CircleDashedIcon className="mt-0.5 h-3 w-3 shrink-0 text-primary" aria-label={t('activity.inProgress', { defaultValue: 'In progress' })} />
                            : <CircleIcon className="mt-0.5 h-3 w-3 shrink-0 opacity-50" aria-label={t('activity.pending', { defaultValue: 'Pending' })} />}
                        <span className={item.status === 'completed' ? 'line-through opacity-60' : item.status === 'in_progress' ? 'text-foreground' : ''}>
                          {item.text}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {activity.background.length > 0 && (
                <section>
                  <h4 className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">
                    {t('activity.background', { defaultValue: 'Background' })}
                  </h4>
                  <ul className="space-y-1">
                    {activity.background.map((task) => (
                      <li key={task.id} className="flex items-center gap-2" data-testid="agent-activity-background-item">
                        <TerminalIcon className="h-3 w-3 shrink-0" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-foreground/90" title={task.label}>
                          {task.agentType ? `${task.agentType}: ` : ''}{task.label}
                        </span>
                        {formatWhen(task.startedAt) && (
                          <span className="shrink-0 opacity-70">
                            {t('activity.since', { defaultValue: 'since {{time}}', time: formatWhen(task.startedAt) })}
                          </span>
                        )}
                        {activity.can.stopBackground && (
                          <button
                            type="button"
                            onClick={() => void stopTask(task.id)}
                            disabled={Boolean(stopping[task.id])}
                            data-testid="agent-activity-stop"
                            className="flex shrink-0 items-center gap-1 rounded-md border border-border/60 px-1.5 py-0.5 text-[11px] hover:bg-accent hover:text-foreground disabled:opacity-50"
                          >
                            {stopping[task.id]
                              ? <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden />
                              : <SquareIcon className="h-2.5 w-2.5" aria-hidden />}
                            {t('activity.stop', { defaultValue: 'Stop' })}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                  {stopError && (
                    <p className="mt-1 text-red-600 dark:text-red-400" role="alert">
                      {t('activity.stopFailed', { defaultValue: 'Couldn’t stop it: {{reason}}', reason: stopError })}
                    </p>
                  )}
                </section>
              )}

              {scheduled.length > 0 && (
                <section>
                  <h4 className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">
                    {t('activity.scheduled', { defaultValue: 'Scheduled' })}
                  </h4>
                  <ul className="space-y-1">
                    {scheduled.map((item) => (
                      <li key={item.id} className="flex items-center gap-2" data-testid="agent-activity-scheduled-item">
                        <AlarmClockIcon className="h-3 w-3 shrink-0" aria-hidden />
                        <span className="min-w-0 flex-1 truncate text-foreground/90" title={item.label}>{item.label}</span>
                        {item.schedule && <code className="shrink-0 rounded bg-muted px-1 text-[10px]">{item.schedule}</code>}
                        <span className="shrink-0 opacity-70">{formatWhen(item.at) ?? '—'}</span>
                      </li>
                    ))}
                  </ul>
                  {!activity.can.cancelScheduled && (
                    <p className="mt-1 text-[11px] text-muted-foreground/70" data-testid="agent-activity-scheduled-note">
                      {t('activity.scheduledNote', { defaultValue: 'Only the agent can cancel these. Ask it in the chat.' })}
                    </p>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
