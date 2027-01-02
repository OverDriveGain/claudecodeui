import assert from 'node:assert/strict';
import { test } from 'vitest';

import { deliveredFileRefusalText, readDeliveredFileRefusal } from './deliveredFileError';

test('every server refusal reason has its own plain wording', () => {
  const seen = new Set<string>();
  for (const reason of ['gone', 'not_handed_over', 'sensitive_path', 'not_a_file', 'other_user', 'unreadable', 'agent_not_found']) {
    const text = deliveredFileRefusalText(403, reason);
    assert.ok(text.length > 10 && !/HTTP|\bundefined\b/.test(text), reason);
    seen.add(text);
  }
  assert.equal(seen.size, 7);
  assert.equal(deliveredFileRefusalText(403, 'not_handed_over'), 'The agent has not handed this file over.');
});

test('falls back to the status when the reason is unknown or missing', () => {
  assert.equal(deliveredFileRefusalText(404, null), "The file no longer exists on the agent's machine.");
  assert.match(deliveredFileRefusalText(401, undefined), /signed out/);
  assert.equal(deliveredFileRefusalText(500, 'weird', 'disk on fire'), "Couldn't open this file: disk on fire");
  assert.equal(deliveredFileRefusalText(500, null, '[object Object]'), "Couldn't open this file (HTTP 500).");
});

test('reads the reason from a refused response body', async () => {
  const res = new Response(JSON.stringify({ error: 'File not found', reason: 'gone' }), { status: 404 });
  assert.equal(await readDeliveredFileRefusal(res), "The file no longer exists on the agent's machine.");
  const html = new Response('<html>bad gateway</html>', { status: 502 });
  assert.match(await readDeliveredFileRefusal(html), /can't be reached/);
});
