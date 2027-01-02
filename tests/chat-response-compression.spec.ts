import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { installMobileChatFixture, loginMobileFixture } from './helpers/mobileChatFixture';

test('large chat responses are compressed and still load in the browser', async ({ page }) => {
  await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const api = page.context().request;
  const chatId = `compression-${randomUUID()}`;
  const messages = Array.from({ length: 60 }, (_, index) => ({
    id: `m-${index}`, type: index % 2 ? 'agent' : 'user', ts: index + 1,
    content: `Compression message ${index} ${'tool output line '.repeat(200)}`,
  }));
  const operation = {
    operationId: randomUUID(),
    expectedVersions: Object.fromEntries(messages.map((message) => [message.id, null])),
    chat: { id: chatId, name: 'Compression chat', ts: Date.now(), agentSessions: {}, messages },
  };
  try {
    expect((await api.post('/api/chats', { data: { action: 'save-sync', operation } })).status()).toBe(200);

    for (const encoding of ['br', 'gzip']) {
      const res = await api.get(`/api/chats?id=${chatId}`, { headers: { 'accept-encoding': encoding } });
      expect(res.status()).toBe(200);
      expect(res.headers()['content-encoding']).toBe(encoding);
      expect(res.headers()['vary']).toMatch(/accept-encoding/i);
      const body = await res.json();
      expect(body.chat.messages.map((message: { content: string }) => message.content))
        .toEqual(messages.map((message) => message.content));
    }

    const plain = await api.get(`/api/chats?id=${chatId}`, { headers: { 'accept-encoding': 'identity' } });
    expect(plain.headers()['content-encoding']).toBeUndefined();
    expect((await plain.json()).chat.messages).toHaveLength(messages.length);

    // The browser's own fetch decompresses the body before the app parses it.
    await page.unroute('**/api/chats**');
    const fromBrowser = await page.evaluate(async (id) => {
      const res = await fetch(`/api/chats?id=${encodeURIComponent(id)}`);
      const body = await res.json();
      return { encoding: res.headers.get('content-encoding'), count: body.chat.messages.length, last: body.chat.messages.at(-1).content };
    }, chatId);
    expect(fromBrowser.encoding).toMatch(/^(br|gzip)$/);
    expect(fromBrowser.count).toBe(messages.length);
    expect(fromBrowser.last).toBe(messages.at(-1)!.content);
  } finally {
    await api.delete(`/api/chats?id=${chatId}`);
  }
});
