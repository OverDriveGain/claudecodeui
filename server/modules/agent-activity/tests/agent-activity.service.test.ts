import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';

import {
  getAgentActivity,
  getAgentActivitySummary,
  getHeldEffort,
  hasBackgroundTask,
  nextCronTime,
  noteAgentConnection,
  observeRelayActivityEvent,
  onAgentActivityChange,
  recordAgentLimit,
  recordAgentTodos,
  recordRelayActivity,
  resetAgentActivity,
  setHeldEffort,
} from '../services/agent-activity.service.js';

const NOW = Date.parse('2026-12-27T16:00:00Z');
const at = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();
const S = 'cse_test';

const limitEvent = (status: string, resetInSec = 3600, extra: Record<string, unknown> = {}) => ({
  type: 'rate_limit_event', created_at: at(-10),
  rate_limit_info: { status, rateLimitType: 'five_hour', resetsAt: (NOW + resetInSec * 1000) / 1000, unifiedWindows: { five_hour: { utilization: 0.93 } }, ...extra },
});
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', created_at: at(-20), message: { content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (id: string, text: string, structured: Record<string, unknown> | null = null, extra: Record<string, unknown> = {}) => ({
  type: 'user', created_at: at(-19), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, ...extra }] },
  ...(structured ? { tool_use_result: structured } : {}),
});
const human = (text: string) => ({ type: 'user', created_at: at(-5), message: { content: text } });

beforeEach(() => {
  resetAgentActivity();
  mock.timers.enable({ apis: ['Date'], now: NOW });
});
afterEach(() => mock.timers.reset());

test('unknown session answers the empty snapshot with known=false', () => {
  const s = getAgentActivity('cse_none');
  assert.equal(s.known, false);
  assert.equal(s.limit, null);
  assert.deepEqual(s.background, []);
  assert.deepEqual(s.scheduled, []);
  assert.equal(s.todos, null);
  assert.deepEqual(s.can, { stopBackground: true, cancelScheduled: false, rewind: false, effort: true, fast: false });
  assert.deepEqual(getAgentActivitySummary('cse_none'), { limit: null, background: 0, nextWakeAt: null, effort: null });
  assert.equal(getAgentActivity('ocs_a_b').can.stopBackground, false);
});

test('limit: rejected = reached, warning, cleared by an allowed event and by the reset time', () => {
  recordRelayActivity(S, [limitEvent('rejected')]);
  let s = getAgentActivity(S);
  assert.equal(s.known, true);
  assert.equal(s.limit?.state, 'reached');
  assert.equal(s.limit?.kind, 'five_hour');
  assert.equal(s.limit?.resetsAt, at(3600));
  assert.equal(s.limit?.utilization, 0.93);
  assert.equal(s.limit?.message, '5-hour usage limit reached.');
  assert.deepEqual(getAgentActivitySummary(S).limit, { state: 'reached', resetsAt: at(3600) });

  observeRelayActivityEvent(S, limitEvent('allowed_warning', 3600, { utilization: 0.8 }));
  s = getAgentActivity(S);
  assert.equal(s.limit?.state, 'warning');
  assert.equal(s.limit?.message, 'Approaching the 5-hour usage limit (80% used).');

  observeRelayActivityEvent(S, limitEvent('allowed'));
  assert.equal(getAgentActivity(S).limit, null);

  recordRelayActivity(S, [limitEvent('rejected', 60)]);
  assert.equal(getAgentActivity(S).limit?.state, 'reached');
  mock.timers.tick(61_000);
  assert.equal(getAgentActivity(S).limit, null);
});

test('limit: the CLI refusal without a fresh limit event uses the last window named', () => {
  recordRelayActivity(S, [limitEvent('allowed', 1800), { type: 'assistant', created_at: at(-1), error: 'rate_limit', message: { content: [] } }]);
  const s = getAgentActivity(S);
  assert.equal(s.limit?.state, 'reached');
  assert.equal(s.limit?.resetsAt, at(1800));
});

test('effort and fast mode come from the newest init', () => {
  recordRelayActivity(S, [
    { type: 'system', subtype: 'init', effort: 'low', fast_mode_state: 'off', fast_mode_disabled_reason: 'extra_usage_disabled' },
  ]);
  let s = getAgentActivity(S);
  assert.equal(s.effort, 'low');
  assert.equal(s.effortSource, 'agent');
  assert.equal(s.fast, null);
  assert.equal(s.fastUnavailableReason, 'extra_usage_disabled');
  assert.equal(s.can.fast, false);
  observeRelayActivityEvent(S, { type: 'system', subtype: 'init', effort: 'max', fast_mode_state: 'on' });
  s = getAgentActivity(S);
  assert.equal(s.effort, 'max');
  assert.equal(s.fast, true);
  assert.equal(s.can.fast, true);
  assert.equal(getAgentActivitySummary(S).effort, 'max');
});

