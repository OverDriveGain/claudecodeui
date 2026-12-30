import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { createFlowEngine } from '@/modules/flows/services/flow-engine.service.js';
import { flowFiles } from '@/modules/flows/services/flow-files.service.js';
import { parseAntigravityModels, parseOpencodeModels } from '@/modules/flows/services/flow-models.service.js';
import { parseCodexCatalog } from '@/modules/providers/index.js';
import { createFlowProjectsService } from '@/modules/flows/services/flow-projects.service.js';
import { createFlowStore } from '@/modules/flows/services/flow-store.service.js';
import { parseFindings, parseFixReport, plainError, slugify, titleFromTask } from '@/modules/flows/services/flow-text.service.js';
import type { FlowDrivers, FlowParticipant, FlowRecord, FlowTurnHooks, FlowTurnOutcome } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type Turn = { participant: FlowParticipant; role: string; prompt: string; hooks: FlowTurnHooks; resolve(outcome: FlowTurnOutcome): void };

let root = '';
let projectPath = '';
let turns: Turn[] = [];
let notices: Array<{ kind: string; message: string; sessionId: string | null }> = [];
let opened: string[] = [];
let closed: string[] = [];
let aborted: string[] = [];

const owner = { userId: 1, agentAllowRaw: null, agentDenyRaw: null, linuxUser: null };
const ok = (text: string): FlowTurnOutcome => ({ ok: true, text, needs: null });
const tick = () => new Promise((resolve) => { setImmediate(resolve); });
const agent = (name: string, sameProject = true): FlowParticipant =>
  ({ kind: 'agent', provider: 'claude', model: null, name, sessionId: `cse_${name}`, sameProject });
const fresh = (provider: string): FlowParticipant =>
  ({ kind: 'fresh', provider, model: null, name: `new ${provider} session`, sessionId: null, sameProject: true });

function drivers(): FlowDrivers {
  return {
    async openFresh(_flow, participant) {
      opened.push(participant.name);
      return `fresh-${opened.length}`;
    },
    async closeFresh(_flow, participant) {
      closed.push(participant.name);
    },
    runTurn(_flow, participant, role, prompt, hooks) {
      return new Promise<FlowTurnOutcome>((resolve) => {
        turns.push({ participant, role, prompt, hooks, resolve });
      });
    },
    async abortTurn(_flow, participant) {
      aborted.push(participant.name);
    },
    notify(_flow, kind, message, sessionId) {
      notices.push({ kind, message, sessionId });
    },
    broadcast() {},
  };
}

function makeEngine() {
  return createFlowEngine(drivers(), createFlowStore(path.join(root, 'store')), flowFiles);
}

function start(engine: ReturnType<typeof makeEngine>, reviewers: FlowParticipant[], writer: FlowParticipant = agent('writer')): Promise<FlowRecord> {
  return engine.create({
    project: { id: 'p1', path: projectPath, name: 'Demo' },
    title: 'Pairing requirements',
    task: 'Write the requirements for QR pairing.',
    writer,
    reviewers,
    owner,
  });
}

