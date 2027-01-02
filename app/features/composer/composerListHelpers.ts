// Teams-style lists in the plain-text composer. Typing "- ", "* " or "1. " at the start of a line starts an
// indented list item ("- " shows a "•" bullet); Enter on a list line starts the next item, and Enter on an
// empty item ends the list. Tab nests an item under the one above it and Shift+Tab moves it out a level.
// Numbered items stay in order as lines are added or removed.
// The text stays Markdown: toMarkdownLists turns the bullets back into "- " when the message is sent.

export type ComposerEdit = { start: number; end: number; text: string; caret: number; /** The other end of the selection, if any. */ anchor?: number };

export const COMPOSER_BULLET = '•';
/** Shown before a top-level list item so the list stands out from the text; removed when the message is sent. */
export const COMPOSER_LIST_INDENT = '    ';

// A numbered item's marker: a number, or (only on an indented line, as in a nested list) a letter or roman numeral.
const ORDINAL = String.raw`(?:\d{1,9}|(?<=[ \t])(?:[a-z]{1,2}|[ivxl]{3,6}))`;
// A list item: "•" (its space may have been deleted), "-", "*", or "1." / "1)" / "a." / "ii.", then a space.
const LIST_ITEM = new RegExp(String.raw`^([ \t]*)(?:•[ \t]?|[-*][ \t]|(${ORDINAL})([.)])[ \t])`);
// A marker whose space was deleted, with nothing after it.
const BARE_ITEM = new RegExp(String.raw`^([ \t]*)(?:•|${ORDINAL}[.)])$`);
const EMPTY_ITEM = new RegExp(String.raw`^[ \t]*(?:•[ \t]*|(?:[-*]|${ORDINAL}[.)])[ \t]+|[ \t]+${ORDINAL}[.)])$`);
const NUMBERED_ITEM = new RegExp(String.raw`^([ \t]*)(${ORDINAL})([.)])(?=[ \t]|$)`);
const BULLET_ITEM = /^([ \t]*)(?:•|[-*][ \t])/;

// As in Word and Teams, nested numbered lists count 1, 2, 3, then a, b, c, then i, ii, iii, then start over.
export type OrdinalStyle = 'decimal' | 'alpha' | 'roman';
const ORDINAL_STYLES: OrdinalStyle[] = ['decimal', 'alpha', 'roman'];
const ROMAN: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

/** The marker style of a numbered list inside `depth` numbered lists. */
export function ordinalStyle(depth: number): OrdinalStyle {
  return ORDINAL_STYLES[depth % ORDINAL_STYLES.length];
}

/** `n` as a list marker in `style`: 3 is "3", "c" or "iii". */
export function formatOrdinal(n: number, style: OrdinalStyle): string {
  if (style === 'decimal' || n < 1) return String(n);
  if (style === 'roman') {
    let text = '';
    for (const [value, numeral] of ROMAN) while (n >= value) { text += numeral; n -= value; }
    return text;
  }
  let text = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) text = String.fromCharCode(97 + ((n - 1) % 26)) + text;
  return text;
}

/** The number a marker stands for; a marker that could be a letter or a roman numeral ("i") is read in `style`. */
export function parseOrdinal(marker: string, style: OrdinalStyle): number {
  if (/^\d+$/.test(marker)) return Number(marker);
  const alpha = [...marker].reduce((n, char) => n * 26 + char.charCodeAt(0) - 96, 0);
  let roman = 0;
  for (let rest = marker; rest;) {
    const match = ROMAN.find(([, numeral]) => rest.startsWith(numeral));
    if (!match) { roman = 0; break; }
    roman += match[0];
    rest = rest.slice(match[1].length);
  }
  const isRoman = roman > 0 && formatOrdinal(roman, 'roman') === marker;
  if (style === 'alpha') return alpha;
  if (style === 'roman') return isRoman ? roman : alpha;
  return isRoman && marker.length > 1 ? roman : alpha;
}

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
  return new RegExp(String.raw`^[ \t]*(?:•|[-*]|${ORDINAL}[.)])[ \t]?`).exec(line)![0].length;
}

/** The number of numbered lists that `levels` (the open list levels, by indent) put an item at `lead` inside. */
function numberedDepth(levels: Map<number, { delimiter: string | null }>, lead: number) {
  let depth = 0;
  for (const [level, state] of levels) if (level < lead && state.delimiter !== null) depth++;
  return depth;
}