test('background: the agent list is authoritative; finished and housekeeping tasks leave', () => {
  recordRelayActivity(S, [
    { type: 'system', subtype: 'task_started', created_at: at(-100), task_id: 'fg1', task_type: 'local_bash', description: 'ls', is_backgrounded: false },
    { type: 'system', subtype: 'task_started', created_at: at(-90), task_id: 'a1', task_type: 'local_agent', description: 'Explore repo', subagent_type: 'Explore', is_backgrounded: true },
    { type: 'system', subtype: 'background_tasks_changed', created_at: at(-80), tasks: [
      { task_id: 'a1', task_type: 'local_agent', description: 'Explore repo' },
      { task_id: 'b1', task_type: 'local_bash', description: 'sleep 600', start_time: NOW - 70_000 },
      { task_id: 'x1', task_type: 'auto_mode_scan', description: 'scan' },
      { task_id: 'm1', task_type: 'monitor_ws', description: 'watch', ambient: true },
    ] },
  ]);
  let s = getAgentActivity(S);
  assert.deepEqual(s.background, [
    { id: 'a1', type: 'agent', label: 'Explore repo', startedAt: at(-90), status: 'running', agentType: 'Explore' },
    { id: 'b1', type: 'shell', label: 'sleep 600', startedAt: at(-70), status: 'running' },
  ]);
  assert.equal(hasBackgroundTask(S, 'b1'), true);
  assert.equal(hasBackgroundTask(S, 'x1'), false);
  assert.equal(getAgentActivitySummary(S).background, 2);

  observeRelayActivityEvent(S, { type: 'system', subtype: 'task_updated', task_id: 'b1', patch: { status: 'killed' } });
  observeRelayActivityEvent(S, { type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed' });
  s = getAgentActivity(S);
  assert.deepEqual(s.background, []);

  observeRelayActivityEvent(S, { type: 'system', subtype: 'task_updated', task_id: 'fg1', patch: { is_backgrounded: true } });
  assert.deepEqual(getAgentActivity(S).background.map((t) => t.id), ['fg1']);
});

test('scheduled: cron jobs from their results, deleted ones gone, wake-up replaced, one-shots expire', () => {
  recordRelayActivity(S, [
    toolUse('t1', 'CronCreate', { cron: '7 * * * *', prompt: 'say tick\nsecond line', recurring: true }),
    toolResult('t1', 'Scheduled recurring job ad56225c (Every hour at :07).', { id: 'ad56225c', recurring: true, nextFireAt: NOW + 600_000, maxAgeMs: 86_400_000 }),
    toolUse('t2', 'CronCreate', { cron: '*/30 * * * *', prompt: 'other', recurring: true }),
    toolResult('t2', 'Scheduled recurring job 829ad9eb (Every 30 minutes).', { id: '829ad9eb', recurring: true, nextFireAt: NOW + 900_000 }),
    toolUse('t3', 'CronDelete', { id: '829ad9eb' }),
    toolResult('t3', 'Cancelled job 829ad9eb.', { id: '829ad9eb' }),
    toolUse('t4', 'CronCreate', { cron: 'bad', prompt: 'never', recurring: true }),
    toolResult('t4', 'Invalid cron', null, { is_error: true }),
    toolUse('t5', 'ScheduleWakeup', { delaySeconds: 900, reason: 'old', prompt: 'p' }),
    toolResult('t5', 'Next wakeup scheduled', { scheduledFor: NOW + 100_000 }),
    toolUse('t6', 'ScheduleWakeup', { delaySeconds: 900, reason: 'probe', prompt: 'p' }),
    toolResult('t6', 'Next wakeup scheduled', { scheduledFor: NOW + 300_000 }),
    toolUse('t7', 'CronCreate', { cron: '0 17 27 12 *', prompt: 'once', recurring: false }),
    toolResult('t7', 'Scheduled one-shot task fb920653 (0 17 27 12 *).', { id: 'fb920653', recurring: false, nextFireAt: NOW + 120_000 }),
  ]);
  let s = getAgentActivity(S);
  assert.deepEqual(s.scheduled, [
    { id: 'fb920653', type: 'cron', at: at(120), schedule: '0 17 27 12 *', recurring: false, label: 'once' },
    { id: 'wake_t6', type: 'wakeup', at: at(300), schedule: null, recurring: false, label: 'probe' },
    { id: 'ad56225c', type: 'cron', at: at(600), schedule: '7 * * * *', recurring: true, label: 'say tick' },
  ]);
  assert.equal(getAgentActivitySummary(S).nextWakeAt, at(120));
  assert.equal(s.can.cancelScheduled, false);

  // Half an hour on: the one-shot and the wake-up fired; the recurring job shows its next hour.
  mock.timers.tick(30 * 60_000);
  s = getAgentActivity(S);
  assert.equal(s.scheduled.length, 1);
  assert.equal(s.scheduled[0].id, 'ad56225c');
  assert.equal(new Date(s.scheduled[0].at as string).getMinutes(), 7);
  assert.ok(Date.parse(s.scheduled[0].at as string) > Date.now());

  // Past its maximum age the job is gone.
  mock.timers.tick(25 * 3_600_000);
  assert.deepEqual(getAgentActivity(S).scheduled, []);
});

test('offline ends background work and schedules; /clear keeps cron jobs but drops the list and the wake-up', () => {
  const log = [
    { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'x' }] },
    toolUse('t1', 'CronCreate', { cron: '7 * * * *', prompt: 'tick', recurring: true }),
    toolResult('t1', 'Scheduled recurring job ad56225c', { id: 'ad56225c', recurring: true, nextFireAt: NOW + 600_000 }),
    toolUse('t2', 'ScheduleWakeup', { delaySeconds: 900, reason: 'r' }),
    toolResult('t2', 'ok', { scheduledFor: NOW + 300_000 }),
    toolUse('t3', 'TaskCreate', { subject: 'A' }),
    toolResult('t3', 'Task #1 created successfully: A', { task: { id: '1', subject: 'A' } }),
  ];
  recordRelayActivity(S, [...log, { type: 'conversation_reset' }]);
  let s = getAgentActivity(S);
  assert.equal(s.todos, null);
  assert.deepEqual(s.scheduled.map((x) => x.id), ['ad56225c']);
  assert.equal(s.background.length, 1);

  // The process exits and the session id comes back: nothing survives.
  recordRelayActivity('cse_restart', [...log, { type: 'system', subtype: 'worker_shutting_down', reason: 'host_exit' }, { type: 'system', subtype: 'init', effort: 'high' }]);
  assert.deepEqual(getAgentActivity('cse_restart').scheduled, []);
  assert.deepEqual(getAgentActivity('cse_restart').background, []);
  assert.equal(getAgentActivity('cse_restart').todos?.items.length, 1);

  noteAgentConnection(S, false);
  s = getAgentActivity(S);
  assert.deepEqual(s.background, []);
  assert.deepEqual(s.scheduled, []);
  // Back online: what died stays dead until the agent reports anew.
  noteAgentConnection(S, true);
  assert.deepEqual(getAgentActivity(S).scheduled, []);
});

