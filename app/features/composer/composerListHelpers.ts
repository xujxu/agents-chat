// Teams-style lists in the plain-text composer. Typing "- ", "* " or "1. " at the start of a line starts an
// indented list item ("- " shows a "•" bullet); Enter on a list line starts the next item, and Enter on an
// empty item ends the list. Tab nests an item under the one above it and Shift+Tab moves it out a level.
// Numbered items stay in order as lines are added or removed.
// The text stays Markdown: toMarkdownLists turns the bullets back into "- " when the message is sent.

export type ComposerEdit = { start: number; end: number; text: string; caret: number; /** The other end of the selection, if any. */ anchor?: number };

export const COMPOSER_BULLET = '•';
/** Shown before a top-level list item so the list stands out from the text; removed when the message is sent. */
export const COMPOSER_LIST_INDENT = '    ';

// A list item: "•" (its space may have been deleted), "-", "*", or "1." / "1)", then a space.
const LIST_ITEM = /^([ \t]*)(?:•[ \t]?|[-*][ \t]|(\d{1,9})([.)])[ \t])/;
// A marker whose space was deleted, with nothing after it.
const BARE_ITEM = /^([ \t]*)(?:•|\d{1,9}[.)])$/;
const EMPTY_ITEM = /^[ \t]*(?:•[ \t]*|(?:[-*]|\d{1,9}[.)])[ \t]+|[ \t]+\d{1,9}[.)])$/;
const NUMBERED_ITEM = /^([ \t]*)(\d{1,9})([.)])(?=[ \t]|$)/;
const BULLET_ITEM = /^([ \t]*)(?:•|[-*][ \t])/;
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

type Fence = { char: string; length: number } | null;

/** The code block state after `line`. As in CommonMark, only a fence of the same character and at least the same length closes a block. */
function nextFence(open: Fence, line: string): Fence {
  const match = FENCE_LINE.exec(line);
  if (!match) return open;
  const [, run, rest] = match;
  if (open) return run[0] === open.char && run.length >= open.length && !rest.trim() ? null : open;
  if (run[0] === '`' && rest.includes('`')) return null; // ```inline code```, not a fence
  return { char: run[0], length: run.length };
}

/** For each line, true if it is a code fence or inside a code block. */
function codeLines(lines: string[]): boolean[] {
  let open: Fence = null;
  return lines.map((line) => {
    const next = nextFence(open, line);
    const code = open !== null || next !== null;
    open = next;
    return code;
  });
}

function lineStartAt(value: string, index: number) {
  return index <= 0 ? 0 : value.lastIndexOf('\n', index - 1) + 1;
}

function lineEndAt(value: string, index: number) {
  const end = value.indexOf('\n', index);
  return end === -1 ? value.length : end;
}

/** True if `index` is inside a ``` or ~~~ code block, where lists are left alone. */
export function inCodeBlock(value: string, index: number) {
  let open: Fence = null;
  for (const line of value.slice(0, lineStartAt(value, index)).split('\n')) open = nextFence(open, line);
  return open !== null;
}

/** The single edit that turns `before` into `after`, leaving the caret at `caret`. */
function diffEdit(before: string, after: string, caret: number): ComposerEdit {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < before.length - start && tail < after.length - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { start, end: before.length - tail, text: after.slice(start, after.length - tail), caret };
}

/** After a typed space: turns "- " or "* " at the start of a line into a bullet, and indents a new top-level "- " or "1. " item. */
export function bulletAutoFormat(value: string, caret: number): ComposerEdit | null {
  const start = lineStartAt(value, caret);
  const typed = value.slice(start, caret);
  if (inCodeBlock(value, caret)) return null;
  const bullet = /^([ \t]*)[-*] $/.exec(typed);
  if (bullet) {
    const indent = bullet[1] ? '' : COMPOSER_LIST_INDENT;
    const at = start + bullet[1].length;
    return { start: at, end: at + 1, text: indent + COMPOSER_BULLET, caret: caret + indent.length };
  }
  if (/^\d{1,9}[.)] $/.test(typed)) return { start, end: start, text: COMPOSER_LIST_INDENT, caret: caret + COMPOSER_LIST_INDENT.length };
  return null;
}

/** The column where a list item's text starts: after its indent, its marker and one space. */
function contentColumn(line: string) {
  return /^[ \t]*(?:•|[-*]|\d{1,9}[.)])[ \t]?/.exec(line)![0].length;
}

