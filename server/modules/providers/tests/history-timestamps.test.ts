import assert from 'node:assert/strict';
import test from 'node:test';

// History rows must carry the time the message was sent, not the time the
// history was read (the chat shows it under every message).

test('kimi: an item keeps its own created_at', async () => {
  const { translateKmItem } = await import('@/remote-control/km-client.js');
  const frames = translateKmItem(
    { type: 'user_message', item_id: 'i1', created_at: '2026-12-26T13:46:50.740Z', text: 'hi' },
    'kms_a_u1',
  );
  assert.equal(frames.length, 1);
  assert.equal(frames[0].timestamp, '2026-12-26T13:46:50.740Z');
  // A live item without a time is stamped now (it IS happening now).
  const live = translateKmItem({ type: 'user_message', item_id: 'i2', text: 'hi' }, 'kms_a_u1');
  assert.ok(Math.abs(Date.parse(live[0].timestamp) - Date.now()) < 5000);
});

test('codex: items take their turn\'s time — prompt at the start, reply at the end', async () => {
  const { stampTurnItems, translateCxItem } = await import('@/remote-control/cx-client.js');
  const turn = {
    id: 't1',
    startedAt: 1798292418, // epoch seconds
    completedAt: 1798292421,
    items: [
      { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'ping' }] },
      { type: 'agentMessage', id: 'a1', text: 'PONG' },
    ],
  };
  const [user, agent] = stampTurnItems(turn);
  assert.equal(user.mymuAt, new Date(1798292418000).toISOString());
  assert.equal(agent.mymuAt, new Date(1798292421000).toISOString());
  assert.equal(translateCxItem(user, 'cxs_a_t1')[0].timestamp, user.mymuAt);
  assert.equal(translateCxItem(agent, 'cxs_a_t1')[0].timestamp, agent.mymuAt);

  // A running turn (no end yet) falls back to its start; a turn with no times is left alone.
  assert.equal(stampTurnItems({ startedAt: '2026-12-26T13:40:18.000Z', items: [{ type: 'agentMessage', id: 'a2', text: 'x' }] })[0].mymuAt, '2026-12-26T13:40:18.000Z');
  assert.equal(stampTurnItems({ items: [{ type: 'agentMessage', id: 'a3', text: 'x' }] })[0].mymuAt, undefined);
});
