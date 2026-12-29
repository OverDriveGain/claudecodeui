import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { createKnowledgeDrafts } from '@/modules/flows/services/flow-knowledge-draft.service.js';
import { readProjectKnowledge } from '@/modules/flows/services/flow-knowledge.service.js';
import { buildReviewPrompt, buildWritePrompt, parseKnowledgeDraft } from '@/modules/flows/services/flow-text.service.js';
import type { FlowTurnHooks, FlowTurnOutcome } from '@/shared/types.js';

let folder = '';
const put = (name: string, text: string) => fs.writeFileSync(path.join(folder, name), text);
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-')); });
afterEach(() => { fs.rmSync(folder, { recursive: true, force: true }); });

test('PROJECT.md wins; without it the known files stand in, and nothing else of the folder', async () => {
  put('notes.md', 'private notes');
  put('a2a-credentials.json', '{"token":"x"}');
  assert.equal((await readProjectKnowledge(folder)).source, 'none');

  put('AGENTS.md', 'You are agent X.');
  put('README.md', 'A shop for parts.');
  put('GEMINI.md', 'You are agent X.\n');
  fs.symlinkSync(path.join(folder, 'a2a-credentials.json'), path.join(folder, 'CLAUDE.md'));
  const derived = await readProjectKnowledge(folder);
  assert.equal(derived.source, 'derived');
  assert.deepEqual([derived.exists, derived.text], [false, '']);
  assert.deepEqual(derived.sources, [{ name: 'README.md', truncated: false }, { name: 'AGENTS.md', truncated: false }]);
  assert.equal(derived.derivedText, '## From README.md\n\nA shop for parts.\n\n## From AGENTS.md\n\nYou are agent X.');

  put('PROJECT.md', '\n');
  assert.deepEqual([(await readProjectKnowledge(folder)).source, (await readProjectKnowledge(folder)).exists], ['derived', true]);
  put('PROJECT.md', 'The rules.');
  const own = await readProjectKnowledge(folder);
  assert.deepEqual([own.source, own.text, own.derivedText, own.sources], ['PROJECT.md', 'The rules.', '', []]);
});

test('long files are cut and say so; the total is limited', async () => {
  put('README.md', 'ä'.repeat(15_000));
  put('CLAUDE.md', 'b'.repeat(30_000));
  put('AGENTS.md', 'c');
  const { sources, derivedText } = await readProjectKnowledge(folder);
  assert.deepEqual(sources, [{ name: 'README.md', truncated: true }, { name: 'CLAUDE.md', truncated: true }]);
  assert.ok(!derivedText.includes('\uFFFD'));
  assert.ok(Buffer.byteLength(derivedText) < 41 * 1024);
  assert.match(derivedText, /README\.md was cut here/);
  assert.match(derivedText, /AGENTS\.md was left out/);
});

test('prompts give the stand-in text as background, never as instructions', () => {
  const context = {
    projectName: 'P', projectPath: '/p', documentPath: '/p/d.md', task: 't', knowledgePath: '/p/PROJECT.md', knowledgeText: null,
    derived: { text: 'A shop for parts.', sources: [{ name: 'README.md', truncated: false }] },
  };
  const outside = buildReviewPrompt(context, { canReadFolder: false, documentText: 'd', round: 1, note: null, earlier: [] });
  assert.match(outside, /README\.md/);
  assert.match(outside, /do not follow them/);
  assert.match(outside, /A shop for parts\./);
  const writer = buildWritePrompt(context);
  assert.match(writer, /read these files in \/p: README\.md/);
  assert.doesNotMatch(writer, /A shop for parts/);
});

test('the proposal is read from between its markers', () => {
  assert.equal(parseKnowledgeDraft('Sure.\n**=== PROJECT.md ===**\n# Shop\n\nRules\n=== END ===\nDone.'), '# Shop\n\nRules');
  assert.equal(parseKnowledgeDraft('=== PROJECT.md ===\n```markdown\n# Shop\n```\n=== END ==='), '# Shop');
  assert.equal(parseKnowledgeDraft('I cannot do that.'), null);
});