function leadOf(line: string) {
  return /^[ \t]*/.exec(line)![0].length;
}

const numberedListMemo = new WeakMap<string[], Map<number, boolean>>();

/** True if the item on `row` is nested in a numbered item: only there is a letter or roman numeral a list marker. */
function inNumberedList(lines: string[], row: number): boolean {
  let memo = numberedListMemo.get(lines);
  if (!memo) numberedListMemo.set(lines, memo = new Map());
  const known = memo.get(row);
  if (known !== undefined) return known;
  let result = false;
  let lead = leadOf(lines[row]);
  for (let above = row - 1; above >= 0 && lines[above].trim() && lead > 0; above--) {
    const aboveLead = leadOf(lines[above]);
    // From a line at the same indent the search goes on exactly as it does for that line, so reuse its answer.
    const same = aboveLead === lead ? memo.get(above) : undefined;
    if (same !== undefined) { result = same; break; }
    if (aboveLead >= lead) continue;
    const numbered = NUMBERED_ITEM.exec(lines[above]);
    if (numbered) { result = /^\d/.test(numbered[2]) || inNumberedList(lines, above); break; }
    if (!BULLET_ITEM.test(lines[above])) break; // text: the list ended above it
    lead = aboveLead;
  }
  memo.set(row, result);
  return result;
}

/** True if `line` (on `row`) starts with a letter or roman numeral marker that is only text there. */
function isTextLetter(lines: string[], row: number) {
  const numbered = NUMBERED_ITEM.exec(lines[row]);
  return !!numbered && !/^\d/.test(numbered[2]) && !inNumberedList(lines, row);
}

/**
 * Keeps numbered items in order: in the paragraph around the caret (lines between blank lines), each numbered
 * item that follows another at the same indent gets the next number. A line that is not indented under an
 * item ends that item's list. A nested numbered list counts with letters, and one inside that with roman
 * numerals. When a marker gets longer or shorter, the lines under its item move with it.
 * Returns null if nothing changes.
 */
