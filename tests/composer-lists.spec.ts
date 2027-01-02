import { expect, test } from '@playwright/test';
import { installMobileChatFixture, loginMobileFixture } from './helpers/mobileChatFixture';
import { createSlowAgent, deleteAgent, login, startBusyChat } from './followupQueueHelpers';

test('composer lists: "- " shows an indented bullet, Enter continues the list, Enter twice ends it, and Markdown is sent', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('Plan:');
  await box.press('Shift+Enter');
  await box.pressSequentially('- first');
  await expect(box).toHaveValue('Plan:\n    • first');
  await box.press('Enter');
  await box.pressSequentially('second');
  await box.press('Enter');
  await box.press('Enter');
  await expect(box).toHaveValue('Plan:\n    • first\n    • second\n\n');
  await box.pressSequentially('1. step');
  await box.press('Enter');
  await box.pressSequentially('next');
  await box.press('Enter');
  await box.press('Enter');
  await box.pressSequentially('Thanks');
  await expect(box).toHaveValue('Plan:\n    • first\n    • second\n\n    1. step\n    2. next\n\nThanks');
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
  await expect(box).toHaveValue(/^    • ask @beta\s*$/);
  expect(fixture.acpRequests.filter(request => request.action === 'send')).toHaveLength(0);
  await box.pressSequentially('review');
  await box.press('Enter');
  await expect(box).toHaveValue(/^    • ask @beta\s*review\n    • $/);
});

test('composer lists: Shift+Enter, Ctrl+Z and Ctrl+Enter keep their meaning inside a list', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hardware-keyboard shortcuts');
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('- ');
  await expect(box).toHaveValue('    • ');
  await box.press('ControlOrMeta+z');
  await expect(box).toHaveValue('- ', { timeout: 2000 });
  await box.press('ControlOrMeta+a');
  await box.press('Delete');
  await box.pressSequentially('- one');
  await box.press('Shift+Enter');
  await box.pressSequentially('more');
  await expect(box).toHaveValue('    • one\nmore');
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
  await expect(box).toHaveValue('    • first\n    • ');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => fixture.acpRequests.filter(request => request.action === 'send').map(request => request.text))
    .toEqual(['- first']);
});

test('composer lists: inserting a numbered item renumbers the rest, and a deleted space keeps the empty item', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('1. one');
  await box.press('Enter');
  await box.pressSequentially('two');
  await box.press('Enter');
  await box.pressSequentially('three');
  await expect(box).toHaveValue('    1. one\n    2. two\n    3. three');

  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(10, 10));
  await box.press('Enter');
  await box.pressSequentially('inserted');
  await expect(box).toHaveValue('    1. one\n    2. inserted\n    3. two\n    4. three');

  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await box.press('Enter');
  await box.press('Backspace');
  await expect(box).toHaveValue('    1. one\n    2. inserted\n    3. two\n    4. three\n    5.');
  await box.press('Enter');
  await expect(box).toHaveValue('    1. one\n    2. inserted\n    3. two\n    4. three\n    5. ');
  await box.press('Enter');
  await expect(box).toHaveValue('    1. one\n    2. inserted\n    3. two\n    4. three\n\n');
  await box.pressSequentially('Thanks');
  expect(fixture.acpRequests.filter(request => request.action === 'send')).toHaveLength(0);

  await box.press('Enter');
  await expect.poll(() => fixture.acpRequests.find(request => request.action === 'send')?.text)
    .toBe('1. one\n2. inserted\n3. two\n4. three\n\nThanks');
});

