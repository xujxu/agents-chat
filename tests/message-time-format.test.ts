import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMessageDateTitle, formatMessageTime } from '../app/features/chat/chatHelpers';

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
