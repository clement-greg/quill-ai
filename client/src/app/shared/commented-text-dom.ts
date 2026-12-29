import {
  COMMENTED_OUT_CLASS, COMMENTED_OUT_SELECTOR, COMMENTED_OUT_TAG, labelCommentSentinels, commentsToSentinels,
} from '@shared/models/commented-text';

/** DOM side of commented-out text (see @shared/models/commented-text). */

const BLOCK_SELECTOR = 'p, div, li, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, pre, table, tbody, tr, td, th';
const SPACER_SELECTOR = '[data-page-spacer]';

/** A piece of content that can be commented out: a text node or an image. */
type Leaf = Text | HTMLImageElement;

const elementOf = (node: Node): Element | null => (node instanceof Element ? node : node.parentElement);

/** The commented-out element holding `node`, if any. */
export function commentAround(node: Node): HTMLElement | null {
  return elementOf(node)?.closest<HTMLElement>(COMMENTED_OUT_SELECTOR) ?? null;
}

/** textContent without commented-out text. */
export function proseText(root: Node): string {
  if (root instanceof Element && root.matches(COMMENTED_OUT_SELECTOR)) return '';
  if (!(root as ParentNode).querySelector?.(COMMENTED_OUT_SELECTOR)) return root.textContent ?? '';
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!commentAround(n)) text += (n as Text).data;
  return text;
}

const isBlock = (node: Node | null): boolean =>
  node instanceof Element && node.matches(BLOCK_SELECTOR) && !node.matches(SPACER_SELECTOR);

/** Line breaks between paragraphs in the HTML source, not something the author wrote. */
const isLayoutSpace = (text: Text): boolean =>
  !text.data.trim() && (isBlock(text.previousSibling) || isBlock(text.nextSibling));

function leavesOf(root: Node): Leaf[] {
  const leaves: Leaf[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n: Node | null = walker.currentNode; n; n = walker.nextNode()) {
    if (n instanceof HTMLImageElement) leaves.push(n);
    else if (n instanceof Text && n.length && !isLayoutSpace(n)) leaves.push(n);
  }
  return leaves;
}

/** The parts of text nodes inside a range, with something other than spaces in them. */
function selectedWords(range: Range): Text[] {
  const root = range.commonAncestorContainer;
  return leavesOf(root).filter((leaf): leaf is Text => {
    if (!(leaf instanceof Text) || !range.intersectsNode(leaf)) return false;
    const start = leaf === range.startContainer ? range.startOffset : 0;
    const end = leaf === range.endContainer ? range.endOffset : leaf.length;
    return !!leaf.data.slice(start, end).trim();
  });
}

/** Whether every word in the range is already commented out. */
export function isRangeCommented(range: Range): boolean {
  const words = selectedWords(range);
  return words.length > 0 && words.every(w => !!commentAround(w));
}

/** Entity links are commented out whole: markup inside one would break it. */
function widenToWholeReferences(range: Range): void {
  const linkAt = (node: Node) => elementOf(node)?.closest('.entity-reference, .photo-ref-icon') ?? null;
  const startLink = linkAt(range.startContainer);
  const endLink = linkAt(range.endContainer);
  const textBetween = (from: [Node, number], to: [Node, number]): string => {
    const r = document.createRange();
    r.setStart(...from);
    r.setEnd(...to);
    return r.toString();
  };
  // An end resting on a link's edge without covering any of it leaves it out.
  const skipsStart = startLink && startLink !== endLink
    && !textBetween([range.startContainer, range.startOffset], [startLink, startLink.childNodes.length]);
  const skipsEnd = endLink && startLink !== endLink
    && !textBetween([endLink, 0], [range.endContainer, range.endOffset]);
  if (startLink) { if (skipsStart) range.setStartAfter(startLink); else range.setStartBefore(startLink); }
  if (endLink) { if (skipsEnd) range.setEndBefore(endLink); else range.setEndAfter(endLink); }
}