export function renumberLists(value: string, caret: number): { value: string; caret: number } | null {
  if (!/[\da-z][.)]/.test(value)) return null;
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
    let numbered = NUMBERED_ITEM.exec(line);
    // A letter outside any numbered list is text ("    a. note"), not an item.
    if (numbered && !/^\d/.test(numbered[2]) && numberedDepth(levels, lead) === 0) numbered = null;
    const item = numbered ?? BULLET_ITEM.exec(line);
    for (const [level, state] of levels) if (item ? level > lead : state.content > lead) levels.delete(level);

    let next = line;
    let column = i === row ? caretColumn : 0;
    if (item) {
      const content = contentColumn(line);
      if (!numbered) levels.set(lead, { delimiter: null, number: 0, content });
      else {
        const [, , marker, delimiter] = numbered;
        const style = ordinalStyle(numberedDepth(levels, lead));
        const previous = levels.get(lead);
        const number = previous && previous.delimiter === delimiter ? previous.number + 1 : parseOrdinal(marker, style);
        levels.set(lead, { delimiter, number, content });
        const text = formatOrdinal(number, style);
        if (text !== marker && !(style === 'decimal' && Number(marker) === number)) {
          next = line.slice(0, lead) + text + line.slice(lead + marker.length);
          const to = lead + marker.length;
          if (column >= to) column += text.length - marker.length;
          else if (column > lead) column = lead + text.length;
          if (text.length !== marker.length) shifts.push({ content, delta: text.length - marker.length });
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

/**
 * The indent and marker ("    1. ") of the first least-indented list item, or "" if there is no list.
 * A textarea can only give every wrapped line the same indent, so wrapped lines line up with this item's text.
 */
export function listHangingPrefix(value: string): string {
  if (!/(?:^|\n)[ \t]*(?:•|[-*][ \t]|[a-z\d]{1,9}[.)][ \t])/.test(value)) return '';
  const lines = value.split('\n');
  const code = codeLines(lines);
  let prefix = '';
  let lead = Infinity;
  lines.forEach((line, row) => {
    if (code[row] || !isListLine(line) || leadOf(line) >= lead || isTextLetter(lines, row)) return;
    lead = leadOf(line);
    prefix = line.slice(0, contentColumn(line));
  });
  return prefix;
}

/**
 * Width of a list prefix as the browser lays it out: a tab moves to the next tab stop,
 * or the one after it when the next stop is less than half a space away.
 */
export function listPrefixWidth(prefix: string, measure: (text: string) => number, tabWidth: number): number {
  const space = measure(' ');
  let x = 0;
  prefix.split('\t').forEach((segment, index) => {
    if (index > 0 && tabWidth > 0) {
      let next = (Math.floor(x / tabWidth) + 1) * tabWidth;
      if (next - x < space / 2) next += tabWidth;
      x = next;
    }
    if (segment) x += measure(segment);
  });
  return x;
}

/** Wrapped lines keep at least this share of the textarea, however deeply the list is indented. */
const MAX_HANGING_INDENT_SHARE = 0.4;

const hangingIndents = new WeakMap<HTMLTextAreaElement, { prefix: string; font: string; room: number; indent: string }>();
let measureContext: CanvasRenderingContext2D | null = null;
let textareaEachLine: boolean | undefined;

/**
 * Whether textareas honour `text-indent: each-line`. Chromium ignores it in a textarea (not in a div),
 * so a hanging indent there also pushes every line typed after Enter to the right.
 */
function textareaHonoursEachLine(): boolean {
  if (textareaEachLine !== undefined) return textareaEachLine;
  const probe = document.createElement('textarea');
  probe.value = 'a\nb';
  Object.assign(probe.style, {
    position: 'absolute', left: '-9999px', top: '0', visibility: 'hidden', width: '40px', height: '40px',
    padding: '0', border: '0', whiteSpace: 'pre', overflow: 'hidden', font: '10px monospace', textIndent: '100px hanging each-line',
  });
  document.body.append(probe);
  // The second line starts after Enter; it is only pushed out past 100px when each-line is ignored.
  textareaEachLine = probe.scrollWidth < 100;
  probe.remove();
  return textareaEachLine;
}

/** Indents the wrapped lines of the composer so a long list item's text stays to the right of its marker. */
export function applyListHangingIndent(el: HTMLTextAreaElement) {
  // Without each-line, a hanging indent is only right while there is a single line: it moves every line but the first.
  const prefix = !el.value.includes('\n') || textareaHonoursEachLine() ? listHangingPrefix(el.value) : '';
  const cached = hangingIndents.get(el);
  if (!prefix) {
    if (cached?.indent) el.style.textIndent = '';
    hangingIndents.set(el, { prefix, font: '', room: 0, indent: '' });
    return;
  }
  const style = getComputedStyle(el);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const room = el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  if (cached && cached.prefix === prefix && cached.font === font && cached.room === room) return;
  measureContext ??= document.createElement('canvas').getContext('2d');
  if (!measureContext) return;
  const context = measureContext;
  context.font = font;
  const measure = (text: string) => context.measureText(text).width;
  const tabSize = style.tabSize.endsWith('px') ? parseFloat(style.tabSize) : measure(' ') * (Number(style.tabSize) || 8);
  let width = listPrefixWidth(prefix, measure, tabSize);
  if (room > 0) width = Math.min(width, room * MAX_HANGING_INDENT_SHARE);
  const indent = `${Math.round(width * 100) / 100}px hanging each-line`;
  if (el.style.textIndent !== indent) el.style.textIndent = indent;
  hangingIndents.set(el, { prefix, font, room, indent });
}

/** Enter on a list line: the edit that starts the next item or ends the list, or null for a normal Enter. */
export function listEnter(value: string, selStart: number, selEnd: number): ComposerEdit | null {
  if (value.slice(selStart, selEnd).includes('\n')) return null;
  const start = lineStartAt(value, selStart);
  const end = lineEndAt(value, selEnd);
  const line = value.slice(start, end);
  if (inCodeBlock(value, selStart)) return null;
  if (/^[ \t]+[a-z]/.test(line) && isTextLetter(value.split('\n'), value.slice(0, start).split('\n').length - 1)) return null;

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
  // A letter or roman numeral is copied; renumbering then gives the new item its place in the list.
  const next = number ? `${/^\d/.test(number) ? Number(number) + 1 : number}${delimiter}` : prefix.trimStart()[0];
  const text = `\n${indent}${next} `;
  return withRenumbering(value, { start: from, end: to, text, caret: from + text.length });
}

/**
 * Tab (or Shift+Tab with `outdent`) on list items: nests each selected item under the item above it at the same
 * level, or moves it out to its parent's level. A moved numbered item starts its level's list unless it continues one.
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
  const carried = new Set<number>(); // lines already moved with an item above them
  for (let row = firstRow; row <= lastRow; row++) {
    const line = lines[row];
    if (carried.has(row) || code[row] || !isItem(line)) continue;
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
    // Renumbering then gives the item its place, and the marker style, of its new level.
    const moved = (' '.repeat(target) + line.slice(lead)).replace(/^( *)(?:\d{1,9}|[a-z]{1,6})(?=[.)])/, '$11');
    lines[row] = moved;
    // The item's nested items and continuation lines move with it, keeping their place under its text.
    const oldContent = contentColumn(line);
    const shift = contentColumn(moved) - oldContent;
    for (let below = row + 1; below < lines.length; below++) {
      if (!lines[below].trim()) {
        const nextText = lines.slice(below + 1).find((text) => text.trim());
        if (nextText === undefined || leadOf(nextText) < oldContent) break;
        continue;
      }
      const belowLead = leadOf(lines[below]);
      if (belowLead < oldContent) break;
      lines[below] = shift >= 0 ? ' '.repeat(shift) + lines[below] : lines[below].slice(Math.min(-shift, belowLead));
      // A nested list changes level too, so it starts that level's count (1, a or i) again.
      if (NUMBERED_ITEM.test(lines[below])) lines[below] = lines[below].replace(/^( *)(?:\d{1,9}|[a-z]{1,6})(?=[.)])/, '$11');
      carried.add(below);
    }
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
 * the composer adds is removed, and nested "a." and "ii." items get their numbers back. An unfinished last item (the "• " or "2. " that Enter leaves behind) is dropped.
 * Call it before trimming, while the space after the marker is still there.
 */
export function toMarkdownLists(text: string): string {
  const lines = text.split('\n');
  const code = codeLines(lines);
  const unfinished = (row: number) => EMPTY_ITEM.test(lines[row]) && !isTextLetter(lines, row);
  while (lines.length > 0 && !code[lines.length - 1] && (!lines[lines.length - 1].trim() || unfinished(lines.length - 1))) lines.pop();
  // The indent is removed only from a list whose first item has the composer's indent, and by the same amount
  // from every line of that list (nested items, continuation lines and code blocks), so nesting is kept.
  // A list starts again (and is checked for the indent again) at an item that is not indented under the list's
  // first item, or at an item with exactly the composer's indent after a blank line in a list typed without it.
  let inList = false;
  let strip = 0;
  let top = 0;
  let afterBlank = false;
  // The items this line may be nested in, to tell which lists count with letters.
  const parents: { lead: number; numbered: boolean }[] = [];
  // Items whose marker got wider or narrower ("j." is sent as "10."): the lines under them move by `delta`.
  const shifts: { content: number; delta: number }[] = [];
  return lines.map((line, index) => {
    const item = !code[index] && isListLine(line) && !isTextLetter(lines, index);
    const lead = /^[ \t]*/.exec(line)![0].length;
    const original = line;
    if (line.trim()) while (shifts.length && shifts[shifts.length - 1].content > lead) shifts.pop();
    const delta = line.trim() ? shifts.reduce((sum, shift) => sum + shift.delta, 0) : 0;
    if (item) {
      while (parents.length && parents[parents.length - 1].lead >= lead) parents.pop();
      const depth = parents.filter((parent) => parent.numbered).length;
      const numbered = NUMBERED_ITEM.exec(line);
      const counted = !!numbered && (/^\d/.test(numbered[2]) || depth > 0);
      if (numbered && counted && !/^\d/.test(numbered[2])) {
        const number = String(parseOrdinal(numbered[2], ordinalStyle(depth)));
        line = line.slice(0, lead) + number + line.slice(lead + numbered[2].length);
        if (number.length !== numbered[2].length) shifts.push({ content: contentColumn(original), delta: number.length - numbered[2].length });
      }
      parents.push({ lead, numbered: counted });
    }
    if (delta > 0) line = ' '.repeat(delta) + line;
    else if (delta < 0) line = line.slice(Math.min(-delta, lead));
    if (item && (!inList || lead < top || (afterBlank && !strip && lead === COMPOSER_LIST_INDENT.length))) {
      strip = line.startsWith(COMPOSER_LIST_INDENT) ? COMPOSER_LIST_INDENT.length : 0;
      top = contentColumn(line);
    }
    // A blank line keeps an item open: an indented line after it is still part of the item.
    if (item) inList = true;
    else if (line.trim() && lead === 0) { inList = false; parents.length = 0; }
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