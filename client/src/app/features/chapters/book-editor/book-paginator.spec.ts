import { paginateChapter } from './book-paginator';
import { PAGE_MARGIN } from './book-layout';

/**
 * jsdom has no layout, so text is laid out by arithmetic here: every line holds
 * LINE_CHARS characters, and spacers push whatever follows them down.
 */
const LINE_CHARS = 10;
const LINE_HEIGHT = 28;

let host: HTMLElement;
let editor: HTMLElement;
let originalRects: typeof Range.prototype.getClientRects;

function charTop(text: Text, offset: number): number {
  let chars = offset;
  let pushed = 0;
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_ALL);
  for (let n = walker.nextNode(); n && n !== text; n = walker.nextNode()) {
    if (n instanceof Text) chars += n.data.length;
    else if (n instanceof HTMLElement && n.hasAttribute('data-page-spacer')) pushed += parseFloat(n.style.height);
  }
  return PAGE_MARGIN + Math.floor(chars / LINE_CHARS) * LINE_HEIGHT + pushed;
}

beforeEach(() => {
  originalRects = Range.prototype.getClientRects;
  Range.prototype.getClientRects = function (this: Range) {
    const text = this.startContainer instanceof Text ? this.startContainer : (this.startContainer.firstChild as Text);
    const end = this.endContainer instanceof Text ? this.endOffset : text.data.length;
    const tops = new Set<number>();
    for (let i = this.startOffset; i < end; i++) tops.add(charTop(text, i));
    return [...tops].map(top => ({ top, bottom: top + LINE_HEIGHT, height: LINE_HEIGHT, width: 100 })) as unknown as DOMRectList;
  };
  host = document.createElement('section');
  host.innerHTML = '<div class="rte-host"><div class="editor" style="line-height: 28px"></div></div>';
  editor = host.querySelector<HTMLElement>('.editor')!;
  document.body.append(host);
});

afterEach(() => {
  Range.prototype.getClientRects = originalRects;
  host.remove();
});

const spacers = (root: ParentNode) => [...root.querySelectorAll('[data-page-spacer]')];
/** Characters of the chapter that come before each spacer. */
const breakOffsets = () =>
  spacers(editor).map(s => {
    const before = document.createRange();
    before.setStart(editor, 0);
    before.setEndBefore(s);
    return before.toString().length;
  });

describe('paginateChapter', () => {
  // 32 lines of 28px fit on a page, so breaks fall every 320 characters.
  const LONG = 'x'.repeat(1000);

  it('breaks a long paragraph at line starts', () => {
    editor.innerHTML = `<p style="line-height: 28px">${LONG}</p>`;
    expect(paginateChapter(editor, host).pageCount).toBe(4);
    expect(breakOffsets()).toEqual([320, 640, 960]);
  });

  it('breaks in the same places, inside the editor, while a review locks it', () => {
    editor.innerHTML = `<p style="line-height: 28px"><span class="quill-suggestion-mark" style="line-height: 28px">${'x'.repeat(50)}</span>${'x'.repeat(950)}</p>`;
    editor.setAttribute('contenteditable', 'false');
    // Each hover or suggestion re-paginates, so repeated passes must not add up.
    for (let pass = 0; pass < 3; pass++) paginateChapter(editor, host);
    expect(breakOffsets()).toEqual([320, 640, 960]);
    expect(spacers(host)).toHaveLength(3);
    expect(editor.textContent).toBe(LONG);
  });

  it.each(['true', 'false'])('never splits an entity link (editor contenteditable=%s)', editable => {
    editor.innerHTML =
      `<p style="line-height: 28px">${'x'.repeat(315)}` +
      `<a contenteditable="false" style="line-height: 28px">${'n'.repeat(10)}</a>${'x'.repeat(200)}</p>`;
    editor.setAttribute('contenteditable', editable);
    paginateChapter(editor, host);
    expect(breakOffsets()).toEqual([315]);
    expect(editor.querySelector('a')!.textContent).toBe('n'.repeat(10));
  });
});