/** Splits the text at the range's ends and returns everything between them. */
function isolateLeaves(range: Range): Leaf[] {
  let { startContainer, startOffset, endContainer, endOffset } = range;
  const root = range.commonAncestorContainer;
  const whole = leavesOf(root).filter(leaf => {
    if (leaf instanceof Text) return range.intersectsNode(leaf);
    const index = Array.prototype.indexOf.call(leaf.parentNode!.childNodes, leaf);
    return range.comparePoint(leaf.parentNode!, index) === 0 && range.comparePoint(leaf.parentNode!, index + 1) === 0;
  });
  const leaves: Leaf[] = [];
  for (let leaf of whole) {
    if (leaf instanceof Text) {
      if (leaf === endContainer) {
        if (endOffset === 0) continue;
        if (endOffset < leaf.length) leaf.splitText(endOffset);
      }
      if (leaf === startContainer) {
        if (startOffset >= leaf.length) continue;
        if (startOffset > 0) leaf = leaf.splitText(startOffset);
      }
    }
    leaves.push(leaf);
  }
  return leaves;
}

/** Nodes that can sit between two commented-out pieces without separating them. */
const isFiller = (node: Node): boolean =>
  (node instanceof Text && !node.length)
  || (node instanceof Element && (node.tagName === 'BR' || node.matches(SPACER_SELECTOR)));

function nextContent(node: Node): Node | null {
  let next = node.nextSibling;
  while (next && isFiller(next)) next = next.nextSibling;
  return next;
}

function unwrap(el: Element): void {
  while (el.firstChild) el.parentNode!.insertBefore(el.firstChild, el);
  el.remove();
}

/** Comments out the leaves, wrapping as few elements as possible and never a paragraph. */
function wrapLeaves(editor: HTMLElement, leaves: Leaf[]): void {
  const chosen = new Set<Leaf>(leaves);
  const tops: Node[] = [];
  const covered = new Set<Node>();
  for (const leaf of leaves) {
    let top: Node = leaf;
    for (let up = top.parentElement; up && up !== editor && !isBlock(up); up = up.parentElement) {
      if (!leavesOf(up).every(l => chosen.has(l))) break;
      top = up;
    }
    if (!covered.has(top)) { covered.add(top); tops.push(top); }
  }
  for (let i = 0; i < tops.length; i++) {
    const comment = document.createElement(COMMENTED_OUT_TAG);
    comment.className = COMMENTED_OUT_CLASS;
    const first = tops[i]!;
    let last = first;
    while (i + 1 < tops.length && nextContent(last) === tops[i + 1]) last = tops[++i]!;
    first.parentNode!.insertBefore(comment, first);
    for (let node: Node | null = first; node;) {
      const next: Node | null = node === last ? null : node.nextSibling;
      comment.appendChild(node);
      node = next;
    }
  }
}

/** Joins comments that touch, so text commented out in pieces is one passage. */
function mergeNeighbours(editor: HTMLElement): void {
  for (const comment of Array.from(editor.querySelectorAll<HTMLElement>(COMMENTED_OUT_SELECTOR))) {
    const prev = comment.previousSibling;
    if (!(prev instanceof HTMLElement) || !prev.matches(COMMENTED_OUT_SELECTOR)) continue;
    // Into the later one, so a run of several ends up in the last of them.
    while (prev.lastChild) comment.insertBefore(prev.lastChild, comment.firstChild);
    prev.remove();
  }
}

/** Whether `next` carries straight on from `last`, with at most the edge of a
 *  comment between them, so that a search can match across both. */
export function isSameTextRun(last: Text | null, next: Text): boolean {
  if (!last) return false;
  const isComment = (node: Node | null): boolean => node instanceof Element && node.matches(COMMENTED_OUT_SELECTOR);
  let from: Node = last;
  while (!from.nextSibling && isComment(from.parentNode)) from = from.parentNode!;
  let to: Node | null = from.nextSibling;
  while (isComment(to)) to = to!.firstChild;
  return to === next;
}

/**
 * Comments out the text in `range`, or brings it back if all of it is already
 * commented out. Works on any part of a paragraph and across paragraphs.
 * Returns the range the same text covers afterwards, or null if there was
 * nothing to toggle.
 */