/** Answers the newest open turn of a participant. */
async function answer(name: string, outcome: FlowTurnOutcome, before?: () => void): Promise<Turn> {
  const index = turns.findIndex((turn) => turn.participant.name === name);
  assert.ok(index >= 0, `no open turn for ${name}`);
  const [turn] = turns.splice(index, 1);
  before?.();
  turn.resolve(outcome);
  await tick();
  await tick();
  return turn;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'flows-test-'));
  projectPath = path.join(root, 'project');
  fs.mkdirSync(projectPath);
  fs.writeFileSync(path.join(projectPath, 'PROJECT.md'), 'Rule one: be testable.');
  turns = [];
  notices = [];
  opened = [];
  closed = [];
  aborted = [];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('a flow runs write → reviews in parallel → fix → stops for approval', async () => {
  const engine = makeEngine();
  const flow = await start(engine, [fresh('codex'), agent('outsider', false)]);
  await tick();

  assert.equal(flow.documentPath, path.join(projectPath, 'pairing-requirements.md'));
  assert.deepEqual(flow.steps.map((step) => [step.role, step.state]), [
    ['write', 'working'], ['review', 'waiting'], ['review', 'waiting'], ['fix', 'waiting'], ['approve', 'waiting'],
  ]);
  assert.equal(turns.length, 1);
  assert.match(turns[0].prompt, /PROJECT\.md first/);
  assert.match(turns[0].prompt, /pairing-requirements\.md/);

  await answer('writer', ok('Done.\nDRAFT WRITTEN'), () => fs.writeFileSync(flow.documentPath, '# Pairing\nThe code expires after 5 minutes.'));

  // Both reviewers are asked at once; the fresh one got a session first.
  assert.deepEqual(turns.map((turn) => turn.participant.name).sort(), ['new codex session', 'outsider']);
  assert.deepEqual(opened, ['new codex session']);
  const insider = turns.find((turn) => turn.participant.name === 'new codex session');
  const outsider = turns.find((turn) => turn.participant.name === 'outsider');
  assert.match(insider?.prompt ?? '', /Read the document: /);
  assert.doesNotMatch(insider?.prompt ?? '', /expires after 5 minutes/);
  assert.match(outsider?.prompt ?? '', /expires after 5 minutes/, 'a reviewer outside the folder gets the document text');
  assert.match(outsider?.prompt ?? '', /Rule one: be testable/, 'and the PROJECT.md text');

  await answer('outsider', ok('Looked at it.\n\nFINDINGS\n- Nothing says what happens when two phones scan the same code.\n- No requirement for removing a paired phone.\nEND'));
  assert.equal(flow.state, 'running');
  assert.equal(turns.length, 1, 'the fix waits for every reviewer');
  await answer('new codex session', ok('**FINDINGS**\n1. The 5-minute expiry contradicts "pairing can be resumed later".\nEND'));

  assert.deepEqual(flow.findings.map((finding) => [finding.id, finding.by]), [
    ['F1', 'outsider'], ['F2', 'outsider'], ['F3', 'new codex session'],
  ]);
  assert.equal(turns.length, 1);
  assert.match(turns[0].prompt, /F3 \(by new codex session\): The 5-minute expiry/);

  await answer('writer', ok('RESULTS\nF1: fixed — added a rule for a second scan\nF2: not fixed — out of scope for pairing\nF3: same as F1\nCHANGES\n- New section "Second scan"\n- Expiry wording aligned\nEND'));

  assert.equal(flow.state, 'awaiting_approval');
  assert.deepEqual(flow.findings.map((finding) => finding.fixed), [true, false, true]);
  assert.equal(flow.findings[1].note, 'out of scope for pairing');
  assert.deepEqual(flow.changes, ['New section "Second scan"', 'Expiry wording aligned']);
  assert.equal(flow.steps.at(-1)?.state, 'needs_you');
  assert.deepEqual(notices.map((notice) => notice.kind), ['ready']);
  assert.ok(fs.existsSync(path.join(projectPath, '.flows', flow.id, 'round-1-report.md')));

  const wire = engine.toWire(flow, true) as Record<string, unknown>;
  assert.equal(wire.owner, undefined, 'the owner context never leaves the server');
  assert.equal(wire.needsYou, null);

  engine.approve(flow.id, 1);
  assert.equal(flow.state, 'approved');
  await tick();
  assert.match(turns[0].prompt, /approved the document/);
  await answer('writer', ok('ok'));
  assert.deepEqual(closed, ['new codex session'], 'fresh sessions are released after approval');
});

