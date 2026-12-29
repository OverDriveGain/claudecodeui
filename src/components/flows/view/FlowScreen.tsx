import { useCallback, useEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';

import { Button, Dialog, DialogContent, DialogTitle } from '../../../shared/view/ui';
import { useWebSocket } from '../../../contexts/WebSocketContext';
import { errorText } from '../../../utils/readError';
import { cn } from '../../../lib/utils';
import { flowsApi } from '../api';
import {
  TONE_BORDER,
  findingLabel,
  isFlowEnded,
  latestFindings,
  pollDelay,
  runNote,
  stepLabel,
} from '../flowLabels';
import type { Flow, FlowDocument, FlowStep } from '../types';

import { BackLink, ErrorNote, SectionTitle, StatusText } from './parts';

type Props = {
  flowId: string;
  onBack: (projectId: string | null) => void;
  onOpenSession: (sessionId: string) => void;
};

export default function FlowScreen({ flowId, onBack, onOpenSession }: Props) {
  const { subscribe } = useWebSocket();
  const [flow, setFlow] = useState<Flow | null>(null);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState('');
  // 'auto' follows the flow: steps while it works, the result once it waits for approval.
  const [view, setView] = useState<'auto' | 'steps' | 'result'>('auto');
  const [note, setNote] = useState('');
  const [askRound, setAskRound] = useState(false);
  // null = untouched: the text the flow was started with.
  const [afterEdit, setAfterEdit] = useState<string | null>(null);
  const [doc, setDoc] = useState<FlowDocument | null>(null);
  const [docOpen, setDocOpen] = useState(false);
  const [docError, setDocError] = useState('');
  const stateRef = useRef<Flow['state'] | undefined>(undefined);

  const load = useCallback(async () => {
    try {
      const next = await flowsApi.get(flowId);
      stateRef.current = next?.state;
      setFlow(next);
      setLoadError('');
    } catch (failure) {
      setLoadError(errorText(failure));
    }
  }, [flowId]);

  // Poll: 3 s while it runs, 10 s while it waits for approval, off once ended.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      await load();
      if (cancelled) return;
      const delay = pollDelay(stateRef.current);
      if (delay !== null) timer = window.setTimeout(() => void tick(), delay);
    };
    stateRef.current = undefined;
    setFlow(null);
    setView('auto');
    setAfterEdit(null);
    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [flowId, load]);

  // A `flow` frame for this flow means something changed: fetch at once.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.kind !== 'flow') return;
        const changed = (event.flow as { id?: string } | undefined)?.id;
        if (changed === flowId) void load();
      }),
    [subscribe, flowId, load],
  );

  const act = async (name: string, run: () => Promise<Flow>) => {
    if (busy) return;
    setBusy(name);
    setActionError('');
    try {
      const next = await run();
      if (next?.id) {
        stateRef.current = next.state;
        setFlow(next);
      }
      await load();
    } catch (failure) {
      setActionError(errorText(failure));
    } finally {
      setBusy('');
    }
  };

  const openDocument = async () => {
    setDocOpen(true);
    setDocError('');
    try {
      setDoc(await flowsApi.document(flowId));
    } catch (failure) {
      setDoc(null);
      setDocError(errorText(failure));
    }
  };

  if (!flow) {
    return (
      <div>
        <BackLink label="Projects" onClick={() => onBack(null)} />
        <ErrorNote message={loadError} className="mt-4" />
        {!loadError ? <div className="mt-4 h-40 animate-pulse rounded-xl border border-border bg-muted/40" aria-busy="true" /> : null}
      </div>
    );
  }

  const nextStep = flow.steps.find((step) => step.role === 'next');
  const ready = flow.state === 'awaiting_approval' || flow.state === 'approved' || Boolean(nextStep);
  const showResult = view === 'result' || (view === 'auto' && (flow.state === 'awaiting_approval' || flow.state === 'approved'));
  const afterApproval = afterEdit ?? flow.afterApproval ?? '';
  const ended = isFlowEnded(flow.state);
  const findings = latestFindings(flow.findings);
  const canRetryAll = flow.steps.some((step) => step.state === 'needs_you' || step.state === 'failed');

  const stepCard = (step: FlowStep) => {
    const status = stepLabel(step, flow.state);
    const stuck = step.role !== 'approve' && (step.state === 'needs_you' || step.state === 'failed');
    return (
      <li key={step.id} className={cn('rounded-xl border bg-card px-4 py-3', TONE_BORDER[status.tone])}>
        <div className="flex items-start gap-3">
          <span
            className={cn(
              'mt-1.5 h-2 w-2 flex-shrink-0 rounded-full',
              status.tone === 'done' && 'bg-emerald-500',
              status.tone === 'working' && 'animate-pulse bg-violet-500',
              status.tone === 'waiting' && 'bg-muted-foreground/40',
              status.tone === 'attention' && 'bg-amber-500',
              status.tone === 'failed' && 'bg-red-500',
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">
              {step.title}
              {step.round > 1 ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">round {step.round}</span> : null}
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {step.role === 'approve' ? 'Nothing is final before this' : step.who}
            </div>
          </div>
          <StatusText tone={status.tone}>{status.label}</StatusText>
        </div>
        {stuck ? (
          <div className="mt-2 pl-5">
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {step.needs?.message || step.note || 'This step cannot go on without you.'}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {step.sessionId ? (
                <Button variant="outline" size="sm" onClick={() => onOpenSession(step.sessionId as string)}>
                  Open chat
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                disabled={Boolean(busy) || ended}
                onClick={() => void act(`retry:${step.id}`, () => flowsApi.retry(flow.id, step.id))}
              >
                {busy === `retry:${step.id}` ? 'Retrying…' : 'Retry'}
              </Button>
            </div>
          </div>
        ) : step.note && step.state !== 'done' ? (
          <p className="mt-1 pl-5 text-xs text-muted-foreground">{step.note}</p>
        ) : null}
      </li>
    );
  };

  return (
    <div>
      <BackLink label="Project" onClick={() => onBack(flow.projectId)} />
      <h1 className="mt-2 break-words text-xl font-semibold text-foreground">{flow.title}</h1>
      <ErrorNote message={loadError} className="mt-3" />

      {!showResult ? (
        <>
          <p className="mt-1 text-sm text-muted-foreground">{runNote(flow)}</p>
          <ol className="mt-4 space-y-2">{flow.steps.map(stepCard)}</ol>
          <ErrorNote message={actionError} className="mt-3" />
          <div className="mt-4 flex flex-wrap gap-2 pb-6">
            {ready ? <Button onClick={() => setView('result')}>See the result</Button> : null}
            {canRetryAll && !ended ? (
              <Button variant="outline" disabled={Boolean(busy)} onClick={() => void act('retry', () => flowsApi.retry(flow.id))}>
                {busy === 'retry' ? 'Retrying…' : 'Retry'}
              </Button>
            ) : null}
            {!ended ? (
              <Button variant="outline" disabled={Boolean(busy)} onClick={() => void act('stop', () => flowsApi.stop(flow.id))}>
                {busy === 'stop' ? 'Stopping…' : 'Stop flow'}
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <p className="mt-1 text-sm font-medium text-amber-600 dark:text-amber-400">
            {flow.state === 'approved' || nextStep ? 'Approved' : 'Ready for your approval'}
          </p>

          {nextStep ? (
            <>
              <SectionTitle>{nextStep.title}</SectionTitle>
              <div className="rounded-xl border border-border bg-card px-4 py-3">
                <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                  {nextStep.state === 'done'
                    ? flow.nextResult || 'The writer finished without a closing message.'
                    : flow.state === 'stopped'
                      ? 'Stopped before it was finished.'
                      : nextStep.needs?.message || 'The writer is working on this.'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">{nextStep.who}</p>
              </div>
            </>
          ) : null}

          <SectionTitle>
            {findings.length} {findings.length === 1 ? 'finding' : 'findings'}, merged into one list
          </SectionTitle>
          {findings.length === 0 ? (
            <p className="text-sm text-muted-foreground">The reviewers reported no findings.</p>
          ) : (
            <ul className="space-y-2">
              {findings.map((finding) => {
                const label = findingLabel(finding.fixed);
                return (
                  <li key={finding.id} className="rounded-xl border border-border bg-card px-4 py-3">
                    <div className="flex items-start gap-3">
                      <p className="min-w-0 flex-1 break-words text-sm text-foreground">{finding.text}</p>
                      <StatusText tone={label.tone}>{label.label}</StatusText>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">found by {finding.by}</p>
                    {finding.note ? <p className="mt-1 break-words text-xs text-muted-foreground">{finding.note}</p> : null}
                  </li>
                );
              })}
            </ul>
          )}

          {flow.changes?.length ? (
            <>
              <SectionTitle>What changed</SectionTitle>
              <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
                {flow.changes.map((change, index) => (
                  <li key={index} className="break-words">{change}</li>
                ))}
              </ul>
            </>
          ) : null}

          <SectionTitle>The document</SectionTitle>
          <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3">
            <FileText className="h-5 w-5 flex-shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-foreground">{flow.document?.name || 'Document'}</div>
              <div className="text-xs text-muted-foreground">
                {flow.round > 1 ? `Version ${flow.round + 1}` : 'Version 2'}, after the fixes, in the project folder
              </div>
            </div>
            <Button variant="outline" size="sm" onClick={() => void openDocument()}>
              Open
            </Button>
          </div>

          <ErrorNote message={actionError} className="mt-3" />
          {flow.state === 'approved' ? (
            <p className="mt-4 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
              {runNote(flow)}
            </p>
          ) : flow.state === 'awaiting_approval' ? (
            <>
              {askRound ? (
                <div className="mt-4 space-y-2">
                  <textarea
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    rows={3}
                    autoFocus
                    placeholder="Optional note for the next round"
                    className="w-full resize-y rounded-md border border-input bg-background p-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void act('round', async () => {
                          const next = await flowsApi.round(flow.id, note);
                          setAskRound(false);
                          setNote('');
                          setView('steps');
                          return next;
                        })
                      }
                    >
                      {busy === 'round' ? 'Starting…' : 'Start another round'}
                    </Button>
                    <Button variant="ghost" onClick={() => setAskRound(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                <SectionTitle hint="The writer does this right after you approve. Leave it empty to only approve.">
                  After approval (optional)
                </SectionTitle>
                <textarea
                  aria-label="After approval (optional)"
                  value={afterApproval}
                  onChange={(event) => setAfterEdit(event.target.value)}
                  rows={2}
                  maxLength={4000}
                  placeholder="e.g. Make the video from this plan"
                  className="w-full resize-y rounded-md border border-input bg-background p-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button variant="outline" disabled={Boolean(busy)} onClick={() => setAskRound(true)}>
                    Another round
                  </Button>
                  <Button disabled={Boolean(busy)} onClick={() => void act('approve', async () => {
                    const next = await flowsApi.approve(flow.id, afterApproval);
                    setView('auto');
                    return next;
                  })}>
                    {busy === 'approve' ? 'Approving…' : 'Approve'}
                  </Button>
                </div>
                </>
              )}
            </>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2 pb-6">
            <Button variant="ghost" size="sm" onClick={() => setView('steps')}>
              Show the steps
            </Button>
            {flow.state === 'awaiting_approval' ? (
              <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void act('stop', () => flowsApi.stop(flow.id))}>
                Stop flow
              </Button>
            ) : null}
          </div>
        </>
      )}

      <Dialog open={docOpen} onOpenChange={setDocOpen}>
        <DialogContent className="flex max-h-[85vh] w-[min(92vw,56rem)] flex-col overflow-hidden rounded-xl border border-border bg-background p-0 shadow-xl">
          <DialogTitle className="not-sr-only border-b border-border px-4 py-3 text-sm font-medium text-foreground">
            {doc?.name || flow.document?.name || 'Document'}
          </DialogTitle>
          <div className="min-h-0 flex-1 overflow-auto p-4">
            <ErrorNote message={docError} />
            {!docError && !doc ? <div className="h-32 animate-pulse rounded-md bg-muted/40" aria-busy="true" /> : null}
            {doc && doc.exists === false ? (
              <p className="text-sm text-muted-foreground">The document has not been written yet.</p>
            ) : doc ? (
              <pre className="whitespace-pre-wrap break-words font-mono text-[13px] leading-relaxed text-foreground">{doc.text}</pre>
            ) : null}
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2">
            <span className="min-w-0 truncate text-xs text-muted-foreground">{doc?.path || flow.document?.path}</span>
            <Button variant="outline" size="sm" onClick={() => setDocOpen(false)}>
              Close
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