export function toggleCommentedText(editor: HTMLElement, range: Range): { commented: boolean; range: Range } | null {
  const target = range.cloneRange();
  widenToWholeReferences(target);
  if (selectedWords(target).length === 0) return null;
  const commented = !isRangeCommented(target);

  const leaves = isolateLeaves(target);
  const chosen = new Set(leaves);
  const touched = [...new Set(leaves.map(commentAround).filter(c => c !== null))];
  const others = touched.flatMap(leavesOf).filter(l => !chosen.has(l));
  touched.forEach(unwrap);
  const order = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  wrapLeaves(editor, commented ? [...new Set([...leaves, ...others])].sort(order) : others);
  mergeNeighbours(editor);

  const result = document.createRange();
  const first = leaves[0]!;
  const last = leaves.at(-1)!;
  if (first instanceof Text) result.setStart(first, 0); else result.setStartBefore(first);
  if (last instanceof Text) result.setEnd(last, last.length); else result.setEndAfter(last);
  editor.normalize();
  return { commented, range: result };
}

/**
 * The commented-out element whose edge the caret is on, and which side. Browsers
 * put text typed there inside the element, where it would silently be left out
 * of the book, so the editor types it alongside instead.
 */
export function commentEdgeAtCaret(container: Node, offset: number): { comment: HTMLElement; side: 'before' | 'after' } | null {
  const comment = commentAround(container);
  if (comment) {
    const part = document.createRange();
    part.selectNodeContents(comment);
    part.setStart(container, offset);
    if (!part.toString()) return { comment, side: 'after' };
    part.selectNodeContents(comment);
    part.setEnd(container, offset);
    return part.toString() ? null : { comment, side: 'before' };
  }
  const prev = container instanceof Text
    ? (offset === 0 ? container.previousSibling : null)
    : container.childNodes[offset - 1] ?? null;
  return prev instanceof HTMLElement && prev.matches(COMMENTED_OUT_SELECTOR) ? { comment: prev, side: 'after' } : null;
}

/** Unwraps commented-out elements with nothing in them, e.g. the one the
 *  browser copies into the new paragraph when Enter is pressed at a comment's
 *  edge. Keeps the caret in its paragraph. Returns whether anything changed. */
export function removeEmptyComments(editor: HTMLElement): boolean {
  const empty = Array.from(editor.querySelectorAll<HTMLElement>(COMMENTED_OUT_SELECTOR))
    .filter(c => !c.textContent && !c.querySelector('img'));
  const sel = window.getSelection();
  for (const comment of empty) {
    const holdsCaret = !!sel?.anchorNode && comment.contains(sel.anchorNode);
    const parent = comment.parentNode!;
    const index = Array.prototype.indexOf.call(parent.childNodes, comment);
    unwrap(comment);
    if (holdsCaret) sel!.collapse(parent, index);
  }
  return empty.length > 0;
}

/**
 * The text around the start of `range` for an AI request, with commented-out
 * passages labelled: up to `radius` characters each side, cut to the
 * sentence. `[CURSOR]` marks the spot.
 */
export function labelledContext(editor: HTMLElement, range: Range, radius: number): string {
  const side = (from: 'before' | 'after'): string => {
    const part = document.createRange();
    part.selectNodeContents(editor);
    if (from === 'before') part.setEnd(range.startContainer, range.startOffset);
    else part.setStart(range.startContainer, range.startOffset);
    const box = document.createElement('div');
    box.appendChild(part.cloneContents());
    // The range may start or end inside a comment; cloning keeps its element.
    box.innerHTML = commentsToSentinels(box.innerHTML.replace(/<\/(p|div|li|h[1-6]|blockquote)>|<br\s*\/?>/gi, '\n$&'));
    return box.textContent ?? '';
  };
  const OPEN = '\uE000';
  const CLOSE = '\uE001';
  const beforeAll = side('before');
  let before = beforeAll.slice(-radius);
  const sentenceStart = before.search(/[.!?]\s+(?=[A-Z])[^]*$/);
  if (sentenceStart >= 0) before = before.slice(sentenceStart + 1);
  const cut = beforeAll.slice(0, beforeAll.length - before.length);
  if (cut.lastIndexOf(OPEN) > cut.lastIndexOf(CLOSE)) before = OPEN + before;

  let after = side('after').slice(0, radius);
  const sentenceEnd = after.search(/[.!?]\s/);
  if (sentenceEnd >= 0) after = after.slice(0, sentenceEnd + 1);
  if (after.lastIndexOf(OPEN) > after.lastIndexOf(CLOSE)) after += CLOSE;

  const parts = [labelCommentSentinels(before).trim(), labelCommentSentinels(after).trim()];
  return parts[0] || parts[1] ? `${parts[0]} [CURSOR] ${parts[1]}` : '';
}
