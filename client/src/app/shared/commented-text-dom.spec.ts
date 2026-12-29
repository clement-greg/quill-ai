import { afterEach, describe, expect, it } from 'vitest';
import { FindHighlights } from './rich-text-editor/find-highlights';
import { parseContentBlocks } from '@app/features/chapters/chapter-edit/chapter-content-blocks';
import { countMatches, textRunsOf } from '@app/features/chapters/book-editor/book-search';
import { buildSegments } from '@app/core/read-aloud/read-aloud-segments';
import { dialogueBlocks } from '@app/core/read-aloud/dialogue-paragraphs';
import {
  commentEdgeAtCaret, isRangeCommented, labelledContext, proseText, removeEmptyComments, toggleCommentedText,
} from './commented-text-dom';

const c = (text: string) => `<del class="commented-out">${text}</del>`;

afterEach(() => { document.body.innerHTML = ''; });

function editor(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

/** A range over the first occurrence of `text`, by characters across text nodes. */
function select(root: HTMLElement, text: string): Range {
  const at = root.textContent!.indexOf(text);
  expect(at).toBeGreaterThanOrEqual(0);
  const range = document.createRange();
  let pos = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let started = false;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (!started && at < pos + n.length) { range.setStart(n, at - pos); started = true; }
    if (started && at + text.length <= pos + n.length) { range.setEnd(n, at + text.length - pos); break; }
    pos += n.length;
  }
  return range;
}

function toggle(root: HTMLElement, text: string) {
  return toggleCommentedText(root, select(root, text));
}

describe('toggleCommentedText', () => {
  it('comments out part of a paragraph and back again', () => {
    const el = editor('<p>one two three</p>');
    const result = toggle(el, 'two')!;
    expect(result.commented).toBe(true);
    expect(el.innerHTML).toBe(`<p>one ${c('two')} three</p>`);
    expect(result.range.toString()).toBe('two');
    expect(toggleCommentedText(el, result.range)!.commented).toBe(false);
    expect(el.innerHTML).toBe('<p>one two three</p>');
  });

  it('brings back only the selected part of a comment', () => {
    const el = editor(`<p>${c('one two three')}</p>`);
    toggle(el, 'two');
    expect(el.innerHTML).toBe(`<p>${c('one ')}two${c(' three')}</p>`);
  });

  it('extends a comment when the selection is only partly commented out', () => {
    const el = editor(`<p>one ${c('two')} three four</p>`);
    toggle(el, 'wo three');
    expect(el.innerHTML).toBe(`<p>one ${c('two three')} four</p>`);
  });

  it('joins a piece commented out again to the comment around it', () => {
    const el = editor(`<p>${c('one two three')}</p>`);
    const { range } = toggle(el, 'two')!;
    // The range it returns isn't checked: jsdom loses ranges in normalize().
    toggleCommentedText(el, range);
    expect(el.innerHTML).toBe(`<p>${c('one two three')}</p>`);
  });

  it('works across paragraphs without wrapping the paragraphs', () => {
    const el = editor('<p>one two</p>\n<p>three</p>\n<p>four five</p>');
    const all = 'two\nthree\nfour';
    toggle(el, all);
    expect(el.innerHTML).toBe(`<p>one ${c('two')}</p>\n<p>${c('three')}</p>\n<p>${c('four')} five</p>`);
    toggle(el, all);
    expect(el.innerHTML).toBe('<p>one two</p>\n<p>three</p>\n<p>four five</p>');
  });

  it('wraps entity links whole, even when only part of one is selected', () => {
    const ref = '<span class="entity-reference" data-id="1">Mark Amherst</span>';
    const el = editor(`<p>Then ${ref} left</p>`);
    toggle(el, 'herst left');
    expect(el.innerHTML).toBe(`<p>Then ${c(`${ref} left`)}</p>`);
  });

  it('keeps inline markup intact when a selection crosses it', () => {
    const el = editor('<p>one <b>two three</b> four</p>');
    toggle(el, 'three four');
    expect(el.innerHTML).toBe(`<p>one <b>two ${c('three')}</b>${c(' four')}</p>`);
    expect(isRangeCommented(select(el, 'three four'))).toBe(true);
  });

  it('does nothing for a selection of spaces', () => {
    const el = editor('<p>one two</p>');
    expect(toggle(el, ' ')).toBeNull();
    expect(el.innerHTML).toBe('<p>one two</p>');
  });
});

describe('typing around a comment', () => {
  it('knows when the caret is on an edge', () => {
    const el = editor(`<p>a ${c('bcd')} e</p>`);
    const comment = el.querySelector('del')!;
    const text = comment.firstChild!;
    expect(commentEdgeAtCaret(text, 3)).toEqual({ comment, side: 'after' });
    expect(commentEdgeAtCaret(text, 0)).toEqual({ comment, side: 'before' });
    expect(commentEdgeAtCaret(text, 1)).toBeNull();
    expect(commentEdgeAtCaret(comment.nextSibling!, 0)).toEqual({ comment, side: 'after' });
    expect(commentEdgeAtCaret(comment.nextSibling!, 1)).toBeNull();
  });

  it('clears the empty comment Enter leaves in a new paragraph', () => {
    const el = editor(`<p>${c('a')}</p><p>${c('<br>')}</p>`);
    expect(removeEmptyComments(el)).toBe(true);
    expect(el.innerHTML).toBe(`<p>${c('a')}</p><p><br></p>`);
  });
});

describe('reading a chapter with comments', () => {
  const html = `<p>One ${c('two')} three.</p><p>${c('All gone.')}</p><p>“Hi ${c('there')} you,” he said.</p>`;

  it('leaves them out of the prose, and of read-aloud', () => {
    expect(proseText(editor(html))).toBe('One  three.“Hi  you,” he said.');
    expect(buildSegments([{ id: 'c', title: 'T', html }]).map(s => s.text))
      .toEqual(['T', 'One three.', '“Hi you,” he said.']);
    const blocks = dialogueBlocks(html);
    expect(blocks.map(b => b.text)).toEqual(['One three.', '“Hi you,” he said.']);
    expect(blocks[1]!.spans).toEqual([{ start: 0, end: 9 }]);
  });

  it('can still list them, for placing moved text', () => {
    expect(parseContentBlocks(html, { includeCommented: true }).map(b => b.text))
      .toEqual(['One two three.', 'All gone.', '“Hi there you,” he said.']);
  });

  it('finds them in a search', () => {
    const find = new FindHighlights(editor(html));
    expect(find.search('gone')).toBe(1);
    expect(find.search('two')).toBe(1);
    find.clear();
  });

  it('finds a phrase that runs across the edge of a comment, in the editor and book-wide', () => {
    const find = new FindHighlights(editor(html));
    expect(find.search('one two three')).toBe(1);
    expect(find.matches[0]!.toString()).toBe('One two three');
    expect(find.search('three.All')).toBe(0);
    find.clear();
    const runs = textRunsOf(html);
    expect(runs).toEqual(['One two three.', 'All gone.', '“Hi there you,” he said.']);
    expect(countMatches(runs, 'one two three')).toBe(1);
  });

  it('labels them in the context sent with an AI request', () => {
    const el = editor(`<p>One ${c('two')} three</p>`);
    expect(labelledContext(el, select(el, 'three'), 300)).toBe('One {{COMMENTED OUT: two}} [CURSOR] three');
    expect(labelledContext(el, select(el, 'wo'), 300)).toBe('One {{COMMENTED OUT: t}} [CURSOR] {{COMMENTED OUT: wo}} three');
  });
});