test('composer lists: a list copied from a sent message pastes back as a list', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('Plan:');
  await box.press('Shift+Enter');
  await box.pressSequentially('- first');
  await box.press('Enter');
  await box.pressSequentially('second');
  await box.press('Enter');
  await box.press('Enter');
  await box.pressSequentially('1. step');
  await box.press('Enter');
  await box.pressSequentially('next');
  const typed = await box.inputValue();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => fixture.acpRequests.filter(request => request.action === 'send').length).toBe(1);
  const sent = page.locator('.message.user .messageContent', { has: page.locator('li', { hasText: 'second' }) }).last();
  await expect(sent.locator('ol li', { hasText: 'next' })).toBeVisible();

  // The HTML a browser puts on the clipboard when the message is selected and copied.
  const html = await sent.evaluate((el) => el.innerHTML);
  await box.click();
  await box.evaluate((el: HTMLTextAreaElement, copied: string) => {
    const data = new DataTransfer();
    data.setData('text/html', copied);
    data.setData('text/plain', 'Plan:\nfirst\nsecond\nstep\nnext');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, html);
  await expect(box).toHaveValue('Plan:\n\n    • first\n    • second\n\n    1. step\n    2. next');
  expect(typed).toBe('Plan:\n    • first\n    • second\n\n    1. step\n    2. next');
});

test('composer lists: deleting a numbered item renumbers the rest, and restoring a space never moves the caret', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.fill('    1. one\n    2. two\n    3. three\n    4. four');
  // Select the whole "2. two" line and delete it.
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(10, 21));
  await box.press('Backspace');
  await expect(box).toHaveValue('    1. one\n    2. three\n    3. four');

  // A list without the composer indent (an older draft or pasted text): putting back the space after "2."
  // must not indent the line or move the caret.
  await box.fill('1. a\n2.');
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await box.press('Enter');
  await box.pressSequentially('b');
  await expect(box).toHaveValue('1. a\n2. b');
  expect(fixture.acpRequests.filter(request => request.action === 'send')).toHaveLength(0);
});

test('composer lists: a pasted list starts on its own line and continues the numbering of the list it joins', async ({ page }) => {
  await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  const paste = (html: string) => box.evaluate((el: HTMLTextAreaElement, copied: string) => {
    const data = new DataTransfer();
    data.setData('text/html', copied);
    data.setData('text/plain', copied.replace(/<[^>]+>/g, ' '));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, html);

  await box.fill('See:');
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4));
  await paste('<ul><li>x</li><li>y</li></ul>');
  await expect(box).toHaveValue('See:\n    • x\n    • y');

  await box.fill('    1. a\n    2. b');
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(8, 8));
  await paste('<ol><li>x</li><li>y</li></ol>');
  await expect(box).toHaveValue('    1. a\n    2. x\n    3. y\n    4. b');

  await box.fill('plain');
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 5));
  await paste('<p>no <b>list</b> here</p>');
  await expect(box).toHaveValue('plain', { timeout: 1000 });
});

test('composer lists: Tab nests an item, Shift+Tab moves it back, and Tab outside a list still moves focus', async ({ page, isMobile }) => {
  test.skip(isMobile, 'phone keyboards have no Tab key');
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('- one');
  await box.press('Enter');
  await box.press('Tab');
  await box.pressSequentially('sub');
  await expect(box).toHaveValue('    • one\n      • sub');
  await expect(box).toBeFocused();
  await box.press('Enter');
  await box.press('Shift+Tab');
  await box.pressSequentially('two');
  await expect(box).toHaveValue('    • one\n      • sub\n    • two');
  await box.press('Enter');
  await box.press('Enter');
  await box.pressSequentially('1. a');
  await box.press('Enter');
  await box.press('Tab');
  await box.pressSequentially('b');
  await expect(box).toHaveValue('    • one\n      • sub\n    • two\n\n    1. a\n       a. b');
  await box.press('Control+Enter');
  await expect.poll(() => fixture.acpRequests.filter(request => request.action === 'send').map(request => request.text))
    .toEqual(['- one\n  - sub\n- two\n\n1. a\n   1. b']);

  await box.pressSequentially('plain');
  await box.press('Tab');
  await expect(box).not.toBeFocused();
  await expect(box).toHaveValue('plain');
});

