import assert from 'node:assert/strict';
import test from 'node:test';
import { applyMessagePatch, formatMessageDateTitle, formatMessageTime, formatReplyDuration, getMessageTimeDisplay } from '../app/features/chat/chatHelpers';
import type { ChatMessage } from '../app/features/chat/chatTypes';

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

test('a finished reply shows when it finished and how long it took', () => {
  const now = at(2026, 12, 11, 21, 0, 0);
  const ts = at(2026, 12, 11, 10, 14, 49);
  const finished = getMessageTimeDisplay({ type: 'agent', ts, completedAt: at(2026, 12, 11, 12, 30, 2), pending: false }, now);
  assert.equal(finished.text, 'Finished Dec 11, 12:30:02 · took 2 h 15 min');
  assert.equal(finished.title, 'Started Friday, December 11, 2026 at 10:14:49\nFinished Friday, December 11, 2026 at 12:30:02\nTook 2 h 15 min');
  // A reply that finishes after midnight shows the finish date, not the start date.
  assert.equal(getMessageTimeDisplay({ type: 'agent', ts: at(2026, 12, 10, 23, 30, 0), completedAt: at(2026, 12, 11, 0, 20, 0) }, now).text,
    'Finished Dec 11, 00:20:00 · took 50 min');
  assert.equal(getMessageTimeDisplay({ type: 'agent', ts, completedAt: ts + 20_000 }, now).text, 'Finished Dec 11, 10:15:09');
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

test('finishing a running reply records when it finished', () => {
  const reply: ChatMessage = { id: 'a', type: 'agent', content: '', ts: 100, pending: true };
  assert.equal(applyMessagePatch(reply, { pending: false, content: 'done' }, 5_000).completedAt, 5_000);
  assert.equal(applyMessagePatch(reply, { content: 'more' }, 5_000).completedAt, undefined, 'still running');
  assert.equal(applyMessagePatch(reply, { pending: false, completedAt: 4_000 }, 5_000).completedAt, 4_000, 'the server time wins');
  assert.equal(applyMessagePatch(reply, { pending: false, completedAt: undefined }, 5_000).completedAt, undefined,
    'a server reply without a finish time is not given a guessed one');
  assert.equal(applyMessagePatch(reply, { pending: false, cutOff: true }, 5_000).completedAt, undefined, 'a cut-off reply did not finish');
  assert.equal(applyMessagePatch({ ...reply, pending: false, completedAt: 3_000 }, { pending: false }, 5_000).completedAt, 3_000);
  assert.equal(applyMessagePatch({ ...reply, type: 'user' }, { pending: false }, 5_000).completedAt, undefined);
});
