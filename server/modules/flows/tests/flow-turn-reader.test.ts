import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTurnReader } from '@/modules/flows/services/flow-drivers.service.js';

function read(provider: string) {
  const seen: string[] = [];
  const reader = createTurnReader(
    { onNeeds: (needs) => seen.push(needs.kind), onCleared: () => seen.push('cleared') },
    (outcome) => seen.push(outcome.ok ? 'ok' : 'failed'),
  );
  return { seen, frame: (frame: Record<string, unknown>) => reader.onFrame({ provider, ...frame }) };
}

test('a waiting permission is not hidden by tools that run beside it', () => {
  const { seen, frame } = read('antigravity');
  frame({ kind: 'permission_request', requestId: 'a', toolName: 'read_file' });
  frame({ kind: 'permission_request', requestId: 'b', toolName: 'read_file' });
  frame({ kind: 'tool_result' });
  frame({ kind: 'permission_cancelled', requestId: 'a' });
  assert.deepEqual(seen, ['permission', 'permission']);
  frame({ kind: 'permission_cancelled', requestId: 'b' });
  assert.deepEqual(seen.slice(2), ['cleared']);
  frame({ kind: 'text', role: 'assistant', content: 'done' });
  frame({ kind: 'complete', exitCode: 0 });
  assert.deepEqual(seen.slice(3), ['ok']);
});

test('the agent going on settles a request, for Claude any frame of the turn does', () => {
  const other = read('codex');
  other.frame({ kind: 'permission_request', requestId: 'a' });
  other.frame({ kind: 'text', role: 'assistant', content: 'x' });
  assert.deepEqual(other.seen, ['permission', 'cleared']);
  other.frame({ kind: 'complete', exitCode: 0 });
  const claude = read('claude');
  claude.frame({ kind: 'permission_request', requestId: 'a' });
  claude.frame({ kind: 'tool_result' });
  assert.deepEqual(claude.seen, ['permission', 'cleared']);
  claude.frame({ kind: 'complete', exitCode: 0 });
});