/**
 * Keeps numbered items in order: in the paragraph around the caret (lines between blank lines), each numbered
 * item that follows another at the same indent gets the next number. A line that is not indented under an
 * item ends that item's list. When a number gains or loses a digit, the lines under its item move with it.
 * Returns null if nothing changes.
 */
export function renumberLists(value: string, caret: number): { value: string; caret: number } | null {
  if (!/\d[.)]/.test(value)) return null;
  const lines = value.split('\n');
  const code = codeLines(lines);
  const row = value.slice(0, caret).split('\n').length - 1;
  if (code[row] || !lines[row].trim()) return null;
  let first = row;
  while (first > 0 && lines[first - 1].trim() && !code[first - 1]) first--;
  let last = row;
  while (last < lines.length - 1 && lines[last + 1].trim() && !code[last + 1]) last++;

  let caretColumn = caret - (lineStartAt(value, caret));
  const levels = new Map<number, { delimiter: string | null; number: number; content: number }>();
  // Items whose number changed width: the lines indented under them move by `delta`.
  const shifts: { content: number; delta: number }[] = [];
  let changed = false;
  for (let i = first; i <= last; i++) {
    const line = lines[i];
    const lead = /^[ \t]*/.exec(line)![0].length;
    while (shifts.length && shifts[shifts.length - 1].content > lead) shifts.pop();
    const delta = shifts.reduce((sum, shift) => sum + shift.delta, 0);
    const numbered = NUMBERED_ITEM.exec(line);
    const item = numbered ?? BULLET_ITEM.exec(line);
    for (const [level, state] of levels) if (item ? level > lead : state.content > lead) levels.delete(level);

    let next = line;
    let column = i === row ? caretColumn : 0;
    if (item) {
      const content = contentColumn(line);
      if (!numbered) levels.set(lead, { delimiter: null, number: 0, content });
      else {
        const [, , digits, delimiter] = numbered;
        const previous = levels.get(lead);
        const number = previous && previous.delimiter === delimiter ? previous.number + 1 : Number(digits);
        levels.set(lead, { delimiter, number, content });
        if (number !== Number(digits)) {
          const text = String(number);
          next = line.slice(0, lead) + text + line.slice(lead + digits.length);
          const to = lead + digits.length;
          if (column >= to) column += text.length - digits.length;
          else if (column > lead) column = lead + text.length;
          if (text.length !== digits.length) shifts.push({ content, delta: text.length - digits.length });
        }
      }
    }
    if (delta > 0) { next = ' '.repeat(delta) + next; column += delta; }
    else if (delta < 0) {
      const remove = Math.min(-delta, lead);
      next = next.slice(remove);
      column = Math.max(0, column - remove);
    }
    if (i === row) caretColumn = column;
    if (next !== line) { lines[i] = next; changed = true; }
  }
  if (!changed) return null;
  let nextCaret = caretColumn;
  for (let i = 0; i < row; i++) nextCaret += lines[i].length + 1;
  return { value: lines.join('\n'), caret: nextCaret };
}
/** Applies `edit` to `value`, then renumbers the list around the caret: one edit, so one undo step. */
export function withRenumbering(value: string, edit: ComposerEdit): ComposerEdit {
  const next = value.slice(0, edit.start) + edit.text + value.slice(edit.end);
  const renumbered = renumberLists(next, edit.caret);
  return renumbered ? diffEdit(value, renumbered.value, renumbered.caret) : edit;
}

function isListLine(line: string) {
  return LIST_ITEM.test(line);
}

