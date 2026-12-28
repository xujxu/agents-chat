// Teams-style lists in the plain-text composer. Typing "- " or "* " at the start of a line shows a
// "•" bullet; Enter on a list line starts the next item, and Enter on an empty item ends the list.
// The text stays Markdown: toMarkdownLists turns the bullets back into "- " when the message is sent.

export type ComposerEdit = { start: number; end: number; text: string; caret: number };

export const COMPOSER_BULLET = '•';

const LIST_ITEM = /^([ \t]*)(•|[-*]|(\d{1,9})([.)]))[ \t]/;
const EMPTY_ITEM = /^[ \t]*(?:•[ \t]*|(?:[-*]|\d{1,9}[.)])[ \t]+)$/;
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
function inCodeBlock(value: string, index: number) {
  let open: Fence = null;
  for (const line of value.slice(0, lineStartAt(value, index)).split('\n')) open = nextFence(open, line);
  return open !== null;
}

/** After a typed space: turns a "- " or "* " at the start of the caret's line into a bullet. */
export function bulletAutoFormat(value: string, caret: number): ComposerEdit | null {
  const start = lineStartAt(value, caret);
  const match = /^([ \t]*)[-*] $/.exec(value.slice(start, caret));
  if (!match || inCodeBlock(value, caret)) return null;
  const at = start + match[1].length;
  return { start: at, end: at + 1, text: COMPOSER_BULLET, caret };
}

/** Enter on a list line: the edit that starts the next item or ends the list, or null for a normal Enter. */
export function listEnter(value: string, selStart: number, selEnd: number): ComposerEdit | null {
  if (value.slice(selStart, selEnd).includes('\n')) return null;
  const start = lineStartAt(value, selStart);
  const end = lineEndAt(value, selEnd);
  const match = LIST_ITEM.exec(value.slice(start, end));
  if (!match || inCodeBlock(value, selStart)) return null;
  const [prefix, indent, marker, number, delimiter] = match;
  const contentStart = start + prefix.length;
  if (selStart === start && selEnd === start) return { start, end: start, text: '\n', caret: start + 1 };
  const from = Math.max(selStart, contentStart);
  const to = Math.max(selEnd, from);
  const content = value.slice(contentStart, from) + value.slice(to, end);
  if (!content.trim()) {
    // Leave a blank line after the list so the next paragraph isn't joined to the last item.
    const previousLine = start > 0 ? value.slice(lineStartAt(value, start - 1), start - 1) : '';
    const text = previousLine.trim() ? '\n' : '';
    return { start, end, text, caret: start + text.length };
  }
  const next = number ? `${Number(number) + 1}${delimiter}` : marker;
  const text = `\n${indent}${next} `;
  return { start: from, end: to, text, caret: from + text.length };
}

/**
 * Turns composer bullets back into Markdown list items, outside code blocks. An unfinished last item
 * (the "• " or "2. " that Enter leaves behind) is dropped. Call it before trimming, while the space after the marker is still there.
 */
export function toMarkdownLists(text: string): string {
  const lines = text.split('\n');
  const code = codeLines(lines);
  while (lines.length > 0 && !code[lines.length - 1] && (!lines[lines.length - 1].trim() || EMPTY_ITEM.test(lines[lines.length - 1]))) lines.pop();
  return lines.map((line, index) => (code[index] ? line : line.replace(/^([ \t]*)•[ \t]/, '$1- '))).join('\n');
}

/** Applies an edit so that it can be undone with Ctrl+Z and reaches the composer's input handler. */
export function applyComposerEdit(el: HTMLTextAreaElement, edit: ComposerEdit) {
  if (edit.start !== edit.end || edit.text) {
    el.setSelectionRange(edit.start, edit.end);
    const done = edit.text ? document.execCommand('insertText', false, edit.text) : document.execCommand('delete');
    if (!done) {
      el.setRangeText(edit.text, edit.start, edit.end, 'end');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  el.setSelectionRange(edit.caret, edit.caret);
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

/** Composer input: shows a bullet after "- " or "* " is typed at the start of a line. */
export function handleComposerBulletInput(el: HTMLTextAreaElement, inputEvent: { inputType?: string; data?: string | null }) {
  if (inputEvent.inputType !== 'insertText' || inputEvent.data !== ' ' || el.selectionStart !== el.selectionEnd) return;
  const edit = bulletAutoFormat(el.value, el.selectionStart ?? 0);
  if (edit) applyComposerEdit(el, edit);
}
