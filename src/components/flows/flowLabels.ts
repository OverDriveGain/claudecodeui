import type { Flow, FlowFinding, FlowKnowledgeFacts, FlowState, FlowStep, FlowSummary } from './types';

export type Tone = 'done' | 'working' | 'waiting' | 'attention' | 'failed';

/** Tailwind text colour per tone (light + dark). */
export const TONE_TEXT: Record<Tone, string> = {
  done: 'text-emerald-600 dark:text-emerald-400',
  working: 'text-violet-600 dark:text-violet-300',
  waiting: 'text-muted-foreground',
  attention: 'text-amber-600 dark:text-amber-400',
  failed: 'text-red-600 dark:text-red-400',
};

/** Tailwind border colour per tone for a step card. */
export const TONE_BORDER: Record<Tone, string> = {
  done: 'border-border',
  working: 'border-violet-400/70 dark:border-violet-500/60',
  waiting: 'border-border',
  attention: 'border-amber-400/70 dark:border-amber-500/60',
  failed: 'border-red-400/70 dark:border-red-500/60',
};

/** "1 reviewer" / "3 reviewers", "1 flow" / "0 flows". */
export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

/** Where writers and reviewers get the project's background from, in one line; '' while unknown. */
export function knowledgeOrigin(knowledge: FlowKnowledgeFacts | null | undefined): string {
  if (knowledge?.source === 'PROJECT.md') return 'PROJECT.md';
  if (knowledge?.source === 'derived') {
    const names = (knowledge.sources ?? []).map((source) => `${source.name}${source.truncated ? ' (shortened)' : ''}`);
    return `Taken from: ${names.join(', ')}`;
  }
  return knowledge?.source === 'none' ? 'Nothing written about this project yet.' : '';
}

/** The label and tone of one step, as on the approved Running screen. */
export function stepLabel(step: Pick<FlowStep, 'role' | 'state'>, flowState: FlowState): { label: string; tone: Tone } {
  if (step.role === 'approve') {
    if (step.state === 'done') return { label: 'Done', tone: 'done' };
    if (flowState === 'awaiting_approval' && step.state !== 'waiting') return { label: 'Your turn', tone: 'attention' };
    if (step.state === 'needs_you') return { label: 'Your turn', tone: 'attention' };
    return { label: 'Waiting', tone: 'waiting' };
  }
  switch (step.state) {
    case 'done':
      return { label: 'Done', tone: 'done' };
    case 'working':
      return { label: 'Working', tone: 'working' };
    case 'needs_you':
      return { label: 'Needs you', tone: 'attention' };
    case 'failed':
      return { label: 'Failed', tone: 'failed' };
    default:
      return { label: 'Waiting', tone: 'waiting' };
  }
}

/** Status text of a flow in the project's list. */
export function flowStatus(flow: Pick<FlowSummary, 'state' | 'round'>): { label: string; tone: Tone } {
  switch (flow.state) {
    case 'approved':
      return { label: 'Approved', tone: 'done' };
    case 'stopped':
      return { label: 'Stopped', tone: 'waiting' };
    case 'awaiting_approval':
      return { label: 'Waiting for your approval', tone: 'attention' };
    case 'doing_next':
      return { label: 'Approved · writer continues', tone: 'working' };
    case 'needs_you':
      return { label: 'Needs you', tone: 'attention' };
    case 'failed':
      return { label: 'Failed', tone: 'failed' };
    default:
      return { label: `Running · round ${flow.round || 1}`, tone: 'working' };
  }
}

/** "mymu writes · 3 reviewers" */
export const flowMeta = (flow: Pick<FlowSummary, 'writer' | 'reviewers'>): string =>
  `${flow.writer?.name || 'writer'} writes · ${plural(flow.reviewers?.length ?? 0, 'reviewer')}`;

/** The line under the title on the Running screen. */
export function runNote(flow: Pick<Flow, 'state' | 'round' | 'needsYou'> & Partial<Pick<Flow, 'steps' | 'nextResult'>>): string {
  const hasNext = Boolean(flow.steps?.some((step) => step.role === 'next'));
  switch (flow.state) {
    case 'doing_next':
      return 'Approved. The writer now does what you asked for after the approval; you get a notification when it is done.';
    case 'stopped':
      if (hasNext) return 'Stopped after your approval. The approved document stays; the step after it was not finished.';
      return 'Stopped. Nothing was changed after this point.';
    case 'awaiting_approval':
      return 'The writer has fixed the draft. It needs your approval.';
    case 'approved':
      if (hasNext) return 'Approved, and the writer has finished what you asked for after it.';
      return 'Approved. The writer was told this version is final, and the fresh reviewer sessions were closed.';
    case 'needs_you':
      return flow.needsYou?.message
        ? `Round ${flow.round || 1}. A step needs you: ${flow.needsYou.message}`
        : `Round ${flow.round || 1}. A step needs you.`;
    case 'failed':
      return 'The flow failed. Retry the step that failed, or stop the flow.';
    default:
      return `Round ${flow.round || 1}. You can close the app; you get a notification when it needs you.`;
  }
}

/** True while the flow can still change by itself (fast polling). */
export const isFlowBusy = (state: FlowState | undefined): boolean => state === 'running' || state === 'doing_next' || state === 'needs_you' || state === 'failed';

/** True once nothing further will happen. */
export const isFlowEnded = (state: FlowState | undefined): boolean => state === 'approved' || state === 'stopped';

/** Milliseconds until the next poll of an open flow, or null to stop polling. */
export function pollDelay(state: FlowState | undefined): number | null {
  if (!state) return 3000;
  if (isFlowEnded(state)) return null;
  return state === 'awaiting_approval' ? 10000 : 3000;
}

/** Findings of the latest round that has any (what the approval screen lists). */
export function latestFindings(findings: FlowFinding[] | undefined): FlowFinding[] {
  const all = Array.isArray(findings) ? findings : [];
  if (all.length === 0) return [];
  const last = Math.max(...all.map((finding) => finding.round || 1));
  return all.filter((finding) => (finding.round || 1) === last);
}

/** "Fixed" / "Not fixed" / "Not reported" for one finding. */
export function findingLabel(fixed: boolean | null | undefined): { label: string; tone: Tone } {
  if (fixed === true) return { label: 'Fixed', tone: 'done' };
  if (fixed === false) return { label: 'Not fixed', tone: 'attention' };
  return { label: 'Not reported', tone: 'waiting' };
}

/** Hint under "2 · Reviewers". */
export const reviewerHint = (count: number): string =>
  count === 0 ? 'Pick one or more. They only criticise, in parallel.' : `${count} picked. They only criticise, in parallel.`;

/** Why "Start flow" is disabled, or '' when it can start. */
export function startHint(reviewerCount: number, task: string, hasWriter: boolean): string {
  if (!hasWriter) return 'Pick a writer';
  if (reviewerCount < 1) return 'Pick at least one reviewer';
  if (!task.trim()) return 'Write the task first';
  return '';
}

/** The folder shown as "~/…" when it sits under a home directory. */
export const shortPath = (path: string | undefined | null): string =>
  (path || '').replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
