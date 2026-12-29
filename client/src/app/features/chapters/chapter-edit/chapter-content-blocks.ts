/** Utilities for treating a chapter's HTML content as a flat list of visual
 *  paragraphs ("blocks"), regardless of how the markup is actually nested.
 *
 *  Real chapter content is often pasted-in HTML: bare top-level text nodes,
 *  wrapper <div>s holding dozens of paragraph <div>s, inline runs of
 *  <span>/text separated by <div><br></div> spacers, etc. The move-text
 *  dialog uses parseContentBlocks() to list paragraphs, and the chapter
 *  editor uses insertHtmlAtAnchor() with the block's node-path anchor so both
 *  sides agree on positions no matter the nesting. */

import { proseText } from '@app/shared/commented-text-dom';

export interface BlockAnchor {
  /** childNode-index path from the content root to the block's first node. */
  startPath: number[];
  /** childNode-index path to the block's last node (differs from startPath
   *  when the block is a run of inline nodes rather than one element). */
  endPath: number[];
}

export interface ContentBlock {
  anchor: BlockAnchor;
  /** Normalized plain text of the block (non-empty). */
  text: string;
}

const BLOCK_TAGS = new Set(['P', 'DIV', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE']);
const BLOCK_SELECTOR = 'p, div, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, pre';

/** Flattens the content's visual paragraphs. A block element that contains
 *  other block elements is treated as a wrapper and descended into;
 *  consecutive inline/text siblings are grouped into a single block.
 *  Commented-out text is left out, along with paragraphs that are nothing else,
 *  unless `includeCommented` is set. */
export function parseContentBlocks(content: string, options: { includeCommented?: boolean } = {}): ContentBlock[] {
  const container = document.createElement('div');
  container.innerHTML = content;
  return collectContentBlocks(container, options);
}

/** Same as parseContentBlocks, for an already-parsed root such as a live
 *  editor element, so anchors resolve against that exact DOM. */
export function collectContentBlocks(root: Node, options: { includeCommented?: boolean } = {}): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  collectBlocks(root, [], blocks, options.includeCommented ? node => node.textContent ?? '' : proseText);
  return blocks.filter(b => b.text.length > 0);
}

/** A Range covering the anchored block within root, or null if it no longer resolves. */
export function blockRange(root: Node, anchor: BlockAnchor): Range | null {
  const start = resolvePath(root, anchor.startPath);
  const end = resolvePath(root, anchor.endPath);
  if (!start || !end) return null;
  const range = (root.ownerDocument ?? document).createRange();
  range.setStartBefore(start);
  range.setEndAfter(end);
  return range;
}

function collectBlocks(parent: Node, path: number[], out: ContentBlock[], textOf: (node: Node) => string): void {
  const nodes = Array.from(parent.childNodes);
  let runStart = -1;
  let runText = '';
  const flushRun = (endIndex: number): void => {
    if (runStart < 0) return;
    out.push({
      anchor: { startPath: [...path, runStart], endPath: [...path, endIndex] },
      text: normalizeText(runText),
    });
    runStart = -1;
    runText = '';
  };

  nodes.forEach((node, i) => {
    const isBlockEl = node.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((node as Element).tagName);
    if (!isBlockEl) {
      if (runStart < 0) runStart = i;
      runText += textOf(node);
      return;
    }
    flushRun(i - 1);
    const el = node as Element;
    if (el.querySelector(BLOCK_SELECTOR)) {
      collectBlocks(el, [...path, i], out, textOf);
    } else {
      out.push({
        anchor: { startPath: [...path, i], endPath: [...path, i] },
        text: normalizeText(textOf(el)),
      });
    }
  });
  flushRun(nodes.length - 1);
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Inserts html into content before/after the anchored block. A null anchor
 *  (or one that no longer resolves) appends at the end of the content. */
export function insertHtmlAtAnchor(
  content: string,
  html: string,
  anchor: BlockAnchor | null,
  position: 'before' | 'after',
): string {
  const container = document.createElement('div');
  container.innerHTML = content;
  const frag = document.createRange().createContextualFragment(html);
  const target = anchor
    ? resolvePath(container, position === 'before' ? anchor.startPath : anchor.endPath)
    : null;
  if (!target?.parentNode) {
    container.appendChild(frag);
  } else if (position === 'before') {
    target.parentNode.insertBefore(frag, target);
  } else {
    target.parentNode.insertBefore(frag, target.nextSibling);
  }
  return container.innerHTML;
}

function resolvePath(root: Node, path: number[]): Node | null {
  if (path.length === 0) return null;
  let node: Node | null = root;
  for (const index of path) {
    node = node?.childNodes[index] ?? null;
    if (!node) return null;
  }
  return node;
}
