import { expect, test } from '@playwright/test';
import { installMobileChatFixture, loginMobileFixture } from './helpers/mobileChatFixture';
import { createSlowAgent, deleteAgent, login, startBusyChat } from './followupQueueHelpers';

test('composer lists: "- " shows a bullet, Enter continues the list, Enter twice ends it, and Markdown is sent', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('Plan:');
  await box.press('Shift+Enter');
  await box.pressSequentially('- first');
  await expect(box).toHaveValue('Plan:\n• first');
  await box.press('Enter');
  await box.pressSequentially('second');
  await box.press('Enter');
  await box.press('Enter');
  await expect(box).toHaveValue('Plan:\n• first\n• second\n\n');
  await box.pressSequentially('1. step');
  await box.press('Enter');
  await box.pressSequentially('next');
  await box.press('Enter');
  await box.press('Enter');
  await box.pressSequentially('Thanks');
  await expect(box).toHaveValue('Plan:\n• first\n• second\n\n1. step\n2. next\n\nThanks');
  expect(fixture.acpRequests.filter(request => request.action === 'send')).toHaveLength(0);

  await box.press('Enter');
  await expect.poll(() => fixture.acpRequests.find(request => request.action === 'send')?.text)
    .toBe('Plan:\n- first\n- second\n\n1. step\n2. next\n\nThanks');
  await expect(page.locator('.messageContent li', { hasText: 'second' })).toBeVisible();
  await expect(page.locator('.messageContent ol li', { hasText: 'next' })).toBeVisible();
});

test('composer lists: an open @mention palette still owns Enter inside a list item', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('- ask @be');
  await expect(page.locator('.mentionDropdown .mentionItem', { hasText: '@beta' })).toBeVisible();
  await box.press('Enter');
  await expect(page.locator('.mentionDropdown')).toHaveCount(0);
  await expect(box).toHaveValue(/^• ask @beta\s*$/);
  expect(fixture.acpRequests.filter(request => request.action === 'send')).toHaveLength(0);
  await box.pressSequentially('review');
  await box.press('Enter');
  await expect(box).toHaveValue(/^• ask @beta\s*review\n• $/);
});

test('composer lists: Shift+Enter, Ctrl+Z and Ctrl+Enter keep their meaning inside a list', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hardware-keyboard shortcuts');
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('- ');
  await expect(box).toHaveValue('• ');
  await box.press('ControlOrMeta+z');
  await expect(box).toHaveValue('- ', { timeout: 2000 });
  await box.press('ControlOrMeta+a');
  await box.press('Delete');
  await box.pressSequentially('- one');
  await box.press('Shift+Enter');
  await box.pressSequentially('more');
  await expect(box).toHaveValue('• one\nmore');
  await box.press('Shift+Enter');
  await box.pressSequentially('- two');
  expect(fixture.acpRequests.filter(request => request.action === 'send')).toHaveLength(0);
  await box.press('Control+Enter');
  await expect.poll(() => fixture.acpRequests.filter(request => request.action === 'send').map(request => request.text))
    .toEqual(['- one\nmore\n- two']);
  await expect(box).toHaveValue('');
});

test('composer lists: a list queued as a follow-up while the agent works is queued as Markdown', async ({ page, isMobile }) => {
  test.skip(isMobile, 'the real-agent follow-up flow runs on desktop');
  await login(page);
  const api = page.context().request;
  const agentId = await createSlowAgent(api, { SLOW_AGENT_DELAY_MS: '8000' });
  try {
    const box = await startBusyChat(page, agentId);
    await box.click();
    await box.pressSequentially('- check');
    await box.press('Enter');
    await box.pressSequentially('fix');
    await box.press('Enter');
    await box.press('Enter');
    await expect(page.locator('.followupTray')).toHaveCount(0);
    await box.press('Enter');
    await expect(page.locator('.followupTray .followupText')).toHaveAttribute('title', '- check\n- fix');
  } finally {
    await deleteAgent(api, agentId);
  }
});
test('composer lists: sending with an unfinished bullet drops it', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('- first');
  await box.press('Enter');
  await expect(box).toHaveValue('• first\n• ');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => fixture.acpRequests.filter(request => request.action === 'send').map(request => request.text))
    .toEqual(['- first']);
});
