import assert from 'node:assert/strict';
import { test } from 'vitest';

import { formatMessageTimestamp, formatMessageTimestampFull } from './dateUtils';

const now = new Date(2026, 11, 26, 15, 0, 0); // Sat 26 Dec 2026, 15:00 local
const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m, d, h, min, 0);
const clock = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

test('today is just the time — never a relative "x mins ago"', () => {
  const sent = at(2026, 11, 26, 14, 32);
  assert.equal(formatMessageTimestamp(sent, now), clock(sent));
  assert.equal(formatMessageTimestamp(at(2026, 11, 26, 14, 59), now), clock(at(2026, 11, 26, 14, 59)));
  // A sender clock slightly ahead still reads as a time.
  assert.equal(formatMessageTimestamp(at(2026, 11, 26, 15, 2), now), clock(at(2026, 11, 26, 15, 2)));
});

test('yesterday, weekday within a week, date beyond', () => {
  const yesterday = at(2026, 11, 25, 23, 50);
  assert.equal(formatMessageTimestamp(yesterday, now), `Yesterday ${clock(yesterday)}`);
  const monday = at(2026, 11, 21, 9, 10);
  assert.equal(
    formatMessageTimestamp(monday, now),
    `${monday.toLocaleDateString([], { weekday: 'short' })} ${clock(monday)}`,
  );
  const old = at(2026, 7, 12, 9, 10);
  assert.equal(formatMessageTimestamp(old, now), `${old.toLocaleDateString()} ${clock(old)}`);
  // Exactly a week ago is already a date, not an ambiguous weekday.
  const weekAgo = at(2026, 11, 19, 15, 0);
  assert.equal(formatMessageTimestamp(weekAgo, now), `${weekAgo.toLocaleDateString()} ${clock(weekAgo)}`);
});

test('ISO strings and epoch numbers work; missing or invalid stamps render nothing', () => {
  const sent = at(2026, 11, 26, 8, 5);
  assert.equal(formatMessageTimestamp(sent.toISOString(), now), clock(sent));
  assert.equal(formatMessageTimestamp(sent.getTime(), now), clock(sent));
  assert.equal(formatMessageTimestamp(undefined, now), '');
  assert.equal(formatMessageTimestamp('not a date', now), '');
  assert.equal(formatMessageTimestampFull('not a date'), '');
  assert.equal(formatMessageTimestampFull(sent), sent.toLocaleString());
});

test('the translated "yesterday" is used when a translator is given', () => {
  const t = ((key: string) => (key === 'time.yesterday' ? 'Gestern' : key)) as never;
  const yesterday = at(2026, 11, 25, 10, 0);
  assert.equal(formatMessageTimestamp(yesterday, now, t), `Gestern ${clock(yesterday)}`);
});
