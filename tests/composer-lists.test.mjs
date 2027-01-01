import assert from 'node:assert/strict';
import test from 'node:test';
import { bulletAutoFormat, formatOrdinal, handleComposerListEnter, handleComposerListInput, listEnter, listHangingPrefix, listIndent, listPrefixWidth, parseOrdinal, renumberLists, toMarkdownLists } from '../app/features/composer/composerListHelpers.ts';
import { htmlHasList, htmlToComposerText } from '../app/features/composer/composerListPaste.ts';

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

test('"- " or "* " typed at the start of a line becomes an indented bullet', () => {
  assert.equal(typedSpace('- '), '    • ');
  assert.equal(typedSpace('* '), '    • ');
  assert.equal(typedSpace('intro\n  - '), 'intro\n  • ', 'an indent typed by hand is kept');
  assert.equal(typedSpace('a - '), null);
  assert.equal(typedSpace('-- '), null);
  assert.equal(typedSpace('```\n- '), null, 'not inside a code block');
});

test('"1. " typed at the start of a line is indented like a bullet', () => {
  assert.equal(typedSpace('1. '), '    1. ');
  assert.equal(typedSpace('intro\n3) '), 'intro\n    3) ');
  assert.equal(typedSpace('    1. '), null, 'already indented');
  assert.equal(typedSpace('2024 '), null);
  assert.equal(typedSpace('```\n1. '), null, 'not inside a code block');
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

test('Enter between numbered items renumbers the items after it', () => {
  assert.equal(enter('    1. one\n    2. two\n    3. three', 10), '    1. one\n    2. |\n    3. two\n    4. three');
  assert.equal(enter('    1. one\n    2. two\n\n    1. other', 10), '    1. one\n    2. |\n    3. two\n\n    1. other', 'a list after a blank line keeps its numbers');
  assert.equal(enter('    8. a\n    9. b', 8), '    8. a\n    9. |\n    10. b');
  assert.equal(enter('    1. a\n      • sub\n    2. b', 8), '    1. a\n    2. |\n      • sub\n    3. b', 'nested items are skipped');
});

test('numbered items are renumbered after a line is removed, keeping the caret in place', () => {
  const at = (value, caret) => {
    const result = renumberLists(value, caret);
    return result && result.value.slice(0, result.caret) + '|' + result.value.slice(result.caret);
  };
  assert.equal(at('    1. a\n    3. c\n    4. d', 8), '    1. a|\n    2. c\n    3. d');
  assert.equal(at('    1. a\n    3. c', 16), '    1. a\n    2. |c', 'caret after a changed number');
  assert.equal(at('    1. a\n    13. c', 14), '    1. a\n    2|. c', 'caret inside a changed number');
  assert.equal(at('    1. a\n    2. b', 3), null, 'already in order');
  assert.equal(at('    1. a\n    1) b', 3), null, 'a different delimiter starts a new list');
  assert.equal(at('```\n1. a\n3. b\n```', 6), null, 'not inside a code block');
  assert.equal(at('    1. a\n\n    3. c', 13), null, 'a blank line separates lists');
});

test('Enter on an item whose space was deleted keeps the empty item; Enter again ends the list', () => {
  assert.equal(enter('    • one\n    •'), '    • one\n    • |');
  assert.equal(enter('    • one\n    • |'.replace('|', '')), '    • one\n\n|');
  assert.equal(enter('    1. one\n    2.'), '    1. one\n    2. |');
  assert.equal(enter('•'), '• |');
  assert.equal(enter('1. one\n2.'), '1. one\n2. |', 'a number after a list item');
  assert.equal(enter('Pick one\n2.'), null, 'a plain "2." line is not a list');
  assert.equal(enter('    •two'), '    •two\n    • |', 'a bullet with text right after it is still an item');
});

test('sending removes the list indent and turns bullets into Markdown', () => {
  const send = (text) => toMarkdownLists(text).trim();
  assert.equal(send('Plan:\n    • one\n      • nested\n    • two'), 'Plan:\n- one\n  - nested\n- two');
  assert.equal(send('    1. one\n    2. two\n\nThanks'), '1. one\n2. two\n\nThanks');
  assert.equal(send('    • one\n\n      second paragraph\nafter'), '- one\n\n  second paragraph\nafter');
  assert.equal(send('    •two'), '- two');
  assert.equal(send('    1. one\n    2.'), '1. one', 'an unfinished numbered item is dropped');
  assert.equal(send('```\n    • code\n```'), '```\n    • code\n```');
  assert.equal(send('- a\n    - b\n- c'), '- a\n    - b\n- c', 'Markdown typed without the composer indent keeps its nesting');
  assert.equal(send('1. a\n    1. b\n2. c'), '1. a\n    1. b\n2. c');
  assert.equal(send('    • a\n      ```\n      x\n      ```\n    • b'), '- a\n  ```\n  x\n  ```\n- b', 'a code block inside an item moves with it');
  assert.equal(send('    • a\n```\nx\n```'), '- a\n```\nx\n```', 'a code block after the list is left alone');
});

const el = (name, children = [], attrs = {}) => ({
  nodeType: 1, nodeName: name, childNodes: children.map((c) => (typeof c === 'string' ? { nodeType: 3, nodeName: '#text', textContent: c, childNodes: [] } : c)),
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); },
  getAttribute: (key) => attrs[key] ?? null,
});