test('composer lists: nested numbered items show letters, are sent as numbers, and paste back with letters', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.fill('    1. first\n       1. sub one\n       1. sub two\n          1. deep\n    1. second');
  // Typing at the end renumbers the list into 1, a, b, i, 2.
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await box.pressSequentially('!');
  await expect(box).toHaveValue('    1. first\n       a. sub one\n       b. sub two\n          i. deep\n    2. second!');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect.poll(() => fixture.acpRequests.filter(request => request.action === 'send').map(request => request.text))
    .toEqual(['1. first\n   1. sub one\n   2. sub two\n      1. deep\n2. second!']);

  const sent = page.locator('.message.user .messageContent', { has: page.locator('li', { hasText: 'sub two' }) }).last();
  await expect(sent.locator('ol ol li', { hasText: 'sub two' })).toBeVisible();
  const styles = await sent.evaluate((el) => [...el.querySelectorAll('ol')].map((ol) => getComputedStyle(ol).listStyleType));
  expect(styles).toEqual(['decimal', 'lower-alpha', 'lower-roman']);

  const html = await sent.evaluate((el) => el.innerHTML);
  await box.evaluate((el: HTMLTextAreaElement, copied: string) => {
    const data = new DataTransfer();
    data.setData('text/html', copied);
    data.setData('text/plain', 'first\nsub one\nsub two\ndeep\nsecond!');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, html);
  await expect(box).toHaveValue('    1. first\n       a. sub one\n       b. sub two\n          i. deep\n    2. second!');
});

test('composer lists: wrapped lines of a long list item start under its text, and the indent goes away when the list is sent', async ({ page }) => {
  const fixture = await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  await box.pressSequentially('1. ');
  const item = 'when the flow starts from eventstream, this check should be applied, but not for the flow that starts from eventhouse or a mock source. '.repeat(3).trim();
  await box.evaluate((el: HTMLTextAreaElement, text: string) => {
    el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  }, item);
  await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.style.textIndent)).toMatch(/^\d+(\.\d+)?px hanging each-line$/);

  // Lay the text out as the textarea does and compare where the item's text and its wrapped lines start.
  const layout = await box.evaluate((el: HTMLTextAreaElement) => {
    const style = getComputedStyle(el);
    const mirror = document.createElement('div');
    for (const prop of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap', 'paddingLeft', 'paddingRight'] as const) mirror.style[prop] = style[prop];
    Object.assign(mirror.style, { position: 'absolute', left: '0', top: '0', visibility: 'hidden', boxSizing: 'border-box', width: `${el.clientWidth}px` });
    mirror.textContent = el.value;
    document.body.append(mirror);
    const node = mirror.firstChild!;
    const rect = (index: number) => { const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + 1); const rects = [...range.getClientRects()].filter(box => box.width > 0); return rects[rects.length - 1]; };
    const lineLeft = mirror.getBoundingClientRect().left + parseFloat(style.paddingLeft);
    const textStart = el.value.indexOf('when');
    const firstTop = rect(textStart).top;
    let wrapped = -1;
    for (let index = textStart; index < el.value.length; index++) if (el.value[index] !== ' ' && rect(index).top > firstTop + 2) { wrapped = index; break; }
    const result = { textLeft: rect(textStart).left - lineLeft, wrappedLeft: wrapped < 0 ? -1 : rect(wrapped).left - lineLeft, indent: parseFloat(el.style.textIndent), fits: el.scrollHeight <= el.clientHeight + 1 };
    mirror.remove();
    return result;
  });
  expect(layout.wrappedLeft).toBeGreaterThan(0);
  expect(Math.abs(layout.wrappedLeft - layout.textLeft)).toBeLessThan(1.5);
  expect(Math.abs(layout.indent - layout.textLeft)).toBeLessThan(1.5);
  expect(layout.fits).toBe(true);

  await box.press('Enter');
  await box.press('Enter');
  await expect(box).toHaveValue(`    1. ${item}\n\n`);
  await box.press('Enter');
  await expect.poll(() => fixture.acpRequests.find(request => request.action === 'send')?.text).toBe(`1. ${item}`);
  await expect(box).toHaveValue('');
  await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.style.textIndent)).toBe('');
});