test('todos: TaskCreate / TaskUpdate, TodoWrite replaces, a finished list goes at the next human turn', () => {
  recordRelayActivity(S, [
    toolUse('t1', 'TaskCreate', { subject: 'Write contract', description: 'd', activeForm: 'Writing' }),
    toolResult('t1', 'Task #1 created successfully: Write contract', { task: { id: '1', subject: 'Write contract' } }),
    toolUse('t2', 'TaskCreate', { subject: 'Build' }),
    toolResult('t2', 'Task #2 created successfully: Build'),
    toolUse('t3', 'TaskUpdate', { taskId: '1', status: 'in_progress' }),
    toolResult('t3', 'Updated task #1 status', { success: true, taskId: '1' }),
    human('carry on'),
  ]);
  let s = getAgentActivity(S);
  assert.deepEqual(s.todos?.items, [
    { id: '1', text: 'Write contract', status: 'in_progress' },
    { id: '2', text: 'Build', status: 'pending' },
  ]);
  observeRelayActivityEvent(S, toolUse('t4', 'TaskUpdate', { taskId: '1', status: 'completed' }));
  observeRelayActivityEvent(S, toolResult('t4', 'Updated task #1 status'));
  observeRelayActivityEvent(S, toolUse('t5', 'TaskUpdate', { taskId: '2', status: 'deleted' }));
  observeRelayActivityEvent(S, toolResult('t5', 'Updated task #2'));
  s = getAgentActivity(S);
  assert.deepEqual(s.todos?.items, [{ id: '1', text: 'Write contract', status: 'completed' }]);
  // A tool result is not a human turn; a typed prompt is.
  observeRelayActivityEvent(S, toolResult('zz', 'unrelated'));
  assert.equal(getAgentActivity(S).todos?.items.length, 1);
  observeRelayActivityEvent(S, human('next thing'));
  assert.equal(getAgentActivity(S).todos, null);

  observeRelayActivityEvent(S, toolUse('t6', 'TodoWrite', { todos: [{ content: 'one', status: 'completed' }, { content: 'two', status: 'in_progress' }] }));
  assert.deepEqual(getAgentActivity(S).todos?.items, [
    { id: '1', text: 'one', status: 'completed' },
    { id: '2', text: 'two', status: 'in_progress' },
  ]);
});