test('a pasted list keeps its bullets and numbers', () => {
  const html = el('BODY', [
    el('P', ['Plan:']), '\n',
    el('UL', ['\n', el('LI', ['first ', el('CODE', ['npm test'])]), '\n', el('LI', ['second', el('OL', [el('LI', ['a']), el('LI', ['b'])])])]),
    el('OL', [el('LI', [el('P', ['step'])]), el('LI', [el('P', ['next'])])], { start: '3' }),
    el('P', ['Thanks']),
  ]);
  const text = htmlToComposerText(html);
  assert.equal(text, 'Plan:\n\n    • first `npm test`\n    • second\n      1. a\n      2. b\n\n    3. step\n    4. next\n\nThanks');
  assert.equal(toMarkdownLists(text), 'Plan:\n\n- first `npm test`\n- second\n  1. a\n  2. b\n\n3. step\n4. next\n\nThanks');
});

test('a pasted code block is fenced outside lists, and buttons are left out', () => {
  const html = el('BODY', [el('UL', [el('LI', ['one'])]), el('PRE', [el('CODE', ['let a = 1;\n  a++;\n'])]), el('BUTTON', ['Copy'])]);
  assert.equal(htmlToComposerText(html), '    • one\n\n```\nlet a = 1;\n  a++;\n```');
});

test('only HTML with list items is rebuilt from the HTML', () => {
  assert.equal(htmlHasList('<ul><li>one</li></ul>'), true);
  assert.equal(htmlHasList('<LI class="x">one</LI>'), true);
  assert.equal(htmlHasList('<p>plain</p><link rel="x">'), false);
});

test('typing renumbers the list, but not while an IME is composing or during undo', () => {
  const textarea = (value, caret) => {
    const el = { value, selectionStart: caret, selectionEnd: caret, setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; } };
    globalThis.document = {
      execCommand(command, _ui, text = '') {
        el.value = el.value.slice(0, el.selectionStart) + (command === 'delete' ? '' : text) + el.value.slice(el.selectionEnd);
        return true;
      },
    };
    return el;
  };
  try {
    const outOfOrder = '    1. a\n    3. c';
    for (const event of [{ inputType: 'insertCompositionText', data: 'a', isComposing: true }, { inputType: 'historyUndo' }, { inputType: 'historyRedo' }]) {
      const el = textarea(outOfOrder, 8);
      handleComposerListInput(el, event);
      assert.equal(el.value, outOfOrder, event.inputType);
    }
    const el = textarea(outOfOrder, 8);
    handleComposerListInput(el, { inputType: 'deleteContentBackward' });
    assert.equal(el.value, '    1. a\n    2. c');
    assert.equal(el.selectionStart, 8, 'the caret stays put');
  } finally {
    delete globalThis.document;
  }
});