test('another round reviews the revised document with the note and the earlier outcome', async () => {
  const engine = makeEngine();
  const flow = await start(engine, [agent('rev')]);
  await tick();
  await answer('writer', ok('DRAFT WRITTEN'), () => fs.writeFileSync(flow.documentPath, 'v1'));
  await answer('rev', ok('FINDINGS\n- Missing failure case.\nEND'));
  await answer('writer', ok('RESULTS\nF1: fixed — added it\nCHANGES\n- failure case\nEND'));
  assert.equal(flow.state, 'awaiting_approval');

  engine.anotherRound(flow.id, 1, 'Check the expiry numbers.');
  await tick();
  assert.equal(flow.round, 2);
  assert.equal(flow.state, 'running');
  assert.equal(flow.steps.filter((step) => step.role === 'write').length, 1, 'no second write step');
  assert.match(turns[0].prompt, /round 2/);
  assert.match(turns[0].prompt, /F1: Missing failure case\. \[fixed — added it\]/);
  assert.match(turns[0].prompt, /Check the expiry numbers/);

  await answer('rev', ok('FINDINGS\n- none\nEND'));
  assert.equal(flow.state, 'awaiting_approval', 'a round without findings needs no fix turn');
  assert.equal(flow.steps.find((step) => step.role === 'fix' && step.round === 2)?.note, 'No findings — nothing to fix');
  assert.throws(() => engine.anotherRound('nope', 1, null), (error: unknown) => error instanceof AppError && error.code === 'FLOW_NOT_FOUND');
  assert.throws(() => engine.get(flow.id, 2), (error: unknown) => error instanceof AppError && error.code === 'FLOW_NOT_FOUND', 'another user cannot see it');
});

test('a participant that cannot go on turns the step into "needs you" instead of hanging', async () => {
  const engine = makeEngine();
  const flow = await start(engine, [agent('rev')]);
  await tick();

  // A permission prompt: needs you with the session, and it clears by itself.
  turns[0].hooks.onNeeds({ kind: 'permission', message: 'Waiting for your permission: Write' });
  assert.equal(flow.state, 'needs_you');
  assert.deepEqual((engine.toWire(flow, false) as { needsYou: unknown }).needsYou, {
    stepId: 's1', sessionId: 'cse_writer', kind: 'permission', message: 'Waiting for your permission: Write',
  });
  assert.deepEqual(notices.map((notice) => [notice.kind, notice.sessionId]), [['needs_you', 'cse_writer']]);
  turns[0].hooks.onCleared();
  assert.equal(flow.state, 'running');

  // The turn ends, but the file was never written.
  await answer('writer', ok('Should the code be numeric?'));
  assert.equal(flow.steps[0].state, 'needs_you');
  assert.equal(flow.steps[0].needs?.kind, 'no_result');
  assert.equal(turns.length, 0, 'nothing else starts');

  engine.retry(flow.id, 1, 's1');
  await tick();
  assert.match(turns[0].prompt, /waiting for your draft/, 'a retry after a missing result only asks for the result');
  await answer('writer', ok('DRAFT WRITTEN'), () => fs.writeFileSync(flow.documentPath, 'v1'));

  // A reviewer hits a usage limit, then answers without a findings block.
  await answer('rev', { ok: false, text: '', needs: { kind: 'limit', message: 'Usage limit reached.' } });
  assert.equal(flow.state, 'needs_you');
  assert.equal(flow.steps[1].needs?.kind, 'limit');
  engine.retry(flow.id, 1, null);
  await tick();
  await answer('rev', ok('I think it is fine overall.'));
  assert.equal(flow.steps[1].needs?.kind, 'no_result');
  assert.throws(() => engine.approve(flow.id, 1), (error: unknown) => error instanceof AppError && error.code === 'FLOW_NOT_AWAITING_APPROVAL');
});

