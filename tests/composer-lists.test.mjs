import assert from 'node:assert/strict';
import test from 'node:test';
import { bulletAutoFormat, handleComposerListEnter, listEnter, toMarkdownLists } from '../app/features/composer/composerListHelpers.ts';

function enter(value, selStart = value.length, selEnd = selStart) {
  const edit = listEnter(value, selStart, selEnd);
  if (!edit) return null;
  const next = value.slice(0, edit.start) + edit.text + value.slice(edit.end);
  return next.slice(0, edit.caret) + '|' + next.slice(edit.caret);
}

function typedSpace(value) {
  const edit = bulletAutoFormat(value, value.length);
  return edit ? value.slice(0, edit.start) + edit.text + value.slice(edit.end) : null;
}

test('"- " or "* " typed at the start of a line becomes a bullet', () => {
  assert.equal(typedSpace('- '), '• ');
  assert.equal(typedSpace('* '), '• ');
  assert.equal(typedSpace('intro\n  - '), 'intro\n  • ');
  assert.equal(typedSpace('a - '), null);
  assert.equal(typedSpace('-- '), null);
  assert.equal(typedSpace('1. '), null, 'numbered items already look like a list');
  assert.equal(typedSpace('```\n- '), null, 'not inside a code block');
});

test('Enter on a list item starts the next one', () => {
  assert.equal(enter('• one'), '• one\n• |');
  assert.equal(enter('- one'), '- one\n- |');
  assert.equal(enter('intro\n1. one'), 'intro\n1. one\n2. |');
  assert.equal(enter('9) nine'), '9) nine\n10) |');
  assert.equal(enter('  • nested'), '  • nested\n  • |');
});

test('Enter in the middle of an item moves the rest to the next item', () => {
  assert.equal(enter('• onetwo', 5), '• one\n• |two');
  assert.equal(enter('• one two', 5, 6), '• one\n• |two', 'replaces the selection');
});

test('Enter on an empty item ends the list with a blank line after it', () => {
  assert.equal(enter('• one\n• '), '• one\n\n|');
  assert.equal(enter('1. one\n2. '), '1. one\n\n|');
  assert.equal(enter('• '), '|', 'nothing to separate from');
  assert.equal(enter('• one\n•  ', 7), '• one\n\n|', 'only spaces count as empty');
});

test('Enter outside a list, at the very start of an item, or in a code block', () => {
  assert.equal(enter('hello'), null);
  assert.equal(enter('2024 was good'), null);
  assert.equal(enter('-not a list'), null);
  assert.equal(enter('• one\nplain'), null);
  assert.equal(enter('```\n- code'), null);
  assert.equal(enter('• a\n• b', 0, 5), null, 'a selection across lines sends as before');
  assert.equal(enter('• one', 0), '\n|• one', 'pushes the item down');
});

test('bullets are sent as Markdown list items', () => {
  assert.equal(toMarkdownLists('intro\n• one\n  • two\n\nafter • not a bullet'), 'intro\n- one\n  - two\n\nafter • not a bullet');
  assert.equal(toMarkdownLists('```\n• kept\n```\n• one'), '```\n• kept\n```\n- one');
  assert.equal(toMarkdownLists('no bullets'), 'no bullets');
});

test('Enter key handling: modifiers keep their meaning and an IME never sends a half-typed list', () => {
  const keydown = (value, keys = {}) => {
    let prevented = false;
    const handled = handleComposerListEnter({
      key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...keys,
      nativeEvent: { isComposing: Boolean(keys.isComposing) },
      currentTarget: { value, selectionStart: value.length, selectionEnd: value.length },
      preventDefault: () => { prevented = true; },
    });
    return { handled, prevented };
  };
  for (const modifier of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey']) {
    assert.deepEqual(keydown('• one', { [modifier]: true }), { handled: false, prevented: false }, modifier);
  }
  assert.deepEqual(keydown('plain text', { isComposing: true }), { handled: false, prevented: false });
  assert.deepEqual(keydown('• 中文', { isComposing: true }), { handled: true, prevented: false }, 'the IME keeps the key; nothing is sent');
  assert.deepEqual(keydown('• one', { key: 'a' }), { handled: false, prevented: false });
});

test('code blocks follow CommonMark fences: only the same character and length closes them', () => {
  const longFence = '````markdown\n```js\n• keep this unchanged\n```\n````\n• one';
  assert.equal(toMarkdownLists(longFence), '````markdown\n```js\n• keep this unchanged\n```\n````\n- one');
  assert.equal(toMarkdownLists('~~~\n```\n• kept\n~~~\n• one'), '~~~\n```\n• kept\n~~~\n- one');
  assert.equal(toMarkdownLists('```inline``` is not a fence\n• one'), '```inline``` is not a fence\n- one');
  assert.equal(toMarkdownLists('```\n• open block, never closed'), '```\n• open block, never closed');
  assert.equal(typedSpace('````\n```\n- '), null, 'still inside the outer block');
  assert.equal(enter('````\n```\n• code'), null, 'still inside the outer block');
  assert.equal(enter('````\n```\n````\n• one'), '````\n```\n````\n• one\n• |', 'after the block closes');
});

test('an unfinished last item is dropped when the message is sent', () => {
  const send = (text) => toMarkdownLists(text).trim();
  assert.equal(send('• first\n• '), '- first');
  assert.equal(send('1. first\n2. '), '1. first');
  assert.equal(send('- first\n- \n\n'), '- first');
  assert.equal(send('intro\n• a\n•\n• '), 'intro\n- a');
  assert.equal(send('• '), '', 'an empty list is an empty message');
  assert.equal(send('first\n-'), 'first\n-', 'a lone "-" typed without a space is left alone');
  assert.equal(send('```\n- '), '```\n-', 'code blocks are left alone');
});