/** Where the first list item's text starts on its first line and on its first wrapped line, laid out as the textarea does. */
function measureWrappedItem(el: HTMLTextAreaElement, word: string) {
  const style = getComputedStyle(el);
  const mirror = document.createElement('div');
  for (const prop of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap', 'paddingLeft', 'paddingRight'] as const) mirror.style[prop] = style[prop];
  Object.assign(mirror.style, { position: 'absolute', left: '0', top: '0', visibility: 'hidden', boxSizing: 'border-box', width: `${el.clientWidth}px` });
  mirror.textContent = el.value;
  document.body.append(mirror);
  const node = mirror.firstChild!;
  const rect = (index: number) => { const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + 1); const rects = [...range.getClientRects()].filter(box => box.width > 0); return rects[rects.length - 1]; };
  const lineLeft = mirror.getBoundingClientRect().left + parseFloat(style.paddingLeft);
  const textStart = el.value.indexOf(word);
  const firstTop = rect(textStart).top;
  let wrapped = -1;
  for (let index = textStart; index < el.value.length && el.value[index] !== '\n'; index++) if (el.value[index] !== ' ' && rect(index).top > firstTop + 2) { wrapped = index; break; }
  const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const result = { textLeft: rect(textStart).left - lineLeft, wrappedLeft: wrapped < 0 ? -1 : rect(wrapped).left - lineLeft, indent: parseFloat(el.style.textIndent), room };
  mirror.remove();
  return result;
}

async function pasteText(box: import('@playwright/test').Locator, text: string) {
  await box.evaluate((el: HTMLTextAreaElement, value: string) => {
    el.focus();
    el.setRangeText(value, el.selectionStart, el.selectionEnd, 'end');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  }, text);
}

test('composer lists: wrapped lines line up with the text after a tab-separated marker', async ({ page }) => {
  await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  const long = 'the eventstream check should be applied to this flow but not to the flow that starts from eventhouse or a mock source. '.repeat(3).trim();
  for (const marker of ['-\t', '\t1.\t', ' -\t']) {
    await box.fill('');
    await box.click();
    await pasteText(box, `${marker}${long}`);
    await expect(box).toHaveValue(`${marker}${long}`);
    await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.style.textIndent)).toMatch(/hanging each-line$/);
    const layout = await box.evaluate(measureWrappedItem, 'the eventstream');
    expect(layout.wrappedLeft, JSON.stringify({ marker, layout })).toBeGreaterThan(0);
    expect(Math.abs(layout.indent - layout.textLeft), JSON.stringify({ marker, layout })).toBeLessThan(1.5);
    expect(Math.abs(layout.wrappedLeft - layout.textLeft), JSON.stringify({ marker, layout })).toBeLessThan(1.5);
  }
});

test('composer lists: a deeply indented list leaves most of the width for wrapped text, also after the composer narrows', async ({ page }) => {
  await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  await box.click();
  const paragraph = 'This paragraph explains why the eventstream flow needs the check and should stay readable. '.repeat(4).trim();
  await pasteText(box, `${'\t'.repeat(12)}- ${paragraph}`);
  await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.style.textIndent)).toMatch(/hanging each-line$/);
  const wide = await box.evaluate(measureWrappedItem, 'This paragraph');
  expect(wide.indent).toBeLessThanOrEqual(wide.room * 0.4 + 0.5);
  expect(Math.abs(wide.wrappedLeft - wide.indent)).toBeLessThan(1.5);

  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: Math.round(viewport.width * 0.6), height: viewport.height });
  await expect.poll(async () => {
    const narrow = await box.evaluate(measureWrappedItem, 'This paragraph');
    return narrow.room < wide.room && Math.abs(narrow.indent - narrow.room * 0.4) < 0.5;
  }).toBe(true);
  const scroll = await box.evaluate((el: HTMLTextAreaElement) => el.scrollWidth - el.clientWidth);
  expect(scroll).toBeLessThanOrEqual(1);
});

/**
 * How far the composer's hanging indent pushes lines that start after Enter, measured in the real textarea:
 * with wrapping off, only those lines and the first line remain, and the first line is never indented.
 */
function shiftAfterEnter(el: HTMLTextAreaElement) {
  const { whiteSpace, textIndent } = el.style;
  el.style.whiteSpace = 'pre';
  const indented = el.scrollWidth;
  el.style.textIndent = '0px';
  const plain = el.scrollWidth;
  Object.assign(el.style, { whiteSpace, textIndent });
  return indented - plain;
}

