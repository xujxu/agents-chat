// Pasting a copied list keeps it a list. Browsers copy a rendered <ul>/<ol> as plain lines without bullets or
// numbers, so a paste whose HTML has list items is rebuilt from the HTML in the composer's list format.

import { applyComposerEdit, COMPOSER_BULLET, COMPOSER_LIST_INDENT, formatOrdinal, inCodeBlock, ordinalStyle, withRenumbering } from './composerListHelpers.ts';

/** The parts of a DOM node the conversion reads, so that it can run without a browser. */
export type PastedNode = {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<PastedNode>;
  getAttribute?(name: string): string | null;
};

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const SKIPPED = new Set(['SCRIPT', 'STYLE', 'HEAD', 'TITLE', 'META', 'LINK', 'TEMPLATE', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SVG', 'IMG']);
// Blocks that stand apart from the text around them, with a blank line before and after.
const PARAGRAPHS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TABLE', 'HR', 'DL', 'FIGURE']);
// Blocks that only start a new line.
const LINES = new Set(['DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'NAV', 'ASIDE', 'TR', 'DT', 'DD', 'FIGCAPTION', 'DETAILS', 'SUMMARY']);

/** Converts pasted HTML (the clipboard's body) to composer text, keeping lists as "•" and numbered items ("1.", then "a." and "i." when nested). */
export function htmlToComposerText(root: PastedNode): string {
  const out: string[] = [];
  let text = '';
  let marker: string | null = null; // the list marker the next line starts with
  let indent = ''; // continuation indent inside the current list item
  let depth = 0;
  let numberedDepth = 0; // the numbered lists the current one is inside
  let blankBefore = false;

  const push = (line: string) => {
    if (marker !== null) { line = marker + line; marker = null; }
    else if (line) line = indent + line;
    if (blankBefore && out.length && out[out.length - 1] !== '') out.push('');
    blankBefore = false;
    out.push(line);
  };
  const endLine = () => {
    const line = text.replace(/[\s\u00a0]+/g, ' ').trim();
    text = '';
    if (line) push(line);
  };
  const paragraphBreak = () => { endLine(); if (out.length && marker === null) blankBefore = true; };

  const walk = (node: PastedNode) => {
    if (node.nodeType === TEXT_NODE) { text += node.textContent ?? ''; return; }
    if (node.nodeType !== ELEMENT_NODE) return;
    const name = node.nodeName.toUpperCase();
    if (SKIPPED.has(name)) return;
    const children = () => { for (const child of Array.from(node.childNodes)) walk(child); };

    if (name === 'BR') { endLine(); return; }
    if (name === 'UL' || name === 'OL') {
      endLine();
      const savedIndent = indent;
      const itemIndent = depth === 0 ? COMPOSER_LIST_INDENT : indent;
      let number = Number.parseInt(node.getAttribute?.('start') ?? '', 10);
      let firstItem = true;
      if (!Number.isFinite(number)) number = 1;
      depth++;
      const style = ordinalStyle(numberedDepth);
      if (name === 'OL') numberedDepth++;
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType !== ELEMENT_NODE || child.nodeName.toUpperCase() !== 'LI') { walk(child); continue; }
        endLine();
        const label = name === 'OL' ? `${formatOrdinal(number++, style)}.` : COMPOSER_BULLET;
        marker = `${itemIndent}${label} `;
        // Lines inside the item line up with its text; a "•" is sent as "- ", two characters wide.
        indent = itemIndent + ' '.repeat((name === 'OL' ? label.length : 1) + 1);
        // Items are not separated by blank lines, even when each item is a paragraph.
        if (!firstItem) blankBefore = false;
        firstItem = false;
        walk(child);
        endLine();
        marker = null;
      }
      depth--;
      if (name === 'OL') numberedDepth--;
      indent = savedIndent;
      if (depth === 0) paragraphBreak();
      return;
    }
    if (name === 'LI') { endLine(); children(); endLine(); return; }
    if (name === 'PRE') {
      paragraphBreak();
      const code = (node.textContent ?? '').replace(/\n$/, '').split('\n');
      // A fenced block inside a list item would need exact indentation; there the lines are kept as text.
      const fenced = depth === 0;
      if (fenced) push('```');
      for (const line of code) push(line);
      if (fenced) push('```');
      paragraphBreak();
      return;
    }
    if (name === 'CODE') { text += `\`${node.textContent ?? ''}\``; return; }
    if (name === 'TD' || name === 'TH') { text += ' '; children(); text += ' '; return; }
    if (PARAGRAPHS.has(name)) { paragraphBreak(); children(); paragraphBreak(); return; }
    if (LINES.has(name)) { endLine(); children(); endLine(); return; }
    children();
  };

  walk(root);
  endLine();
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n');
}

/** True if the HTML has a list item, the only case where the paste is rebuilt from the HTML. */
export function htmlHasList(html: string) {
  return /<li[\s>]/i.test(html);
}

/** Composer paste: inserts a copied list in the composer's list format. Leaves other pastes to the browser. */
export function handleComposerListPaste(event: { clipboardData: DataTransfer; defaultPrevented: boolean; currentTarget: HTMLTextAreaElement; preventDefault(): void }) {
  if (event.defaultPrevented) return;
  const html = event.clipboardData.getData('text/html');
  if (!html || !htmlHasList(html)) return;
  const el = event.currentTarget;
  const start = el.selectionStart ?? 0;
  const end = el.selectionEnd ?? start;
  if (inCodeBlock(el.value, start)) return;
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  let text = htmlToComposerText(body as unknown as PastedNode);
  if (!text.trim()) return;
  event.preventDefault();
  // A list starts on its own line, and the text after the caret moves below it.
  const lineStart = el.value.lastIndexOf('\n', start - 1) + 1;
  if (el.value.slice(lineStart, start).trim()) text = `\n${text}`;
  const caret = start + text.length;
  const lineEnd = el.value.indexOf('\n', end);
  if (el.value.slice(end, lineEnd === -1 ? el.value.length : lineEnd).trim()) text = `${text}\n`;
  applyComposerEdit(el, withRenumbering(el.value, { start, end, text, caret }));
}