test('a subagent never writes the agent state', () => {
  recordRelayActivity(S, [
    { ...toolUse('t1', 'TodoWrite', { todos: [{ content: 'sub', status: 'pending' }] }), parent_tool_use_id: 'p' },
    { ...limitEvent('rejected'), parent_tool_use_id: 'p' },
  ]);
  const s = getAgentActivity(S);
  assert.equal(s.todos, null);
  assert.equal(s.limit, null);
});

test('listeners hear real changes only, with the whole snapshot', () => {
  const heard: Array<{ id: string; bg: number; known: boolean }> = [];
  onAgentActivityChange((id, snap) => heard.push({ id, bg: snap.background.length, known: snap.known }));
  // A live frame before the session was read is kept but not announced.
  observeRelayActivityEvent(S, { type: 'system', subtype: 'init', effort: 'high' });
  assert.equal(heard.length, 0);
  recordRelayActivity(S, [{ type: 'system', subtype: 'init', effort: 'high' }]);
  assert.deepEqual(heard, [{ id: S, bg: 0, known: true }]);
  observeRelayActivityEvent(S, { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });
  recordRelayActivity(S, [{ type: 'system', subtype: 'init', effort: 'high' }]);
  assert.equal(heard.length, 1);
  observeRelayActivityEvent(S, { type: 'system', subtype: 'background_tasks_changed', created_at: at(0), tasks: [{ task_id: 'b', task_type: 'local_bash', description: 'x' }] });
  assert.equal(heard.length, 2);
  assert.equal(heard[1].bg, 1);
  assert.equal(getAgentActivity(S).updatedAt, at(0));
});

test('per-turn kinds: held effort, engine-written todos and limit', () => {
  const O = 'ocs_agent_ses1';
  assert.equal(getHeldEffort(O), null);
  setHeldEffort(O, 'high');
  let s = getAgentActivity(O);
  assert.equal(s.effort, 'high');
  assert.equal(s.effortSource, 'held');
  assert.equal(getHeldEffort(O), 'high');
  setHeldEffort(O, 'default');
  assert.equal(getAgentActivity(O).effort, null);

  recordAgentTodos(O, [{ text: 'step one', status: 'inProgress' }, { text: 'step two', status: 'pending' }, { text: '', status: 'pending' }]);
  s = getAgentActivity(O);
  assert.deepEqual(s.todos?.items, [{ id: '1', text: 'step one', status: 'in_progress' }, { id: '2', text: 'step two', status: 'pending' }]);
  recordAgentTodos(O, null);
  assert.equal(getAgentActivity(O).todos, null);

  recordAgentLimit('vbs_a_b', { kind: 'credit' });
  s = getAgentActivity('vbs_a_b');
  assert.equal(s.limit?.state, 'reached');
  assert.equal(s.limit?.message, 'The provider account has no credit left.');
  recordAgentLimit('vbs_a_b', null);
  assert.equal(getAgentActivity('vbs_a_b').limit, null);
});

test('nextCronTime: steps, lists, ranges, day rules', () => {
  const base = new Date(2026, 11, 27, 16, 0, 30).getTime(); // local time, a Sunday
  const local = (ms: number | null) => { const d = new Date(ms as number); return [d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]; };
  assert.deepEqual(local(nextCronTime('*/30 * * * *', base)), [12, 27, 16, 30]);
  assert.deepEqual(local(nextCronTime('7 * * * *', base)), [12, 27, 16, 7]);
  assert.deepEqual(local(nextCronTime('0 * * * *', base)), [12, 27, 17, 0]);
  assert.deepEqual(local(nextCronTime('7 10 * * *', base)), [12, 28, 10, 7]);
  assert.deepEqual(local(nextCronTime('15,45 9-17 * * 1-5', base)), [12, 28, 9, 15]);
  assert.deepEqual(local(nextCronTime('0 9 1 * *', base)), [1, 1, 9, 0]);
  assert.deepEqual(local(nextCronTime('0 0 * * 7', base)), [1, 3, 0, 0]);
  assert.equal(nextCronTime('0 0 30 2 *', base), null);
  assert.equal(nextCronTime('@daily', base), null);
  assert.equal(nextCronTime('61 * * * *', base), null);
});