test('composer lists: items typed after Enter stay at the list indent, whether the list starts the message or follows a sentence', async ({ page, browserName }) => {
  await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const box = page.locator('textarea.composerTextarea');
  const long = 'when the first line is a bullet and Enter is pressed at its end the next item must not look like a sub-bullet. '.repeat(2).trim();

  // A list on the first line: Enter continues it at the same indent.
  await box.click();
  await box.pressSequentially('1. dsddsd');
  await box.press('Enter');
  await pasteText(box, long);
  await expect(box).toHaveValue(`    1. dsddsd\n    2. ${long}`);
  // A list after a sentence: Shift+Enter, then "1 " starts it at the normal list indent.
  await box.press('Enter');
  await box.press('Enter');
  await box.pressSequentially('A few bugs in input box bullet format:');
  await box.press('Shift+Enter');
  await box.pressSequentially('1. ');
  await pasteText(box, long);
  await expect(box).toHaveValue(`    1. dsddsd\n    2. ${long}\n\nA few bugs in input box bullet format:\n    1. ${long}`);

  expect(await box.evaluate(shiftAfterEnter)).toBeLessThan(1);
  // Safari lays a hanging indent out per line, so wrapped lines keep it; Chromium textareas cannot, so they drop it.
  await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.style.textIndent))
    .toMatch(browserName === 'webkit' ? /hanging each-line$/ : /^$/);

  // A single long item still gets the indent everywhere: there are no lines after Enter for it to push.
  await box.fill('');
  await pasteText(box, `    1. ${long}`);
  await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.style.textIndent)).toMatch(/hanging each-line$/);

  // Enter adds a second line; deleting it back to one item restores the indent.
  await box.press('Enter');
  await expect(box).toHaveValue(`    1. ${long}\n    2. `);
  expect(await box.evaluate(shiftAfterEnter)).toBeLessThan(1);
  for (let i = 0; i < 12 && (await box.inputValue()).includes('\n'); i += 1) await box.press('Backspace');
  await expect(box).toHaveValue(`    1. ${long}`);
  await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.style.textIndent)).toMatch(/hanging each-line$/);
});