test('after approval the writer does the next step in its own session; the flow ends when that is done', async () => {
  const engine = makeEngine();
  const flow = await engine.create({
    project: { id: 'p1', path: projectPath, name: 'Demo' }, title: 'Video plan', task: 'Write the plan.',
    afterApproval: 'Make the video', writer: fresh('claude'), reviewers: [fresh('codex')], owner,
  });
  await tick();
  await tick();
  await answer('new claude session', ok('DRAFT WRITTEN'), () => fs.writeFileSync(flow.documentPath, 'v1'));
  await answer('new codex session', ok('FINDINGS\n- none\nEND'));
  assert.equal(flow.state, 'awaiting_approval');
  const session = flow.writer.sessionId;

  // The text can be replaced at the approval.
  engine.approve(flow.id, 1, 'Make the video from this plan and keep it under one minute, with captions in English');
  assert.equal(flow.state, 'doing_next');
  assert.equal(flow.endedAt, null);
  const step = flow.steps.at(-1);
  assert.equal(step?.role, 'next');
  assert.equal(step?.title, 'Then: Make the video from this plan and keep it under one minute…');
  await tick();
  assert.deepEqual(closed, ['new codex session'], 'the writer stays open');
  assert.equal(turns[0].participant.sessionId, session);
  assert.equal(turns[0].role, 'writer');
  assert.match(turns[0].prompt, /is approved and final.*Now do this: Make the video from this plan/);

  await answer('new claude session', { ok: false, text: '', needs: { kind: 'limit', message: 'Usage limit reached.' } });
  assert.equal(flow.state, 'needs_you');
  engine.retry(flow.id, 1, null);
  assert.equal(flow.state, 'doing_next');
  await tick();
  assert.match(turns[0].prompt, /do not repeat finished work/);
  await answer('new claude session', { ok: true, text: 'Working.\n\nVideo is in out.mp4', finalText: 'Video is in out.mp4', needs: null });
  assert.equal(flow.state, 'approved');
  assert.ok(flow.endedAt);
  const wire = engine.toWire(flow, false) as Record<string, unknown>;
  assert.equal(wire.nextResult, 'Video is in out.mp4');
  assert.equal(notices.at(-1)?.kind, 'done');
  assert.deepEqual(closed, ['new codex session', 'new claude session']);
});

test('the step after approval can be cleared at approval, stopped, and survives a restart as a retry', async () => {
  const run = async (engine: ReturnType<typeof makeEngine>) => {
    const flow = await engine.create({
      project: { id: 'p1', path: projectPath, name: 'Demo' }, title: null, task: 'Write the plan.',
      afterApproval: 'Make the video', writer: agent('writer'), reviewers: [agent('rev')], owner,
    });
    await tick();
    await answer('writer', ok('DRAFT WRITTEN'), () => fs.writeFileSync(flow.documentPath, 'v1'));
    await answer('rev', ok('FINDINGS\n- none\nEND'));
    return flow;
  };
  const engine = makeEngine();
  const cleared = await run(engine);
  engine.approve(cleared.id, 1, null);
  assert.equal(cleared.state, 'approved');
  assert.equal(cleared.steps.some((step) => step.role === 'next'), false);
  turns = [];

  const stopped = await run(engine);
  engine.approve(stopped.id, 1);
  await tick();
  await engine.stop(stopped.id, 1);
  assert.equal(stopped.state, 'stopped');
  assert.deepEqual(aborted, ['writer']);
  turns = [];

  const interrupted = await run(engine);
  engine.approve(interrupted.id, 1);
  await tick();
  turns = [];
  const second = makeEngine();
  second.resumeAfterRestart();
  const restored = second.get(interrupted.id, 1);
  assert.equal(restored.state, 'needs_you');
  assert.equal(turns.length, 0);
  second.retry(restored.id, 1, null);
  await tick();
  assert.equal(restored.state, 'doing_next');
  assert.match(turns[0].prompt, /Now do this: Make the video/);
});

test('stop ends the flow, stops running turns, releases fresh sessions and ignores late answers', async () => {
  const engine = makeEngine();
  const flow = await start(engine, [fresh('claude')], fresh('codex'));
  await tick();
  await tick();
  const late = turns[0];
  await engine.stop(flow.id, 1);
  assert.equal(flow.state, 'stopped');
  assert.deepEqual(aborted, ['new codex session']);
  assert.deepEqual(closed.sort(), ['new claude session', 'new codex session']);
  late.resolve(ok('DRAFT WRITTEN'));
  await tick();
  assert.equal(flow.state, 'stopped');
  assert.equal(flow.steps[0].state, 'failed');
  assert.throws(() => engine.retry(flow.id, 1, null), (error: unknown) => error instanceof AppError && error.code === 'FLOW_ENDED');
  engine.remove(flow.id, 1);
  assert.equal(engine.list(1).length, 0);
});