/** Enter on a list line: the edit that starts the next item or ends the list, or null for a normal Enter. */
export function listEnter(value: string, selStart: number, selEnd: number): ComposerEdit | null {
  if (value.slice(selStart, selEnd).includes('\n')) return null;
  const start = lineStartAt(value, selStart);
  const end = lineEndAt(value, selEnd);
  const line = value.slice(start, end);
  if (inCodeBlock(value, selStart)) return null;

  // The space after the marker was deleted: put it back and stay on this empty item. Enter again ends the list.
  const bare = BARE_ITEM.exec(line);
  if (bare && selStart === end && selEnd === end) {
    const previousLine = start > 0 ? value.slice(lineStartAt(value, start - 1), start - 1) : '';
    if (line.trimStart().startsWith(COMPOSER_BULLET) || bare[1] || isListLine(previousLine)) {
      return withRenumbering(value, { start: end, end, text: ' ', caret: end + 1 });
    }
  }

  const match = LIST_ITEM.exec(line);
  if (!match) return null;
  const [prefix, indent, number, delimiter] = match;
  const contentStart = start + prefix.length;
  if (selStart === start && selEnd === start) return { start, end: start, text: '\n', caret: start + 1 };
  const from = Math.max(selStart, contentStart);
  const to = Math.max(selEnd, from);
  const content = value.slice(contentStart, from) + value.slice(to, end);
  if (!content.trim()) {
    // Leave a blank line after the list so the next paragraph isn't joined to the last item.
    const previousLine = start > 0 ? value.slice(lineStartAt(value, start - 1), start - 1) : '';
    const text = previousLine.trim() ? '\n' : '';
    return withRenumbering(value, { start, end, text, caret: start + text.length });
  }
  const next = number ? `${Number(number) + 1}${delimiter}` : prefix.trimStart()[0];
  const text = `\n${indent}${next} `;
  return withRenumbering(value, { start: from, end: to, text, caret: from + text.length });
}

/**
 * Tab (or Shift+Tab with `outdent`) on list items: nests each selected item under the item above it at the same
 * level, or moves it out to its parent's level. A nested numbered item starts at 1 unless it continues a list.
 * Returns null if the caret isn't on a list item; a no-op edit if the items can't move, so Tab stays in the box.
 */
export function listIndent(value: string, selStart: number, selEnd: number, outdent: boolean): ComposerEdit | null {
  if (inCodeBlock(value, selStart)) return null;
  const lines = value.split('\n');
  const isItem = (line: string) => LIST_ITEM.test(line) || NUMBERED_ITEM.test(line);
  const firstRow = value.slice(0, selStart).split('\n').length - 1;
  let lastRow = value.slice(0, selEnd).split('\n').length - 1;
  if (lastRow > firstRow && selEnd === lineStartAt(value, selEnd)) lastRow--;
  if (!isItem(lines[firstRow])) return null;

  const code = codeLines(lines);
  const caretColumn = selStart - lineStartAt(value, selStart);
  const caretLine = lines[firstRow];
  for (let row = firstRow; row <= lastRow; row++) {
    const line = lines[row];
    if (code[row] || !isItem(line)) continue;
    const lead = /^[ \t]*/.exec(line)![0].length;
    let target = -1;
    for (let above = row - 1; above >= 0 && lines[above].trim() && !code[above]; above--) {
      if (!isItem(lines[above])) continue;
      const aboveLead = /^[ \t]*/.exec(lines[above])![0].length;
      if (outdent ? aboveLead < lead : aboveLead <= lead) {
        target = outdent ? aboveLead : aboveLead === lead ? contentColumn(lines[above]) : -1;
        break;
      }
    }
    if (target < 0) continue;
    let moved = ' '.repeat(target) + line.slice(lead);
    if (!outdent) moved = moved.replace(/^( *)\d{1,9}(?=[.)])/, '$11');
    lines[row] = moved;
  }
  let next = lines.join('\n');
  if (next === value) return { start: selStart, end: selStart, text: '', caret: selEnd, anchor: selStart };

  const rowStart = (text: string, row: number) => text.split('\n').slice(0, row).reduce((sum, line) => sum + line.length + 1, 0);
  if (selStart === selEnd) {
    const oldContent = contentColumn(caretLine);
    let caret = rowStart(next, firstRow) + contentColumn(lines[firstRow]) + Math.max(0, caretColumn - oldContent);
    const renumbered = renumberLists(next, caret);
    if (renumbered) ({ value: next, caret } = renumbered);
    return diffEdit(value, next, caret);
  }
  const renumbered = renumberLists(next, rowStart(next, firstRow));
  if (renumbered) next = renumbered.value;
  const anchor = rowStart(next, firstRow);
  return { ...diffEdit(value, next, anchor), anchor, caret: rowStart(next, lastRow) + next.split('\n')[lastRow].length };
}
/**
 * Turns the composer's lists back into Markdown, outside code blocks: bullets become "- " and the list indent
 * the composer adds is removed. An unfinished last item (the "• " or "2. " that Enter leaves behind) is dropped.
 * Call it before trimming, while the space after the marker is still there.
 */
