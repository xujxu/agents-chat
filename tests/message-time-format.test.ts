import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMessageDateTitle, formatMessageTime, formatReplyDuration, getMessageTimeDisplay } from '../app/features/chat/chatHelpers';
import { finishedTurnTiming } from '../lib/acp/turnTiming';

const at = (y: number, mo: number, d: number, h: number, mi: number, s: number) => new Date(y, mo - 1, d, h, mi, s).getTime();

test('message time shows the date, and the year only for messages from another year', () => {
  const now = at(2026, 12, 11, 21, 0, 0);
  assert.equal(formatMessageTime(at(2026, 12, 11, 10, 14, 49), now), 'Dec 11, 10:14:49');
  assert.equal(formatMessageTime(at(2026, 1, 2, 0, 5, 9), now), 'Jan 2, 00:05:09');
  assert.equal(formatMessageTime(at(2025, 12, 31, 23, 59, 59), now), 'Dec 31, 2025, 23:59:59');
  assert.equal(formatMessageTime(0, now), '');
});

test('timestamp tooltip shows the full date and time', () => {
  assert.equal(formatMessageDateTitle(at(2026, 12, 11, 10, 14, 49)), 'Friday, December 11, 2026 at 10:14:49');
  assert.equal(formatMessageDateTitle(0), '');
});

test('reply duration is shown in minutes and hours, and hidden under a minute', () => {
  assert.equal(formatReplyDuration(59_999), '');
  assert.equal(formatReplyDuration(60_000), '1 min');
  assert.equal(formatReplyDuration(45 * 60_000 + 30_000), '45 min');
  assert.equal(formatReplyDuration(3 * 3_600_000), '3 h');
  assert.equal(formatReplyDuration(2 * 3_600_000 + 15 * 60_000), '2 h 15 min');
  assert.equal(formatReplyDuration(-5_000), '');
  assert.equal(formatReplyDuration(Number.NaN), '');
});

test('a finished reply shows when it finished and how long the server measured it took', () => {
  const now = at(2026, 12, 11, 21, 0, 0);
  const ts = at(2026, 12, 11, 10, 14, 49);
  const completedAt = at(2026, 12, 11, 12, 30, 2);
  const took = 2 * 3_600_000 + 15 * 60_000 + 13_000;
  const finished = getMessageTimeDisplay({ type: 'agent', ts, completedAt, durationMs: took, pending: false }, now);
  assert.equal(finished.text, 'Finished Dec 11, 12:30:02 · took 2 h 15 min');
  assert.equal(finished.title, 'Started Friday, December 11, 2026 at 10:14:49\nFinished Friday, December 11, 2026 at 12:30:02\nTook 2 h 15 min');
  // A reply that finishes after midnight shows the finish date, not the start date.
  assert.equal(getMessageTimeDisplay({ type: 'agent', ts: at(2026, 12, 10, 23, 30, 0), completedAt: at(2026, 12, 11, 0, 20, 0), durationMs: 50 * 60_000 }, now).text,
    'Finished Dec 11, 00:20:00 · took 50 min');
  assert.equal(getMessageTimeDisplay({ type: 'agent', ts, completedAt: ts + 20_000, durationMs: 20_000 }, now).text, 'Finished Dec 11, 10:15:09');
});

test('the duration ignores the gap between the browser and server clocks', () => {
  const now = at(2026, 12, 11, 21, 0, 0);
  const serverStart = at(2026, 12, 11, 10, 0, 0);
  const completedAt = serverStart + 5 * 60_000;
  // The reply took 5 minutes; `ts` comes from a browser clock that is 10 minutes behind, then 10 minutes ahead.
  for (const skew of [-10 * 60_000, 10 * 60_000]) {
    const shown = getMessageTimeDisplay({ type: 'agent', ts: serverStart + skew, completedAt, durationMs: 5 * 60_000, pending: false }, now);
    assert.equal(shown.text, 'Finished Dec 11, 10:05:00 · took 5 min');
    assert.equal(shown.title, 'Started Friday, December 11, 2026 at 10:00:00\nFinished Friday, December 11, 2026 at 10:05:00\nTook 5 min',
      'the tooltip\'s start is on the server\'s clock, so it agrees with the finish time and duration');
  }
  // Without the server's measurement the finish time is shown alone, never a duration mixing the two clocks.
  assert.equal(getMessageTimeDisplay({ type: 'agent', ts: serverStart - 10 * 60_000, completedAt, pending: false }, now).text,
    'Finished Dec 11, 10:05:00');
});

test('a finished turn reports its finish time and duration on the server clock, once', () => {
  const turn: { startedAt: number; completedAt?: number } = { startedAt: 1_000 };
  const first = finishedTurnTiming(turn);
  assert.equal(first.durationMs, first.completedAt - 1_000);
  assert.deepEqual(finishedTurnTiming(turn), first, 'later snapshots and polls repeat the same finish time');
  assert.deepEqual(finishedTurnTiming({ startedAt: 5_000, completedAt: 4_000 }), { completedAt: 4_000, durationMs: 0 });
});

test('running, legacy and non-agent messages keep showing their start time', () => {
  const now = at(2026, 12, 11, 21, 0, 0);
  const ts = at(2026, 12, 11, 10, 14, 49);
  assert.deepEqual(getMessageTimeDisplay({ type: 'agent', ts, pending: true }, now),
    { text: 'Started Dec 11, 10:14:49', title: 'Started Friday, December 11, 2026 at 10:14:49' });
  assert.deepEqual(getMessageTimeDisplay({ type: 'agent', ts, pending: false }, now),
    { text: 'Dec 11, 10:14:49', title: 'Friday, December 11, 2026 at 10:14:49' });
  assert.equal(getMessageTimeDisplay({ type: 'system', ts, completedAt: ts + 3_600_000 }, now).text, 'Dec 11, 10:14:49');
});
