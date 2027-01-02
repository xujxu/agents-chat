import { expect, test, type Page } from '@playwright/test';
import { installMobileChatFixture, loginMobileFixture } from './helpers/mobileChatFixture';
import { formatMessageDateTitle, formatMessageTime } from '../app/features/chat/chatHelpers';

const TOOK_MS = (2 * 60 + 15) * 60_000 + 7_000;
// The server's clock runs 10 minutes ahead of the browser's; the duration must not include the gap.
const SERVER_CLOCK_AHEAD_MS = 10 * 60_000;

async function expectInsideBubble(page: Page, time: ReturnType<Page['locator']>) {
  const [timeBox, bubbleBox] = await Promise.all([time.boundingBox(), time.locator('xpath=ancestor::div[contains(@class, "message")][1]').boundingBox()]);
  expect(timeBox && bubbleBox).toBeTruthy();
  expect(timeBox!.x + timeBox!.width).toBeLessThanOrEqual(bubbleBox!.x + bubbleBox!.width + 0.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test('reply time: a running reply shows when it started, a finished one when the server finished it', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  let send: Record<string, unknown> | undefined;
  let finished = false;
  await page.route('**/api/acp', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body.action === 'send') {
      send = body;
      fixture.acpRequests.push(body);
      return route.fulfill({ json: { ok: true, phase: 'thinking', turn: { id: 'turn-1' } } });
    }
    if (body.action === 'poll' && send) {
      const turn = finished
        ? { id: 'turn-1', messageId: send.messageId, fullText: 'All done.', done: true, phase: 'done',
          completedAt: Number(send.messageTs) + SERVER_CLOCK_AHEAD_MS + TOOK_MS, durationMs: TOOK_MS,
          events: [{ type: 'text_chunk', ts: 1, text: 'All done.' }] }
        : { id: 'turn-1', messageId: send.messageId, fullText: '', done: false, phase: 'thinking', statusText: 'Thinking', events: [] };
      return route.fulfill({ json: { ok: true, phase: finished ? 'idle' : 'busy', ready: true, activeTurn: turn } });
    }
    return route.fallback();
  });
  await loginMobileFixture(page);

  const box = page.locator('textarea.composerTextarea');
  await box.fill('Run the long investigation');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => send?.messageTs).toBeTruthy();
  const startedAt = Number(send!.messageTs);

  const time = page.locator('.message.agent .messageHeader .messageTime').last();
  await expect(time).toHaveText(`Started ${formatMessageTime(startedAt)}`);

  finished = true;
  await expect(page.locator('.message.agent').last()).toContainText('All done.');
  const completedAt = startedAt + SERVER_CLOCK_AHEAD_MS + TOOK_MS;
  await expect(time).toHaveText(`Finished ${formatMessageTime(completedAt)} · took 2 h 15 min`);
  const title = await time.getAttribute('title');
  expect(title).toBe(`Started ${formatMessageDateTitle(completedAt - TOOK_MS)}\nFinished ${formatMessageDateTitle(completedAt)}\nTook 2 h 15 min`);
  await expectInsideBubble(page, time);
});

test('reply time: a reply that times out or is stopped is not shown as finished', async ({ page }) => {
  await page.clock.install();
  const fixture = await installMobileChatFixture(page);
  const sends: Record<string, unknown>[] = [];
  let turnGone = false;
  await page.route('**/api/acp', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body.action === 'send') {
      sends.push(body);
      fixture.acpRequests.push(body);
      return route.fulfill({ json: { ok: true, phase: 'thinking', turn: { id: `turn-${sends.length}` } } });
    }
    if (body.action === 'interrupt') return route.fulfill({ json: { ok: true } });
    if (body.action === 'poll' && sends.length) {
      const send = sends[sends.length - 1];
      // The first reply's turn disappears from the server, as when the server loses it.
      const turn = turnGone && sends.length === 1 ? null
        : { id: `turn-${sends.length}`, messageId: send.messageId, fullText: 'Partial answer', done: false, phase: 'replying', statusText: 'Generating response', events: [] };
      return route.fulfill({ json: { ok: true, phase: turn ? 'busy' : 'idle', ready: true, activeTurn: turn } });
    }
    return route.fallback();
  });
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  const reply = page.locator('.message.agent').last();
  const time = reply.locator('.messageTime');

  await box.fill('Run the long investigation');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(reply).toContainText('Partial answer');
  const firstStart = Number(sends[0].messageTs);
  // The server never confirms the reply; after 10 minutes without the turn the browser gives up on it.
  turnGone = true;
  await page.clock.fastForward('11:00');
  await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0, { timeout: 15_000 });
  await expect(time).toHaveText(formatMessageTime(firstStart));

  await box.fill('Try again');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => sends.length).toBe(2);
  await expect(page.locator('.message.agent').last()).toContainText('Partial answer');
  await page.getByRole('button', { name: 'Stop generation' }).click();
  await expect(page.getByRole('button', { name: 'Stop generation' })).toHaveCount(0);
  await expect(page.locator('.message.agent').last().locator('.messageTime')).toHaveText(formatMessageTime(Number(sends[1].messageTs)));
});

test('reply time: a reopened chat shows saved finish times, and older replies keep their time', async ({ page }) => {
  await installMobileChatFixture(page);
  const startedAt = new Date(new Date().getFullYear(), 0, 2, 9, 5, 0).getTime();
  const completedAt = startedAt + TOOK_MS;
  await page.route('**/api/chats**', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET' || url.searchParams.get('id') !== 'mobile-chat') return route.fallback();
    return route.fulfill({ json: { ok: true, chat: {
      id: 'mobile-chat', name: 'Mobile coverage', ts: 1_000, agentSessions: {},
      messages: [
        { id: 'q1', type: 'user', content: 'Investigate', ts: startedAt - 1_000 },
        { id: 'a1', type: 'agent', agentId: 'alpha', content: 'Investigation finished.', ts: startedAt, completedAt, durationMs: TOOK_MS, pending: false, version: 2, serverManaged: true },
        { id: 'a2', type: 'agent', agentId: 'alpha', content: 'Reply saved before finish times.', ts: startedAt + 2, pending: false },
      ],
    } } });
  });
  await loginMobileFixture(page);

  const finishedTime = page.locator('[data-message-id="a1"] .messageTime');
  await expect(finishedTime).toHaveText(`Finished ${formatMessageTime(completedAt)} · took 2 h 15 min`);
  await expect(page.locator('[data-message-id="a2"] .messageTime')).toHaveText(formatMessageTime(startedAt + 2));
  await expectInsideBubble(page, finishedTime);
});