export function toMarkdownLists(text: string): string {
  const lines = text.split('\n');
  const code = codeLines(lines);
  while (lines.length > 0 && !code[lines.length - 1] && (!lines[lines.length - 1].trim() || EMPTY_ITEM.test(lines[lines.length - 1]))) lines.pop();
  // The indent is removed only from a list whose first item has the composer's indent, and by the same amount
  // from every line of that list (nested items, continuation lines and code blocks), so nesting is kept.
  // A list starts again (and is checked for the indent again) at an item that is not indented under the list's
  // first item, or at an item with exactly the composer's indent after a blank line in a list typed without it.
  let inList = false;
  let strip = 0;
  let top = 0;
  let afterBlank = false;
  return lines.map((line, index) => {
    const item = !code[index] && isListLine(line);
    const lead = /^[ \t]*/.exec(line)![0].length;
    if (item && (!inList || lead < top || (afterBlank && !strip && lead === COMPOSER_LIST_INDENT.length))) {
      strip = line.startsWith(COMPOSER_LIST_INDENT) ? COMPOSER_LIST_INDENT.length : 0;
      top = contentColumn(line);
    }
    // A blank line keeps an item open: an indented line after it is still part of the item.
    if (item) inList = true;
    else if (line.trim() && lead === 0) inList = false;
    afterBlank = !code[index] && !line.trim();
    if (inList && strip && lead >= strip) line = line.slice(strip);
    return code[index] ? line : line.replace(/^([ \t]*)•[ \t]?/, '$1- ');
  }).join('\n');
}

// True while applyComposerEdit changes the text, so the input event it causes doesn't format the text again.
let applyingEdit = false;

/** Applies an edit so that it can be undone with Ctrl+Z and reaches the composer's input handler. */
export function applyComposerEdit(el: HTMLTextAreaElement, edit: ComposerEdit) {
  if (edit.start !== edit.end || edit.text) {
    el.setSelectionRange(edit.start, edit.end);
    applyingEdit = true;
    try {
      const done = edit.text ? document.execCommand('insertText', false, edit.text) : document.execCommand('delete');
      if (!done) {
        el.setRangeText(edit.text, edit.start, edit.end, 'end');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } finally {
      applyingEdit = false;
    }
  }
  el.setSelectionRange(Math.min(edit.anchor ?? edit.caret, edit.caret), Math.max(edit.anchor ?? edit.caret, edit.caret));
}

/** Composer keydown: handles Enter on a list line. Returns true if the key was handled. */
export function handleComposerListEnter(event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean; nativeEvent: { isComposing?: boolean }; currentTarget: HTMLTextAreaElement; preventDefault(): void }) {
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  const el = event.currentTarget;
  const edit = listEnter(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0);
  if (!edit) return false;
  // An IME (phone keyboard, CJK input) still owns this Enter: leave it to the IME, but never send a half-typed list.
  if (event.nativeEvent.isComposing) return true;
  event.preventDefault();
  applyComposerEdit(el, edit);
  return true;
}

/** Composer keydown: Tab / Shift+Tab on a list item nests it or moves it out. Returns true if the key was handled. */
export function handleComposerListTab(event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean; nativeEvent: { isComposing?: boolean }; currentTarget: HTMLTextAreaElement; preventDefault(): void }) {
  if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return false;
  const el = event.currentTarget;
  const edit = listIndent(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0, event.shiftKey);
  if (!edit) return false;
  event.preventDefault();
  applyComposerEdit(el, edit);
  return true;
}

/** Composer input: formats a list item typed at the start of a line, and keeps numbered items in order. */
export function handleComposerListInput(el: HTMLTextAreaElement, inputEvent: { inputType?: string; data?: string | null; isComposing?: boolean }) {
  if (applyingEdit || el.selectionStart !== el.selectionEnd || inputEvent.isComposing) return;
  if (inputEvent.inputType === 'historyUndo' || inputEvent.inputType === 'historyRedo') return;
  const caret = el.selectionStart ?? 0;
  if (inputEvent.inputType === 'insertText' && inputEvent.data === ' ') {
    const edit = bulletAutoFormat(el.value, caret);
    if (edit) { applyComposerEdit(el, withRenumbering(el.value, edit)); return; }
  }
  const renumbered = renumberLists(el.value, caret);
  if (renumbered) applyComposerEdit(el, diffEdit(el.value, renumbered.value, renumbered.caret));
}