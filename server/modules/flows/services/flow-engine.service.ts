import { randomBytes } from 'node:crypto';
import path from 'node:path';

import {
  buildApprovedPrompt,
  buildFixPrompt,
  buildNextPrompt,
  buildResultReminder,
  buildReviewPrompt,
  buildWritePrompt,
  nextStepTitle,
  parseFindings,
  parseFixReport,
  slugify,
  titleFromTask,
} from '@/modules/flows/services/flow-text.service.js';
import { isTenantSessionId } from '@/modules/flows/services/flow-tenant.service.js';
import type { flowFiles } from '@/modules/flows/services/flow-files.service.js';
import { readProjectKnowledge } from '@/modules/flows/services/flow-knowledge.service.js';
import type { createFlowStore } from '@/modules/flows/services/flow-store.service.js';
import type {
  FlowDrivers,
  FlowParticipant,
  FlowRecord,
  FlowStep,
  FlowStepNeeds,
  FlowTurnOutcome,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * The flow state machine.
 *
 * A flow is: the writer writes a draft into a file of the project folder, all
 * reviewers review it at once, the writer merges the findings and fixes the
 * document, then the flow stops for the person (approve / another round / stop).
 * A flow may also say what the writer does after the approval; that is one more
 * writer turn (`next`), and the flow has ended only when it is done.
 *
 * `advance` looks only at the stored step states and starts whatever may run
 * next, so the same function drives a new flow, a step that just ended, a retry
 * and a flow found on disk after a server restart. Nothing is final without the
 * person, and a participant that cannot go on turns its step into "needs you"
 * instead of leaving the flow hanging.
 */

const ENDED = new Set(['approved', 'stopped', 'failed']);
const STEP_TITLES = {
  write: 'Writes the draft',
  review: 'Reviews the draft',
  fix: 'Merges the findings and fixes the draft',
  approve: 'You approve',
} as const;
const MAX_REVIEWERS = 6;
const NEXT_RESULT_MAX = 4000;

type CreateFlowInput = {
  project: { id: string; path: string; name: string };
  title: string | null;
  task: string;
  afterApproval?: string | null;
  writer: FlowParticipant;
  reviewers: FlowParticipant[];
  owner: FlowRecord['owner'];
};

const nowIso = (): string => new Date().toISOString();
const participantOf = (flow: FlowRecord, step: FlowStep): FlowParticipant =>
  (step.participant < 0 ? flow.writer : flow.reviewers[step.participant]);

/** Client shape of a flow: no owner, no stored-only fields, with the document facts and the first step that needs the person. */
function toWire(flow: FlowRecord, full: boolean): Record<string, unknown> {
  // A tenant's fresh session has no chat on this server; its internal id is not for clients.
  const shown = (sessionId: string | null) => (isTenantSessionId(sessionId) ? null : sessionId);
  const person = (participant: FlowParticipant) => ({ ...participant, sessionId: shown(participant.sessionId) });
  const waiting = flow.state === 'needs_you'
    ? flow.steps.find((step) => step.role !== 'approve' && (step.state === 'needs_you' || step.state === 'failed'))
    : undefined;
  const summary = {
    id: flow.id,
    projectId: flow.projectId,
    title: flow.title,
    state: flow.state,
    round: flow.round,
    afterApproval: flow.afterApproval ?? null,
    nextResult: flow.nextResult ?? null,
    writer: person(flow.writer),
    reviewers: flow.reviewers.map(person),
    document: {
      path: flow.documentPath,
      name: path.basename(flow.documentPath),
      exists: Boolean(flow.documentSeenAt),
      updatedAt: flow.documentSeenAt,
    },
    needsYou: waiting
      ? { stepId: waiting.id, sessionId: shown(waiting.sessionId), kind: waiting.needs?.kind ?? 'error', message: waiting.needs?.message ?? waiting.note ?? '' }
      : null,
    createdAt: flow.createdAt,
    updatedAt: flow.updatedAt,
    endedAt: flow.endedAt,
  };
  if (!full) return summary;
  return {
    ...summary,
    task: flow.task,
    steps: flow.steps.map(({ participant: _participant, ...step }) => ({ ...step, sessionId: shown(step.sessionId) })),
    findings: flow.findings,
    changes: flow.changes,
  };
}

/** Used by the flows barrel (the live engine) and by the flow tests (stand-in drivers and a temp store). */
export function createFlowEngine(drivers: FlowDrivers, store: ReturnType<typeof createFlowStore>, files: typeof flowFiles) {
  const flows = new Map<string, FlowRecord>();
  // Bumped on every start of a step; a turn that returns for an older attempt is ignored.
  const attempts = new Map<string, number>();
  // Steps whose next start asks only for the missing result block.
  const reminders = new Set<string>();
  // Write steps retried because the document was missing: it may have arrived since.
  const maybeWritten = new Set<string>();
  let loaded = false;

  const key = (flow: FlowRecord, step: FlowStep) => `${flow.id}:${step.id}`;

  function load(): void {
    if (loaded) return;
    loaded = true;
    for (const flow of store.loadFlows()) {
      // Flows stored before the document time was kept.
      if (flow.documentSeenAt === undefined) flow.documentSeenAt = files.modifiedAt(flow.documentPath);
      flows.set(flow.id, flow);
    }
  }

  function touch(flow: FlowRecord): void {
    flow.updatedAt = nowIso();
    if (!ENDED.has(flow.state) && flow.state !== 'awaiting_approval') {
      const blocked = flow.steps.some((step) => step.role !== 'approve' && (step.state === 'needs_you' || step.state === 'failed'));
      const approved = flow.steps.some((step) => step.role === 'next');
      flow.state = blocked ? 'needs_you' : approved ? 'doing_next' : 'running';
    }
    try {
      store.saveFlow(flow);
    } catch (error) {
      console.error('[flows] could not save flow', { id: flow.id, error: (error as Error).message });
    }
    try {
      drivers.broadcast(flow);
    } catch { /* a client push must never break the flow */ }
  }

  function flowDir(flow: FlowRecord): string {
    return path.join(flow.projectPath, '.flows', flow.id);
  }

  /** Keeps what the server read from a turn next to the project, for people and agents to read later. Best effort. */
  async function saveArtifact(flow: FlowRecord, name: string, text: string): Promise<void> {
    try {
      await files.write(path.join(flowDir(flow), name), text);
    } catch (error) {
      console.warn('[flows] could not write flow file', { id: flow.id, name, error: (error as Error).message });
    }
  }

  async function promptContext(flow: FlowRecord) {
    const knowledge = await readProjectKnowledge(flow.projectPath, files);
    return {
      projectName: flow.projectName,
      projectPath: flow.projectPath,
      documentPath: flow.documentPath,
      task: flow.task,
      knowledgePath: knowledge.path,
      knowledgeText: knowledge.source === 'PROJECT.md' ? knowledge.text : null,
      derived: knowledge.source === 'derived' ? { text: knowledge.derivedText, sources: knowledge.sources } : null,
    };
  }

  async function buildPrompt(flow: FlowRecord, step: FlowStep): Promise<string> {
    if (step.role === 'next') {
      return buildNextPrompt(flow.documentPath, flow.afterApproval ?? '', (attempts.get(key(flow, step)) ?? 1) > 1);
    }
    if (reminders.delete(key(flow, step)) && step.role !== 'approve') {
      return buildResultReminder(step.role, flow.documentPath);
    }
    const context = await promptContext(flow);
    if (step.role === 'write') return buildWritePrompt(context);
    if (step.role === 'review') {
      const participant = participantOf(flow, step);
      return buildReviewPrompt(context, {
        canReadFolder: participant.sameProject,
        documentText: (await files.read(flow.documentPath)) ?? '',
        round: step.round,
        note: flow.roundNote,
        earlier: flow.findings.filter((finding) => finding.round < step.round),
      });
    }
    return buildFixPrompt(context, flow.findings.filter((finding) => finding.round === step.round), flow.roundNote);
  }

  function setNeeds(flow: FlowRecord, step: FlowStep, needs: FlowStepNeeds): void {
    const wasWaiting = step.state === 'needs_you' && step.needs?.kind === needs.kind;
    step.state = 'needs_you';
    step.needs = needs;
    touch(flow);
    if (!wasWaiting) {
      try {
        drivers.notify(flow, 'needs_you', `${step.who}: ${needs.message}`, step.sessionId);
      } catch { /* a push must never break the flow */ }
    }
  }

  async function finishStep(flow: FlowRecord, step: FlowStep, outcome: FlowTurnOutcome): Promise<void> {
    const participant = participantOf(flow, step);
    if (outcome.needs) {
      setNeeds(flow, step, outcome.needs);
      return;
    }
    if (step.role === 'next') {
      const reply = (outcome.finalText ?? outcome.text).trim();
      flow.nextResult = reply ? reply.slice(0, NEXT_RESULT_MAX) : null;
      step.state = 'done';
      step.needs = null;
      step.endedAt = nowIso();
      flow.state = 'approved';
      flow.endedAt = step.endedAt;
      touch(flow);
      try {
        drivers.notify(flow, 'done', `${flow.title}: ${participant.name} has finished what you asked for after the approval.`, null);
      } catch { /* a push must never break the flow */ }
      await saveArtifact(flow, 'after-approval.md', outcome.text);
      await closeFresh(flow, [flow.writer]);
      return;
    }
    const done = (note: string | null) => {
      step.state = 'done';
      step.needs = null;
      step.note = note;
      step.endedAt = nowIso();
      touch(flow);
    };
    const noResult = (message: string) => {
      reminders.add(key(flow, step));
      setNeeds(flow, step, { kind: 'no_result', message });
    };

    if (step.role === 'write') {
      const text = await files.read(flow.documentPath);
      if (text === null || text.trim() === '') {
        noResult(`The turn ended but ${path.basename(flow.documentPath)} was not written. Open the chat to see why, then retry.`);
        return;
      }
      flow.documentSeenAt = files.modifiedAt(flow.documentPath) ?? nowIso();
      done(null);
      return;
    }

    if (step.role === 'review') {
      const found = parseFindings(outcome.text);
      if (found === null) {
        noResult('The turn ended without a list of findings. Open the chat to see what was said, then retry.');
        return;
      }
      let next = flow.findings.reduce((max, finding) => Math.max(max, Number(finding.id.slice(1)) || 0), 0);
      for (const text of found) {
        next += 1;
        flow.findings.push({ id: `F${next}`, round: step.round, text, by: participant.name, fixed: null, note: null });
      }
      await saveArtifact(flow, `round-${step.round}-review-${step.participant + 1}-${slugify(participant.name)}.md`, outcome.text);
      done(found.length === 1 ? '1 finding' : `${found.length} findings`);
      return;
    }

    const current = flow.findings.filter((finding) => finding.round === step.round);
    const report = parseFixReport(outcome.text, current.map((finding) => finding.id));
    if (!report) {
      noResult('The turn ended without a result per finding. Open the chat to see what was said, then retry.');
      return;
    }
    for (const finding of current) {
      const result = report.results.get(finding.id);
      if (!result) continue;
      finding.fixed = result.fixed;
      finding.note = result.note;
    }
    flow.changes = report.changes;
    flow.documentSeenAt = files.modifiedAt(flow.documentPath) ?? nowIso();
    await saveArtifact(flow, `round-${step.round}-report.md`, outcome.text);
    const fixed = current.filter((finding) => finding.fixed === true).length;
    done(`${fixed} of ${current.length} fixed`);
  }

  function startStep(flow: FlowRecord, step: FlowStep): void {
    const attempt = (attempts.get(key(flow, step)) ?? 0) + 1;
    attempts.set(key(flow, step), attempt);
    const current = () => attempts.get(key(flow, step)) === attempt && !ENDED.has(flow.state);
    const participant = participantOf(flow, step);
    const role = step.participant < 0 ? 'writer' : 'reviewer';

    step.state = 'working';
    step.needs = null;
    step.note = null;
    step.startedAt = nowIso();
    step.endedAt = null;
    step.sessionId = participant.sessionId;
    touch(flow);

    void (async () => {
      try {
        // The document's name was free when the flow started, so a file there now
        // is the writer's: a retry goes on with it instead of writing it again.
        if (maybeWritten.delete(key(flow, step)) && (await files.read(flow.documentPath))?.trim()) {
          if (!current()) return;
          reminders.delete(key(flow, step));
          await finishStep(flow, step, { ok: true, text: '', needs: null });
          if (current()) advance(flow);
          return;
        }
        if (participant.kind === 'fresh' && !participant.sessionId) {
          participant.sessionId = await drivers.openFresh(flow, participant, role, Math.max(0, step.participant));
          if (!current()) return;
          step.sessionId = participant.sessionId;
          touch(flow);
        }
        const prompt = await buildPrompt(flow, step);
        if (!current()) return;
        const outcome = await drivers.runTurn(flow, participant, role, prompt, {
          onNeeds: (needs) => {
            if (current() && (step.state === 'working' || step.state === 'needs_you')) setNeeds(flow, step, needs);
          },
          onCleared: () => {
            if (current() && step.state === 'needs_you' && (step.needs?.kind === 'permission' || step.needs?.kind === 'question')) {
              step.state = 'working';
              step.needs = null;
              touch(flow);
            }
          },
        });
        if (!current()) return;
        await finishStep(flow, step, outcome);
      } catch (error) {
        if (!current()) return;
        setNeeds(flow, step, { kind: 'error', message: (error as Error).message || 'The step failed.' });
      }
      if (current()) advance(flow);
    })();
  }

  function advance(flow: FlowRecord): void {
    if (ENDED.has(flow.state) || flow.state === 'awaiting_approval') return;
    const next = flow.steps.find((step) => step.role === 'next');
    if (next) {
      if (next.state === 'waiting') startStep(flow, next);
      return;
    }
    const steps = flow.steps.filter((step) => step.round === flow.round);
    const write = flow.steps.find((step) => step.role === 'write');
    if (write && write.state !== 'done') {
      if (write.state === 'waiting') startStep(flow, write);
      return;
    }
    const reviews = steps.filter((step) => step.role === 'review');
    for (const review of reviews) {
      if (review.state === 'waiting') startStep(flow, review);
    }
    if (!reviews.every((review) => review.state === 'done')) return;

    const fix = steps.find((step) => step.role === 'fix');
    if (fix && fix.state === 'waiting') {
      if (flow.findings.some((finding) => finding.round === flow.round)) {
        startStep(flow, fix);
        return;
      }
      fix.state = 'done';
      fix.note = 'No findings — nothing to fix';
      fix.startedAt = nowIso();
      fix.endedAt = fix.startedAt;
      flow.changes = [];
    }
    if (fix && fix.state !== 'done') return;

    const approve = steps.find((step) => step.role === 'approve');
    if (approve) {
      approve.state = 'needs_you';
      approve.startedAt = nowIso();
    }
    flow.state = 'awaiting_approval';
    touch(flow);
    try {
      drivers.notify(flow, 'ready', `${flow.title} is ready for your approval.`, null);
    } catch { /* a push must never break the flow */ }
  }

  function addRoundSteps(flow: FlowRecord, round: number, withWrite: boolean): void {
    let next = flow.steps.length;
    const add = (role: keyof typeof STEP_TITLES, participant: number, who: string) => {
      next += 1;
      flow.steps.push({
        id: `s${next}`, role, round, title: STEP_TITLES[role], who, participant,
        state: 'waiting', sessionId: null, startedAt: null, endedAt: null, note: null, needs: null,
      });
    };
    if (withWrite) add('write', -1, flow.writer.name);
    flow.reviewers.forEach((reviewer, index) => add('review', index, reviewer.name));
    add('fix', -1, flow.writer.name);
    add('approve', -1, 'Nothing is final before this');
  }

  async function uniqueDocumentPath(projectPath: string, title: string): Promise<string> {
    const stem = slugify(title);
    for (let n = 1; n < 100; n += 1) {
      const candidate = path.join(projectPath, `${stem}${n === 1 ? '' : `-${n}`}.md`);
      const takenByFlow = [...flows.values()].some((flow) => flow.documentPath === candidate);
      if (!takenByFlow && !(await files.exists(candidate))) return candidate;
    }
    return path.join(projectPath, `${stem}-${randomBytes(3).toString('hex')}.md`);
  }

  function require(id: string, userId: string | number | null): FlowRecord {
    load();
    const flow = flows.get(id);
    // Another user's flow answers exactly like a missing one.
    if (!flow || String(flow.owner.userId ?? '') !== String(userId ?? '')) {
      throw new AppError('This flow does not exist.', { code: 'FLOW_NOT_FOUND', statusCode: 404 });
    }
    return flow;
  }

  async function closeFresh(flow: FlowRecord, participants: FlowParticipant[] = [flow.writer, ...flow.reviewers]): Promise<void> {
    for (const participant of participants) {
      if (participant.kind !== 'fresh') continue;
      try {
        await drivers.closeFresh(flow, participant);
      } catch (error) {
        console.warn('[flows] could not close a fresh session', { id: flow.id, error: (error as Error).message });
      }
    }
  }

  return {
    /** Every session a flow has started itself, so they are not offered as sessions to go on with. Consumer: flows service. */
    startedSessions(): Set<string> {
      load();
      return new Set([...flows.values()].flatMap((flow) => [flow.writer, ...flow.reviewers])
        .flatMap((participant) => (participant.kind === 'fresh' && participant.sessionId ? [participant.sessionId] : [])));
    },

    /** Flows of one user, newest first; of one project when `projectId` is given. Consumer: flows routes, flow projects service. */
    list(userId: string | number | null, projectId?: string | null): FlowRecord[] {
      load();
      return [...flows.values()]
        .filter((flow) => String(flow.owner.userId ?? '') === String(userId ?? ''))
        .filter((flow) => !projectId || flow.projectId === projectId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    get: require,
    toWire,

    /** Session ids of existing agents that take part in a flow that has not ended. Consumer: flows service (PARTICIPANT_BUSY). */
    busyAgentSessions(): Set<string> {
      load();
      const busy = new Set<string>();
      for (const flow of flows.values()) {
        if (ENDED.has(flow.state)) continue;
        for (const participant of [flow.writer, ...flow.reviewers]) {
          if (participant.kind !== 'fresh' && participant.sessionId) busy.add(participant.sessionId);
        }
      }
      return busy;
    },

    async create(input: CreateFlowInput): Promise<FlowRecord> {
      load();
      const task = input.task.trim();
      if (!task) throw new AppError('Say what the writer should write.', { code: 'TASK_REQUIRED', statusCode: 400 });
      if (input.reviewers.length === 0) {
        throw new AppError('Pick at least one reviewer.', { code: 'REVIEWER_REQUIRED', statusCode: 400 });
      }
      if (input.reviewers.length > MAX_REVIEWERS) {
        throw new AppError(`A flow takes at most ${MAX_REVIEWERS} reviewers.`, { code: 'TOO_MANY_REVIEWERS', statusCode: 400 });
      }
      const title = (input.title ?? '').trim() || titleFromTask(task);
      const createdAt = nowIso();
      const flow: FlowRecord = {
        id: randomBytes(4).toString('hex'),
        projectId: input.project.id,
        projectPath: input.project.path,
        projectName: input.project.name,
        title,
        task,
        afterApproval: input.afterApproval ?? null,
        nextResult: null,
        state: 'running',
        round: 1,
        roundNote: null,
        writer: input.writer,
        reviewers: input.reviewers,
        steps: [],
        findings: [],
        changes: [],
        documentPath: await uniqueDocumentPath(input.project.path, title),
        documentSeenAt: null,
        createdAt,
        updatedAt: createdAt,
        endedAt: null,
        owner: input.owner,
      };
      addRoundSteps(flow, 1, true);
      flows.set(flow.id, flow);
      void saveArtifact(flow, 'task.md', `# ${title}\n\n${task}\n\nDocument: ${flow.documentPath}\n`);
      touch(flow);
      advance(flow);
      return flow;
    },

    /** `afterApproval`: undefined keeps the flow's own text, null means nothing happens after the approval. */
    approve(id: string, userId: string | number | null, afterApproval?: string | null): FlowRecord {
      const flow = require(id, userId);
      if (flow.state !== 'awaiting_approval') {
        throw new AppError('This flow is not waiting for your approval.', { code: 'FLOW_NOT_AWAITING_APPROVAL', statusCode: 409 });
      }
      const approve = flow.steps.find((step) => step.role === 'approve' && step.round === flow.round);
      if (approve) {
        approve.state = 'done';
        approve.endedAt = nowIso();
        approve.note = 'Approved';
      }
      if (afterApproval !== undefined) flow.afterApproval = afterApproval;
      if (flow.afterApproval) {
        flow.steps.push({
          id: `s${flow.steps.length + 1}`, role: 'next', round: flow.round, title: nextStepTitle(flow.afterApproval),
          who: flow.writer.name, participant: -1, state: 'waiting', sessionId: flow.writer.sessionId,
          startedAt: null, endedAt: null, note: null, needs: null,
        });
        flow.state = 'doing_next';
        advance(flow);
        // The reviewers are done; the writer's session stays open for the next step.
        void closeFresh(flow, flow.reviewers);
        return flow;
      }
      flow.state = 'approved';
      flow.endedAt = nowIso();
      touch(flow);
      // Tell the writer, then release the fresh sessions. The flow is already final;
      // nothing here can change its state.
      void (async () => {
        try {
          await drivers.runTurn(flow, flow.writer, 'writer', buildApprovedPrompt(flow.documentPath), { onNeeds: () => {}, onCleared: () => {} });
        } catch { /* the approval stands whether or not the writer heard it */ }
        await closeFresh(flow);
      })();
      return flow;
    },

    anotherRound(id: string, userId: string | number | null, note: string | null): FlowRecord {
      const flow = require(id, userId);
      if (flow.state !== 'awaiting_approval') {
        throw new AppError('This flow is not waiting for your approval.', { code: 'FLOW_NOT_AWAITING_APPROVAL', statusCode: 409 });
      }
      const approve = flow.steps.find((step) => step.role === 'approve' && step.round === flow.round);
      if (approve) {
        approve.state = 'done';
        approve.endedAt = nowIso();
        approve.note = 'Another round';
      }
      flow.round += 1;
      flow.roundNote = note && note.trim() ? note.trim().slice(0, 4000) : null;
      flow.changes = [];
      addRoundSteps(flow, flow.round, false);
      flow.state = 'running';
      touch(flow);
      advance(flow);
      return flow;
    },

    async stop(id: string, userId: string | number | null): Promise<FlowRecord> {
      const flow = require(id, userId);
      if (ENDED.has(flow.state)) return flow;
      const active = flow.steps.filter((step) => step.role !== 'approve' && (step.state === 'working' || step.state === 'needs_you'));
      flow.state = 'stopped';
      flow.endedAt = nowIso();
      for (const step of active) {
        step.state = 'failed';
        step.needs = null;
        step.note = 'Stopped';
        step.endedAt = flow.endedAt;
      }
      touch(flow);
      for (const step of active) {
        try {
          await drivers.abortTurn(flow, participantOf(flow, step));
        } catch { /* stopping is best effort per participant */ }
      }
      await closeFresh(flow);
      return flow;
    },

    retry(id: string, userId: string | number | null, stepId: string | null): FlowRecord {
      const flow = require(id, userId);
      if (ENDED.has(flow.state)) {
        throw new AppError('This flow has ended.', { code: 'FLOW_ENDED', statusCode: 409 });
      }
      const targets = flow.steps.filter((step) => step.role !== 'approve'
        && (step.state === 'needs_you' || step.state === 'failed')
        && (!stepId || step.id === stepId));
      if (targets.length === 0) {
        throw new AppError('No step of this flow is waiting for a retry.', { code: 'NOTHING_TO_RETRY', statusCode: 409 });
      }
      for (const step of targets) {
        // Any turn still running for the old attempt is ignored from here on.
        attempts.set(key(flow, step), (attempts.get(key(flow, step)) ?? 0) + 1);
        if (step.role === 'write' && step.needs?.kind === 'no_result') maybeWritten.add(key(flow, step));
        step.state = 'waiting';
        step.needs = null;
      }
      touch(flow);
      advance(flow);
      return flow;
    },

    remove(id: string, userId: string | number | null): void {
      const flow = require(id, userId);
      if (!ENDED.has(flow.state)) {
        throw new AppError('Stop the flow before deleting it.', { code: 'FLOW_STILL_ACTIVE', statusCode: 409 });
      }
      flows.delete(id);
      store.deleteFlow(id);
    },

    /**
     * Called once at server start: a step that was mid-turn when the server went
     * down cannot be picked up again, so it waits for the person; steps that had
     * not started yet go on by themselves. Consumer: flows barrel.
     */
    resumeAfterRestart(): void {
      load();
      for (const flow of flows.values()) {
        if (ENDED.has(flow.state) || flow.state === 'awaiting_approval') continue;
        for (const step of flow.steps) {
          const midTurn = step.state === 'working'
            || (step.state === 'needs_you' && step.role !== 'approve' && (step.needs?.kind === 'permission' || step.needs?.kind === 'question'));
          if (midTurn) {
            step.state = 'needs_you';
            step.needs = { kind: 'interrupted', message: 'The server restarted while this step was running. Retry the step.' };
          }
        }
        touch(flow);
        advance(flow);
      }
    },
  };
}