test('after a server restart a step that was mid-turn waits for a retry; nothing is re-sent on its own', async () => {
  const first = makeEngine();
  const flow = await start(first, [agent('rev')]);
  await tick();
  assert.equal(turns.length, 1);
  turns = [];

  const second = makeEngine();
  second.resumeAfterRestart();
  await tick();
  const restored = second.get(flow.id, 1);
  assert.equal(restored.state, 'needs_you');
  assert.equal(restored.steps[0].needs?.kind, 'interrupted');
  assert.equal(turns.length, 0);
  second.retry(flow.id, 1, null);
  await tick();
  assert.equal(turns.length, 1);
  assert.match(turns[0].prompt, /You are the WRITER/);
});

test('reply readers accept the variants models produce', () => {
  assert.deepEqual(parseFindings('FINDINGS\n- a\n  continued\n* b\nEND\ntrailing'), ['a continued', 'b']);
  assert.deepEqual(parseFindings('## Findings:\n1) first\n2) second'), ['first', 'second']);
  assert.deepEqual(parseFindings('FINDINGS\n- none\nEND'), []);
  assert.deepEqual(parseFindings('FINDINGS\nnone\nEND'), []);
  assert.deepEqual(parseFindings('Some points:\n- loose one\n- loose two'), ['loose one', 'loose two']);
  assert.equal(parseFindings('All good, no list here.'), null);

  const report = parseFixReport('RESULTS\n- **F1**: Fixed - reworded\nF2 — not fixed: by design\nF3: same as F1\nF9: fixed — unknown id\nCHANGES\n- one\nEND', ['F1', 'F2', 'F3']);
  assert.ok(report);
  assert.deepEqual([...report.results.entries()].map(([id, result]) => [id, result.fixed]), [['F1', true], ['F2', false], ['F3', true]]);
  assert.equal(report.results.get('F2')?.note, 'by design');
  assert.deepEqual(report.changes, ['one']);
  assert.equal(parseFixReport('I fixed everything.', ['F1']), null);

  assert.equal(slugify('QR pairing — requirements!'), 'qr-pairing-requirements');
  assert.equal(slugify('???'), 'document');
  assert.equal(titleFromTask('Write the requirements for QR pairing: what the install command does.'), 'Requirements for QR pairing');
  assert.equal(titleFromTask('Write short requirements (max 25 lines) for a "forgot password" feature'), 'Short requirements');
  assert.equal(titleFromTask('Describe how the nightly export job for the billing data of the'), 'Describe how the nightly export job');
});

test('project names are readable and unique: a hidden home-base folder takes its parent\'s name', async () => {
  const cwds: Record<string, string> = {
    cse_a: '/p/claudecodeui/.agent',
    cse_b: '/p/environment/.agent',
    cxs_c: '/p/environment/.environment-codex-agent',
    cse_d: '/p/site',
    cse_e: '/q/site',
    cse_f: '/q/site',
  };
  const names: Record<string, string> = { cse_a: 'claude-code-cli-ui', cse_b: 'environment', cxs_c: 'environment-codex', cse_d: 'site', cse_e: 'site', cse_f: 'site-two' };
  const service = createFlowProjectsService(createFlowStore(path.join(root, 'store')), {
    listAgents: async () => Object.keys(cwds).map((id) => ({ id, title: names[id] })),
    agentCwd: async (id) => cwds[id],
    isHostedHere: () => true,
  });
  const projects = await service.list(1);
  assert.deepEqual(projects.map((project) => [project.name, project.path]).sort((x, y) => x[1].localeCompare(y[1])), [
    ['claudecodeui', '/p/claudecodeui/.agent'],
    ['environment', '/p/environment/.agent'],
    ['environment · environment-codex', '/p/environment/.environment-codex-agent'],
    ['site', '/p/site'],
    ['site (2)', '/q/site'],
  ]);
  assert.equal(new Set(projects.map((project) => project.id)).size, 5);
});

