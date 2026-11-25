import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const SESSION_ID = 'session-1';

const SKILL_BODY = [
  'Base directory for this skill: /tmp/claude/bundled-skills/2.1.220/abc123/claude-api',
  '',
  '# Building LLM-Powered Applications with Claude',
  '',
  'This skill helps you build LLM-powered applications with Claude.',
].join('\n');

test('claude: injected skill bodies are hidden even without the isMeta flag', () => {
  const provider = new ClaudeSessionsProvider();

  // The live SDK stream omits `isMeta`, so the payload has to be recognised by
  // its content or it renders as a giant user bubble mid-run.
  const live = provider.normalizeMessage(
    {
      uuid: 'u1',
      timestamp: '2026-07-28T10:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: SKILL_BODY }] },
    },
    SESSION_ID,
  );
  assert.deepEqual(live, []);

  const persisted = provider.normalizeMessage(
    {
      uuid: 'u2',
      timestamp: '2026-07-28T10:00:00.000Z',
      isMeta: true,
      message: { role: 'user', content: [{ type: 'text', text: SKILL_BODY }] },
    },
    SESSION_ID,
  );
  assert.deepEqual(persisted, []);
});

test('claude: the Skill tool result itself still reaches the UI', () => {
  const provider = new ClaudeSessionsProvider();

  const messages = provider.normalizeMessage(
    {
      uuid: 'u3',
      timestamp: '2026-07-28T10:00:00.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Launching skill: claude-api' }],
      },
    },
    SESSION_ID,
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'tool_result');
  assert.equal(messages[0].toolId, 'toolu_1');
});

test('claude: pasted text recorded as <pasted_content> renders as written (typed-into-terminal prompts)', () => {
  const provider = new ClaudeSessionsProvider();
  const userText = (content: unknown, uuid: string) =>
    provider
      .normalizeMessage({ uuid, timestamp: '2026-11-24T10:00:00.000Z', origin: { kind: 'human' }, message: { role: 'user', content } }, SESSION_ID)
      .filter((m) => m.kind === 'text' && m.role === 'user')
      .map((m) => ({ content: m.content, injected: Boolean(m.isInjected) }));

  const wrapped = '\n\n<pasted_content id="2b2c">\nline one\n\nline three\n</pasted_content id="2b2c">\n';
  assert.deepEqual(userText(wrapped, 'p1'), [{ content: 'line one\n\nline three', injected: false }]);
  assert.deepEqual(userText([{ type: 'text', text: wrapped }], 'p2'), [{ content: 'line one\n\nline three', injected: false }]);
  // Text typed before the paste stays, on its own line.
  assert.deepEqual(
    userText('look at this:\n\n<pasted_content id="a1">\nerror: boom\n</pasted_content id="a1">\n', 'p3'),
    [{ content: 'look at this:\nerror: boom', injected: false }],
  );
});
