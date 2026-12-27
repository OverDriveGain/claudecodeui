import assert from 'node:assert/strict';
import { test } from 'node:test';

import { artifactLinkKind, extractArtifactLinks } from './artifactLinks';
import { fittedSize, isFittablePhoto } from './photoFit';

test('artifact links: kinds', () => {
  assert.equal(artifactLinkKind('https://claude.ai/public/artifacts/1111-2222'), 'artifact');
  assert.equal(artifactLinkKind('https://claude.ai/artifacts/abc'), 'artifact');
  assert.equal(artifactLinkKind('https://claude.ai/share/abc'), 'shared');
  assert.equal(artifactLinkKind('https://claude.ai/docs/abc123'), 'doc');
  assert.equal(artifactLinkKind('https://claude.ai/code/session_01'), null);
  assert.equal(artifactLinkKind('https://claude.ai/'), null);
  assert.equal(artifactLinkKind('http://claude.ai/share/abc'), null);
  assert.equal(artifactLinkKind('https://claude.ai.evil.example/share/abc'), null);
  assert.equal(artifactLinkKind('not a url'), null);
});

test('artifact links: titles from link text, each page once, code ignored', () => {
  const md = [
    'See [Quarterly plan](https://claude.ai/public/artifacts/aaa) and https://claude.ai/docs/bbb.',
    'Again: https://claude.ai/public/artifacts/aaa',
    '[https://claude.ai/share/ccc](https://claude.ai/share/ccc)',
    '`https://claude.ai/docs/in-code` and [site](https://example.com/x)',
    '```\nhttps://claude.ai/docs/fenced\n```',
  ].join('\n');
  assert.deepEqual(extractArtifactLinks(md), [
    { url: 'https://claude.ai/public/artifacts/aaa', kind: 'artifact', title: 'Quarterly plan' },
    { url: 'https://claude.ai/share/ccc', kind: 'shared', title: null },
    { url: 'https://claude.ai/docs/bbb', kind: 'doc', title: null },
  ]);
  assert.deepEqual(extractArtifactLinks('no links here'), []);
});

test('photo fit: scale down only, aspect kept; GIF and SVG untouched', () => {
  assert.deepEqual(fittedSize(4000, 3000), { width: 2000, height: 1500 });
  assert.deepEqual(fittedSize(3000, 8000), { width: 750, height: 2000 });
  assert.deepEqual(fittedSize(1200, 800), { width: 1200, height: 800 });
  assert.deepEqual(fittedSize(2000, 2000), { width: 2000, height: 2000 });
  assert.equal(isFittablePhoto({ type: 'image/jpeg' }), true);
  assert.equal(isFittablePhoto({ type: 'image/png' }), true);
  assert.equal(isFittablePhoto({ type: 'image/gif' }), false);
  assert.equal(isFittablePhoto({ type: 'image/svg+xml' }), false);
  assert.equal(isFittablePhoto({ type: 'application/pdf' }), false);
});