test('model lists are read from each program\'s own answer', () => {
  assert.deepEqual(parseCodexCatalog([
    '{"id":1,"result":{}}',
    '{"id":2,"result":{"data":[{"model":"a","displayName":"A","defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]},{"model":"b","displayName":"B","isDefault":true},{"model":"c","hidden":true}]}}',
  ].join('\n')), {
    OPTIONS: [{ value: 'a', label: 'A', effort: { default: 'low', values: [{ value: 'low' }, { value: 'high' }] } }, { value: 'b', label: 'B' }],
    DEFAULT: 'b',
  });
  assert.equal(parseCodexCatalog('{"id":2,"error":{"message":"no"}}'), null);

  const entry = (id: string, cost: number, released: string, status = 'active') =>
    `${id}\n${JSON.stringify({ name: id.toUpperCase(), status, release_date: released, cost: { output: cost } }, null, 2)}\n`;
  const open = parseOpencodeModels(entry('x/free', 0, '2026-12-01') + entry('x/strong', 5, '2026-08-01') + entry('x/old', 9, '2024-01-01', 'deprecated') + entry('x/older-free', 0, '2026-01-01'));
  assert.deepEqual(open.models.map((model) => model.value), ['x/strong', 'x/free', 'x/older-free']);
  assert.equal(open.defaultModel, 'x/strong');

  assert.deepEqual(parseAntigravityModels('Fetching available models...\nneon-high\tNeon (High)\nneon-low\tNeon (Low)\npro-max\tPro Max\n'), {
    models: [{ value: 'neon', label: 'Neon' }, { value: 'pro-max', label: 'Pro Max' }], defaultModel: 'neon',
  });
});

test('a program error is shown as the sentence inside it', () => {
  const inner = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'x' model is not supported." } });
  assert.equal(plainError(inner), "The 'x' model is not supported.");
  assert.equal(plainError(`unexpected status 400: ${inner}`), "The 'x' model is not supported.");
  assert.equal(plainError('Usage limit reached.'), 'Usage limit reached.');
  assert.equal(plainError('odd { text'), 'odd { text');
  assert.equal(plainError('Codex Exec exited with code 1: WARNING: proceeding {x}\nError: this setting is gone\n'), 'this setting is gone');
  assert.equal(plainError('Codex Exec exited with code 1: Reading prompt'), 'Codex Exec exited with code 1: Reading prompt');
});

test('retrying a missing draft goes on with the document when it arrived in the meantime', async () => {
  const engine = makeEngine();
  const flow = await start(engine, [fresh('codex')]);
  await tick();
  await answer('writer', ok('still working in the background'));
  assert.equal(flow.steps[0].needs?.kind, 'no_result');

  // Still missing: the writer is asked again.
  engine.retry(flow.id, 1, null);
  await tick();
  await tick();
  await answer('writer', ok('nothing yet'));
  assert.equal(flow.steps[0].needs?.kind, 'no_result');

  fs.writeFileSync(flow.documentPath, 'the late draft');
  engine.retry(flow.id, 1, null);
  await tick();
  await tick();
  await tick();
  assert.equal(flow.steps[0].state, 'done');
  assert.ok(!turns.some((turn) => turn.participant.name === 'writer'), 'the writer is not asked again');
  assert.equal(flow.steps[1].state, 'working');
});

test('an ordinary chat session writes in its own conversation: nothing is opened or closed for it', async () => {
  const engine = makeEngine();
  const chat: FlowParticipant = { kind: 'session', provider: 'claude', model: null, name: 'My chat', sessionId: 'chat-1', sameProject: true };
  const flow = await start(engine, [fresh('codex')], chat);
  await tick();
  assert.deepEqual(opened, []);
  assert.equal(flow.steps[0].sessionId, 'chat-1');
  assert.ok(engine.busyAgentSessions().has('chat-1'));
  assert.ok(!engine.startedSessions().has('chat-1'));
  await answer('My chat', ok('DRAFT WRITTEN'), () => fs.writeFileSync(flow.documentPath, 'draft'));
  assert.equal(flow.steps[0].state, 'done');
  assert.ok(engine.startedSessions().has(flow.reviewers[0].sessionId ?? ''), 'a session the flow opened is not offered again');
  await engine.stop(flow.id, 1);
  assert.ok(!closed.includes('My chat'));
  assert.ok(!engine.busyAgentSessions().has('chat-1'));
});
