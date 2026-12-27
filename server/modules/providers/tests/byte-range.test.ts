import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { fileSizeAsUser, readFileRangeAsUser } from '@/modules/mymu/index.js';
// eslint-disable-next-line boundaries/no-unknown -- the range parser lives in a legacy root route file
import { parseByteRange } from '@/routes/remote-files.js';

test('parseByteRange: first byte, mid-file, open end, suffix, and what earns a 416', () => {
  assert.deepEqual(parseByteRange('bytes=0-0', 100), { start: 0, end: 0 });
  assert.deepEqual(parseByteRange('bytes=40-59', 100), { start: 40, end: 59 });
  assert.deepEqual(parseByteRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=90-500', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(parseByteRange('bytes=100-', 100), null);
  assert.equal(parseByteRange('bytes=5-2', 100), null);
  assert.equal(parseByteRange('bytes=-', 100), null);
  assert.equal(parseByteRange('items=0-1', 100), null);
  assert.equal(parseByteRange('bytes=0-0', 0), null);
});

test('reading a span as another user returns exactly those bytes', async (t) => {
  const me = os.userInfo().username;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-range-')), 'a.bin');
  fs.writeFileSync(file, Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  // The seam is `sudo -n -u <user>`; skip where this account cannot sudo to itself.
  const size = await fileSizeAsUser(me, file);
  if (size === null) { t.skip('no passwordless sudo here'); return; }
  assert.equal(size, 256);
  assert.deepEqual([...(await readFileRangeAsUser(me, file, 0, 1))], [0]);
  assert.deepEqual([...(await readFileRangeAsUser(me, file, 100, 4))], [100, 101, 102, 103]);
  assert.equal((await readFileRangeAsUser(me, file, 250, 50)).length, 6);
  await assert.rejects(readFileRangeAsUser(me, file, -1, 5));
});
