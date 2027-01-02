import assert from 'node:assert/strict';
import { test } from 'vitest';

import {
  findingLabel,
  flowMeta,
  flowStatus,
  knowledgeOrigin,
  latestFindings,
  plural,
  pollDelay,
  reviewerHint,
  shortPath,
  startHint,
  stepLabel,
} from './flowLabels';

test('stepLabel: the approve step reads "Your turn" only when the flow waits for approval', () => {
  assert.equal(stepLabel({ role: 'approve', state: 'waiting' }, 'running').label, 'Waiting');
  assert.equal(stepLabel({ role: 'approve', state: 'working' }, 'awaiting_approval').label, 'Your turn');
  assert.equal(stepLabel({ role: 'approve', state: 'done' }, 'approved').label, 'Done');
  assert.equal(stepLabel({ role: 'review', state: 'needs_you' }, 'needs_you').label, 'Needs you');
  assert.equal(stepLabel({ role: 'write', state: 'working' }, 'running').tone, 'working');
});

test('knowledgeOrigin names the files a derived text is taken from', () => {
  assert.equal(knowledgeOrigin({ source: 'PROJECT.md' }), 'PROJECT.md');
  assert.equal(
    knowledgeOrigin({ source: 'derived', sources: [{ name: 'README.md', truncated: false }, { name: 'AGENTS.md', truncated: true }] }),
    'Taken from: README.md, AGENTS.md (shortened)',
  );
  assert.equal(knowledgeOrigin({ source: 'none' }), 'Nothing written about this project yet.');
  assert.equal(knowledgeOrigin(undefined), '');
});

test('flow list texts', () => {
  assert.equal(flowStatus({ state: 'running', round: 2 }).label, 'Running · round 2');
  assert.equal(flowStatus({ state: 'awaiting_approval', round: 1 }).label, 'Waiting for your approval');
  const writer = { kind: 'agent' as const, provider: 'claude', name: 'mymu', sessionId: 'x' };
  assert.equal(flowMeta({ writer, reviewers: [writer] }), 'mymu writes · 1 reviewer');
  assert.equal(plural(0, 'flow'), '0 flows');
});

test('polling: fast while busy, slow while waiting for approval, off once ended', () => {
  assert.equal(pollDelay('running'), 3000);
  assert.equal(pollDelay('needs_you'), 3000);
  assert.equal(pollDelay('doing_next'), 3000);
  assert.equal(pollDelay('awaiting_approval'), 10000);
  assert.equal(pollDelay('approved'), null);
  assert.equal(pollDelay('stopped'), null);
});

test('latestFindings keeps only the newest round', () => {
  const f = (id: string, round: number) => ({ id, round, text: id, by: 'r', fixed: null });
  assert.deepEqual(latestFindings([f('F1', 1), f('F2', 2), f('F3', 2)]).map((x) => x.id), ['F2', 'F3']);
  assert.deepEqual(latestFindings(undefined), []);
  assert.equal(findingLabel(false).label, 'Not fixed');
  assert.equal(findingLabel(null).label, 'Not reported');
});

test('new-flow hints and paths', () => {
  assert.equal(reviewerHint(0), 'Pick one or more. They only criticise, in parallel.');
  assert.equal(reviewerHint(2), '2 picked. They only criticise, in parallel.');
  assert.equal(startHint(0, 'x', true), 'Pick at least one reviewer');
  assert.equal(startHint(1, '  ', true), 'Write the task first');
  assert.equal(startHint(1, 'x', true), '');
  assert.equal(shortPath('/home/someone/Projects/app'), '~/Projects/app');
  assert.equal(shortPath('/srv/app'), '/srv/app');
});
