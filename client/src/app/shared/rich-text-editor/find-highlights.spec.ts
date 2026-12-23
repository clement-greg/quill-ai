import { afterEach, describe, expect, it, vi } from 'vitest';
import { FindHighlights, mapSpanThroughEdit } from './find-highlights';

describe('FindHighlights', () => {
  let find: FindHighlights | undefined;
  afterEach(() => { find?.clear(); document.body.innerHTML = ''; });

  function setup(html: string, onRefresh?: () => void) {
    const root = document.createElement('div');
    root.innerHTML = html;
    document.body.appendChild(root);
    find = new FindHighlights(root, onRefresh);
    return { root, find, text: root.querySelector('p')!.firstChild as Text };
  }

  it('finds matches without changing the text it searches', () => {
    const html = '<p>Bell and <b>bell</b></p><p>a BELL</p>';
    const { root, find } = setup(html);
    expect(find.search('bell')).toBe(3);
    expect(find.matches.map(String)).toEqual(['Bell', 'bell', 'BELL']);
    expect(root.innerHTML).toBe(html);
  });

  it('matches across a text node that typing split in two', () => {
    const { find, text } = setup('<p>the bell rang</p>');
    text.splitText(6);
    expect(find.search('bell')).toBe(1);
    expect(String(find.matches[0])).toBe('bell');
  });

  it('stays on the same match when text before it changes', () => {
    const { find, text } = setup('<p>bell one bell two bell</p>');
    find.search('bell');
    find.activate(1);
    text.insertData(0, 'A bell, ');
    find.refresh();
    expect(find.state).toEqual({ count: 4, index: 2, pending: false });
  });

  it('points at the next match, unvisited, when the current one is edited away', () => {
    const { find, text } = setup('<p>bell one bell two bell</p>');
    find.search('bell');
    find.activate(1);
    text.replaceData(9, 4, 'gong');
    find.refresh();
    expect(find.state).toEqual({ count: 2, index: 1, pending: true });
    expect(find.active).toBeNull();
    text.replaceData(18, 4, 'gong');
    find.refresh();
    expect(find.state).toEqual({ count: 1, index: 1, pending: true });
  });

  it('keeps its place when tags are added around the text', () => {
    const { root, find } = setup('<p>bell one bell</p>');
    find.search('bell');
    find.activate(1);
    root.innerHTML = '<p>bell <mark>one</mark> bell</p>';
    find.refresh();
    expect(find.state).toEqual({ count: 2, index: 1, pending: false });
    expect(root.contains(find.active!.startContainer)).toBe(true);
  });

  it('searches again by itself after an edit, until cleared', async () => {
    const onRefresh = vi.fn();
    const { find, text } = setup('<p>bell</p>', onRefresh);
    find.search('bell');
    text.appendData(' bell');
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(find.state.count).toBe(2);
    find.clear();
    text.appendData(' bell');
    await new Promise(r => setTimeout(r, 100));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('maps a span through edits before, after and inside it', () => {
    const span = { start: 4, end: 7 };
    expect(mapSpanThroughEdit('one two six', 'one two sixty', span)).toEqual(span);
    expect(mapSpanThroughEdit('one two six', 'none two six', span)).toEqual({ start: 5, end: 8 });
    expect(mapSpanThroughEdit('one two six', 'one  six', span)).toEqual({ start: 4, end: 4 });
  });
});