test('renumbering stays inside a list: a line that is not part of an item ends the list', () => {
  assert.equal(renumberLists('2024. Revenue\nSummary\n2026. Forecast', 5), null);
  assert.equal(renumberLists('    1. a\nmore\n    5. b', 3), null, 'an unindented line (Shift+Enter) ends the list');
  assert.equal(renumberLists('    1. a\n       more\n    5. b', 3)?.value, '    1. a\n       more\n    2. b', 'a line indented under the item keeps the list going');
  assert.equal(renumberLists('    1. a\n      • sub\n    5. b', 3)?.value, '    1. a\n      • sub\n    2. b');
});

test('when a number gains or loses a digit, the lines under its item move with it', () => {
  const at = (value, caret) => {
    const result = renumberLists(value, caret);
    return result && result.value.slice(0, result.caret) + '|' + result.value.slice(result.caret);
  };
  assert.equal(at('    9. a\n    9. b\n       more\n       • sub\n         deeper\n    11. c', 3),
    '   | 9. a\n    10. b\n        more\n        • sub\n          deeper\n    11. c');
  assert.equal(at('    9. a\n    100. b\n         • sub', 35), '    9. a\n    10. b\n        • sub|', 'shrinking moves them back, and the caret with them');
  assert.equal(enter('    8. a\n    9. b\n       • sub', 8), '    8. a\n    9. |\n    10. b\n        • sub');
});

test('each list is checked for the composer indent on its own when sent', () => {
  const send = (text) => toMarkdownLists(text).trim();
  assert.equal(send('- first\n\n    1. second'), '- first\n\n1. second', 'a composer list after a pasted list');
  assert.equal(send('    • first\n\n1. second\n    • nested'), '- first\n\n1. second\n    - nested', 'a pasted list after a composer list');
  assert.equal(send('- a\n    - b\n- c'), '- a\n    - b\n- c', 'nesting typed without a blank line is kept');
});