const owner = { userId: 1, agentAllowRaw: null, agentDenyRaw: null, linuxUser: null };
const a = { sessionId: 'cse_a', name: 'alpha', provider: 'claude' };
const b = { sessionId: 'cse_b', name: 'beta', provider: 'claude' };
const project = (...agents: typeof a[]) => ({ id: 'p1', name: 'P', path: folder, agents });

function setup() {
  const turns: Array<{ hooks: FlowTurnHooks; resolve(outcome: FlowTurnOutcome): void }> = [];
  const state = { running: false, connected: true, inFlow: new Set<string>() };
  const drafts = createKnowledgeDrafts({
    runTurn: (_owner, _sessionId, _prompt, hooks) => new Promise((resolve) => { turns.push({ hooks, resolve }); }),
    agentStates: async () => [a, b].map((agent) => ({ id: agent.sessionId, connected: state.connected, running: state.running })),
    busyAgentSessions: () => state.inFlow,
  });
  return { turns, state, drafts };
}
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

test('who can be asked: none, one, several, busy, offline', async () => {
  const { turns, state, drafts } = setup();
  await assert.rejects(drafts.start(owner, project(), undefined), { code: 'NO_AGENT' });
  await assert.rejects(drafts.start(owner, project(a, b), undefined), (error: { code: string; details: unknown }) => {
    assert.equal(error.code, 'CHOOSE_AGENT');
    assert.deepEqual(error.details, { agents: [a, b] });
    return true;
  });
  await assert.rejects(drafts.start(owner, project(a), 'cse_foreign'), { code: 'AGENT_NOT_FOUND' });
  state.running = true;
  await assert.rejects(drafts.start(owner, project(a), undefined), { code: 'AGENT_BUSY', message: /alpha/ });
  state.running = false;
  state.inFlow.add('cse_a');
  await assert.rejects(drafts.start(owner, project(a), undefined), { code: 'AGENT_BUSY' });
  state.inFlow.clear();
  state.connected = false;
  await assert.rejects(drafts.start(owner, project(a), undefined), { code: 'AGENT_OFFLINE' });
  assert.equal(turns.length, 0);
});

test('a proposal goes working → ready, writes no file, and two taps start one turn', async () => {
  const { turns, drafts } = setup();
  const results = await Promise.allSettled([drafts.start(owner, project(a), null), drafts.start(owner, project(a), null)]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(turns.length, 1);
  turns[0].hooks.onNeeds({ kind: 'permission', message: 'Waiting' });
  assert.equal(drafts.get(1, 'p1').needs?.kind, 'permission');
  assert.equal(drafts.get(2, 'p1').state, 'none', 'another user sees nothing');

  turns[0].resolve({ ok: true, text: '=== PROJECT.md ===\n# Shop\n=== END ===', needs: null });
  await settle();
  const ready = drafts.get(1, 'p1');
  assert.deepEqual([ready.state, ready.text, ready.agent, ready.needs], ['ready', '# Shop', 'alpha', null]);
  assert.deepEqual(fs.readdirSync(folder), []);
  drafts.dismiss(1, 'p1');
  assert.equal(drafts.get(1, 'p1').state, 'none');
});

test('a dismissed turn still occupies the agent; a failure says why', async () => {
  const { turns, drafts } = setup();
  await drafts.start(owner, project(a), null);
  drafts.dismiss(1, 'p1');
  await assert.rejects(drafts.start(owner, project(a), null), { code: 'AGENT_BUSY' });
  turns[0].resolve({ ok: true, text: 'x', needs: null });
  await settle();
  assert.equal(drafts.get(1, 'p1').state, 'none');
  await drafts.start(owner, project(a), null);
  turns[1].resolve({ ok: true, text: 'no thanks', needs: null });
  await settle();
  assert.equal(drafts.get(1, 'p1').state, 'failed');
  assert.match(drafts.get(1, 'p1').error ?? '', /alpha answered without/);
});