test('composer attachments: an attached image can be previewed before it is sent, by click, tap or keyboard', async ({ page }) => {
  await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
  const longName = 'a-very-long-screenshot-name-from-the-eventstream-canvas-with-the-details-pane-open.png';
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'diagram.png', mimeType: 'image/png', buffer: png },
    { name: longName, mimeType: 'image/png', buffer: png },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') },
  ]);
  const lightbox = page.locator('.lightboxImg');
  const preview = page.getByRole('button', { name: 'Preview diagram.png' });
  await expect(preview).toBeVisible();
  await preview.click();
  await expect(lightbox).toHaveAttribute('src', /^data:image\/png/);
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(lightbox).toHaveCount(0);

  // The chip's edge, outside the thumbnail and name, opens the preview too: it is the easiest spot to tap on a phone.
  const chip = page.locator('.attachmentChip', { hasText: 'diagram.png' });
  const chipBox = (await chip.boundingBox())!;
  const buttonBox = (await preview.boundingBox())!;
  expect(buttonBox.y).toBeLessThanOrEqual(chipBox.y + 1.5);
  expect(buttonBox.y + buttonBox.height).toBeGreaterThanOrEqual(chipBox.y + chipBox.height - 1.5);
  for (const [x, y] of [[chipBox.x + 4, chipBox.y + chipBox.height / 2], [buttonBox.x + buttonBox.width / 2, chipBox.y + 2]]) {
    await page.mouse.click(x, y);
    await expect(lightbox).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);
  }

  await preview.focus();
  await page.keyboard.press('Enter');
  await expect(lightbox).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);

  // A long name is cut short inside its chip, and its remove button stays visible.
  const longChip = page.locator('.attachmentChip', { hasText: longName });
  const tray = (await page.locator('.attachmentTray').boundingBox())!;
  const longBox = (await longChip.boundingBox())!;
  expect(longBox.x + longBox.width).toBeLessThanOrEqual(tray.x + tray.width + 1);
  await expect(page.getByRole('button', { name: `Remove ${longName}` })).toBeInViewport();

  // Files other than images have nothing to preview; removing an image does not open it.
  await expect(page.getByRole('button', { name: 'Preview notes.txt' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove diagram.png' }).click();
  await expect(chip).toHaveCount(0);
  await expect(lightbox).toHaveCount(0);
  await expect(page.locator('.attachmentChip')).toHaveCount(2);
});

test('composer attachments: hovering an attached image shows a larger preview above it, and a tap on a phone opens the full preview', async ({ page, isMobile }) => {
  await installMobileChatFixture(page);
  await loginMobileFixture(page);
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#2b6cb0';
    context.fillRect(0, 0, 400, 300);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('input[type="file"]').setInputFiles([
    { name: 'canvas.png', mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') },
  ]);
  const chip = page.locator('.attachmentChip', { hasText: 'canvas.png' });
  const button = page.getByRole('button', { name: 'Preview canvas.png' });
  const hover = page.locator('.attachmentHoverPreview');
  const lightbox = page.locator('.lightboxImg');
  // The image chip shows the picture instead of a text-only tooltip; other files keep their tooltip.
  await expect(chip).not.toHaveAttribute('title');
  await expect(page.locator('.attachmentChip', { hasText: 'notes.txt' })).toHaveAttribute('title', /notes\.txt/);

  if (isMobile) {
    await button.tap();
    await expect(lightbox).toBeVisible();
    await expect(hover).toHaveCount(0);
    return;
  }

  await page.mouse.move(1, 1);
  await button.hover();
  await expect(hover).toBeVisible();
  await expect(hover.locator('img')).toHaveAttribute('src', /^data:image\/png/);
  await expect(hover).toContainText('canvas.png');
  // It uses the theme's panel colors, so it is framed rather than a bare image on top of the chat.
  expect(await hover.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
  const imageSize = await hover.locator('img').evaluate((img: HTMLImageElement) => ({ width: img.getBoundingClientRect().width, loaded: img.complete && img.naturalWidth > 0 }));
  expect(imageSize.loaded).toBe(true);
  expect(imageSize.width).toBeGreaterThan(100);
  // It sits above the chip, fully inside the window.
  const chipBox = (await chip.boundingBox())!;
  const hoverBox = (await hover.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(hoverBox.y + hoverBox.height).toBeLessThanOrEqual(chipBox.y);
  expect(hoverBox.y).toBeGreaterThanOrEqual(0);
  expect(hoverBox.x + hoverBox.width).toBeLessThanOrEqual(viewport.width);

  await page.mouse.move(1, 1);
  await expect(hover).toHaveCount(0);
  await expect(button).not.toHaveAttribute('aria-describedby');

  // Escape hides a preview shown by the mouse while focus stays in the message box, and the text is kept.
  const box = page.locator('textarea.composerTextarea');
  await box.fill('keep this draft');
  await box.focus();
  await button.hover();
  await expect(hover).toBeVisible();
  // Screen readers announce the name, type and size of the image with its button.
  const describedBy = await button.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  await expect(page.locator(`[id="${describedBy}"]`)).toHaveAttribute('role', 'tooltip');
  await expect(button).toHaveAccessibleDescription(/canvas\.png · .+ · .+/);
  await page.keyboard.press('Escape');
  await expect(hover).toHaveCount(0);
  await expect(button).not.toHaveAttribute('aria-describedby');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('keep this draft');
  await page.mouse.move(1, 1);

  // A click opens the full preview and hides the small one.
  await button.click();
  await expect(lightbox).toBeVisible();
  await expect(hover).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);

  // Keyboard focus shows it too, and Escape or moving focus away hides it.
  await page.mouse.move(1, 1);
  await page.getByRole('button', { name: 'Remove canvas.png' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(button).toBeFocused();
  await expect(hover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(hover).toHaveCount(0);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await expect(hover).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(hover).toHaveCount(0);

  // Removing the image while hovering it removes its preview.
  await button.hover();
  await expect(hover).toBeVisible();
  await page.evaluate(() => (document.querySelector('[aria-label="Remove canvas.png"]') as HTMLButtonElement).click());
  await expect(chip).toHaveCount(0);
  await expect(hover).toHaveCount(0);
});