test('Tab nests a list item under the one above it, and Shift+Tab moves it back out', () => {
  // "|" marks the caret, "[" and "]" a selection.
  const tab = (marked, outdent = false) => {
    const start = marked.search(/[|[]/);
    const value = marked.replace(/[|[\]]/g, '');
    const end = marked.includes(']') ? marked.indexOf(']') - 1 : start;
    const edit = listIndent(value, start, end, outdent);
    if (!edit) return null;
    const next = value.slice(0, edit.start) + edit.text + value.slice(edit.end);
    const from = Math.min(edit.anchor ?? edit.caret, edit.caret);
    const to = Math.max(edit.anchor ?? edit.caret, edit.caret);
    return from === to ? next.slice(0, to) + '|' + next.slice(to) : next.slice(0, from) + '[' + next.slice(from, to) + ']' + next.slice(to);
  };
  assert.equal(tab('    • a\n    • |'), '    • a\n      • |', 'an empty item made by Enter');
  assert.equal(tab('    • a\n    • b|'), '    • a\n      • b|');
  assert.equal(tab('    • a\n      • b|', true), '    • a\n    • b|');
  assert.equal(tab('    1. a\n    2. b|\n    3. c'), '    1. a\n       a. b|\n    2. c', 'a nested numbered item starts at a, and the rest renumber');
  assert.equal(tab('    1. a\n       a. b\n    2. c|'), '    1. a\n       a. b\n       b. c|', 'and continues a nested list above it');
  assert.equal(tab('    1. a\n       a. b|\n    2. c', true), '    1. a\n    2. b|\n    3. c');
  assert.equal(tab('    • a\n    • b\n    • c|'), '    • a\n    • b\n      • c|');
  assert.equal(tab('    • a\n    [• b\n    • c]'), '    • a\n[      • b\n      • c]', 'every selected item moves');
  assert.equal(tab('    • |a'), '    • |a', 'the first item has nothing to nest under: Tab is kept in the box');
  assert.equal(tab('    • a|', true), '    • a|', 'a top-level item stays');
  assert.equal(tab('plain text|'), null, 'Tab outside a list moves focus as usual');
  assert.equal(tab('```\n    • a\n    • b|'), null, 'not in a code block');
});

test('nested numbered lists count with letters, then roman numerals, and are sent as numbers', () => {
  for (const [n, alpha, roman] of [[1, 'a', 'i'], [4, 'd', 'iv'], [9, 'i', 'ix'], [26, 'z', 'xxvi'], [27, 'aa', 'xxvii']]) {
    assert.equal(formatOrdinal(n, 'alpha'), alpha);
    assert.equal(formatOrdinal(n, 'roman'), roman);
    assert.equal(parseOrdinal(alpha, 'alpha'), n);
    assert.equal(parseOrdinal(roman, 'roman'), n);
  }
  const deep = '    1. a\n       1. x\n       1. y\n          1. deep\n          1. more\n    1. b';
  assert.equal(renumberLists(deep, 3)?.value, '    1. a\n       a. x\n       b. y\n          i. deep\n          ii. more\n    2. b');
  assert.equal(renumberLists('    a. note\n    c. more', 3), null, 'letters outside a numbered list are text');
  assert.equal(renumberLists('    • a\n      1. x\n      3. y', 3)?.value, '    • a\n      1. x\n      2. y', 'a numbered list under a bullet counts with numbers');
  assert.equal(enter('    1. a\n       a. x'), '    1. a\n       a. x\n       b. |');
  assert.equal(enter('    1. a\n       a. x\n          i. deep'), '    1. a\n       a. x\n          i. deep\n          ii. |');
  assert.equal(enter('    1. a\n       b.'), '    1. a\n       b. |', 'a letter whose space was deleted');
  const send = (text) => toMarkdownLists(text).trim();
  assert.equal(send('    1. a\n       a. x\n       b. y\n          i. deep\n          ii. more\n    2. b'), '1. a\n   1. x\n   2. y\n      1. deep\n      2. more\n2. b');
  assert.equal(send('    1. a\n       a. x\n       b. '), '1. a\n   1. x', 'an unfinished lettered item is dropped');
  assert.equal(send('Note:\n    a. not a list'), 'Note:\n    a. not a list', 'a letter outside a numbered list is sent as typed');
});

test('a pasted nested numbered list keeps its letters and roman numerals', () => {
  const html = el('OL', [el('LI', ['a', el('OL', [el('LI', ['x']), el('LI', ['y', el('OL', [el('LI', ['deep'])])])])]), el('LI', ['b'])]);
  const text = htmlToComposerText(el('BODY', [html]));
  assert.equal(text, '    1. a\n       a. x\n       b. y\n          i. deep\n    2. b');
  assert.equal(toMarkdownLists(text), '1. a\n   1. x\n   2. y\n      1. deep\n2. b');
});

test('Tab and Shift+Tab move an item together with its nested items and continuation lines', () => {
  const tab = (value, caret, outdent = false, end = caret) => {
    const edit = listIndent(value, caret, end, outdent);
    return edit && value.slice(0, edit.start) + edit.text + value.slice(edit.end);
  };
  const list = '    1. A\n    2. B\n       a. Child of B\n          more text\n    3. C';
  const nested = '    1. A\n       a. B\n          i. Child of B\n             more text\n    2. C';
  assert.equal(tab(list, 16), nested);
  assert.equal(tab(nested, 16, true), list);
  assert.equal(tab('    • A\n    • B\n      • child\n    • C', 12), '    • A\n      • B\n        • child\n    • C');
  assert.equal(tab(list, 13, false, 30), nested, 'a selection with the item and its child moves them once');
});

test('sending keeps nesting when a letter becomes a wider number', () => {
  const ten = '    1. A\n' + 'abcdefghi'.split('').map((l) => `       ${l}. x\n`).join('') + '       j. ten\n          • child\n             more\n       k. eleven\n    2. B';
  const sent = toMarkdownLists(ten);
  assert.match(sent, /\n {3}10\. ten\n {7}- child\n {10}more\n {3}11\. eleven\n2\. B$/);
  assert.equal(toMarkdownLists('    1. A\n       a. x\n          iv. four\n              • child'), '1. A\n   1. x\n      4. four\n         - child', 'a narrower marker moves its lines back');
});

test('an indented letter outside a numbered list is text: not dropped on send, and Enter is a normal Enter', () => {
  assert.equal(toMarkdownLists('Note:\n    a.').trim(), 'Note:\n    a.');
  assert.equal(toMarkdownLists('Note:\n    a. ').trim(), 'Note:\n    a.');
  assert.equal(toMarkdownLists('• x\n  b. ').trim(), '- x\n  b.', 'not under a bullet that is not in a numbered list');
  assert.equal(enter('Note:\n    a.'), null);
  assert.equal(enter('Note:\n    a. first'), null);
  assert.equal(enter('    1. x\n       • y\n         a.'), '    1. x\n       • y\n         a. |', 'a letter under a bullet in a numbered list is an item');
});

test('wrapped lines line up with the text of the least-indented list item', () => {
  assert.equal(listHangingPrefix('Plain text that has no list'), '');
  assert.equal(listHangingPrefix('Feedback:\n    1. first\n       a. nested\n    2. second'), '    1. ');
  assert.equal(listHangingPrefix('Plan:\n        • deep\n    • top'), '    • ');
  assert.equal(listHangingPrefix('Note:\n    a. not a list'), '');
  assert.equal(listHangingPrefix('```\n- code\n```\ntext'), '');
});

test('wrapped-line indent: an unindented list and a bullet list use their own marker width', () => {
  assert.equal(listHangingPrefix('1. one\n   a. sub'), '1. ');
  assert.equal(listHangingPrefix('- a\n- b'), '- ');
  assert.equal(listHangingPrefix('Plan:\n    •no space yet'), '    •');
});

test('letters under a bullet in a numbered item, and indented letters after the list ends, are told apart in long texts', () => {
  assert.equal(
    toMarkdownLists('1. top\n   • bullet\n      a. deep\n      b. deeper\n   a. back'),
    '1. top\n   - bullet\n      1. deep\n      2. deeper\n   1. back',
  );
  assert.equal(
    toMarkdownLists('    1. top\n       a. x\n       b. y\n\nNote:\n       a. text\n       b. text'),
    '1. top\n   1. x\n   2. y\n\nNote:\n       a. text\n       b. text',
  );
  const notes = 'Note:\n' + '    a. text\n'.repeat(8000);
  const started = performance.now();
  assert.equal(toMarkdownLists(notes), notes.trimEnd());
  assert.equal(listHangingPrefix(notes), '');
  assert.ok(performance.now() - started < 1000, 'checking each line should not walk every line above it again');
});

test('listPrefixWidth advances tabs to the next tab stop, skipping one closer than half a space', () => {
  const measure = text => text === ' ' ? 10 : text.length * 9.5;
  assert.equal(listPrefixWidth('-\t', measure, 80), 80);
  assert.equal(listPrefixWidth('\t1.\t', measure, 80), 160);
  assert.equal(listPrefixWidth('    1. ', measure, 80), 66.5);
  assert.equal(listPrefixWidth('12345678\t', measure, 80), 160);
  assert.equal(listPrefixWidth('1234567\t', measure, 80), 80);
});
