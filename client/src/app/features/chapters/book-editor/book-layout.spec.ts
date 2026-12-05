import { describe, it, expect } from 'vitest';
import {
  blankClickTarget, computePageBreaks, nearestChapterAt, estimatePageCount, indexAt, LineBox, pageContentBottom, pageContentTop,
  pageOffsets, sectionHeight, CONTENT_HEIGHT, PAGE_GAP, PAGE_HEIGHT, PAGE_MARGIN, PAGE_STRIDE, PAGE_WIDTH,
  THUMBS_PANEL_WIDTH, caretOnEdgeLine, chaptersInRange, pageAtY, scrollIntoViewTop, thumbsFit,
  currentReadingY,
} from './book-layout';

const LH = 28;

/** Builds consecutive lines starting at the first page's top margin.
 *  `blocks` lists how many lines each paragraph has. */
function flow(blocks: number[], start = PAGE_MARGIN): LineBox[] {
  const lines: LineBox[] = [];
  let y = start;
  blocks.forEach((count, block) => {
    for (let i = 0; i < count; i++) {
      lines.push({ top: y, bottom: y + LH, block });
      y += LH;
    }
  });
  return lines;
}

const LINES_PER_PAGE = Math.floor(CONTENT_HEIGHT / LH); // 32

describe('book-layout geometry', () => {
  it('uses US Letter at 96 dpi with 0.75in margins', () => {
    expect(PAGE_HEIGHT).toBe(1056);
    expect(PAGE_MARGIN).toBe(72);
    expect(CONTENT_HEIGHT).toBe(912);
    expect(pageContentTop(1)).toBe(PAGE_STRIDE + 72);
    expect(pageContentBottom(0)).toBe(984);
  });

  it('sizes a section by its pages with gaps only between them', () => {
    expect(sectionHeight(1)).toBe(PAGE_HEIGHT);
    expect(sectionHeight(3)).toBe(3 * PAGE_HEIGHT + 2 * PAGE_GAP);
    expect(sectionHeight(0)).toBe(PAGE_HEIGHT);
  });
});

describe('computePageBreaks', () => {
  it('returns one page and no breaks for empty or short content', () => {
    expect(computePageBreaks([])).toEqual({ breaks: [], pageCount: 1 });
    expect(computePageBreaks(flow([5]))).toEqual({ breaks: [], pageCount: 1 });
  });

  it('breaks between paragraphs exactly at the page boundary', () => {
    const lines = flow([LINES_PER_PAGE, 3]);
    const { breaks, pageCount } = computePageBreaks(lines);
    expect(pageCount).toBe(2);
    expect(breaks).toHaveLength(1);
    expect(breaks[0]!.line).toBe(LINES_PER_PAGE);
    // Spacer lands the next line on page 2's top margin.
    expect(lines[LINES_PER_PAGE]!.top + breaks[0]!.height).toBe(pageContentTop(1));
  });

  it('splits a long paragraph mid-paragraph at the line that does not fit', () => {
    const lines = flow([LINES_PER_PAGE + 10]);
    const { breaks } = computePageBreaks(lines);
    expect(breaks[0]!.line).toBe(LINES_PER_PAGE);
  });

  it('carries an orphaned first line to the next page', () => {
    // Paragraph 1 fills all but one line; paragraph 2 would leave its first line behind.
    const lines = flow([LINES_PER_PAGE - 1, 5]);
    const { breaks } = computePageBreaks(lines);
    expect(breaks[0]!.line).toBe(LINES_PER_PAGE - 1); // the whole of paragraph 2 moves
  });

  it('pulls a line over so a paragraph\'s last line is not widowed', () => {
    // Paragraph of LINES_PER_PAGE + 1 lines: only its last line would go over.
    const lines = flow([LINES_PER_PAGE + 1]);
    const { breaks } = computePageBreaks(lines);
    expect(breaks[0]!.line).toBe(LINES_PER_PAGE - 1);
  });

  it('can turn widow/orphan control off', () => {
    const lines = flow([LINES_PER_PAGE + 1]);
    expect(computePageBreaks(lines, false).breaks[0]!.line).toBe(LINES_PER_PAGE);
  });

  it('accumulates spacer shift across many pages', () => {
    const lines = flow([LINES_PER_PAGE * 5]);
    const { breaks, pageCount } = computePageBreaks(lines, false);
    expect(pageCount).toBe(5);
    expect(breaks).toHaveLength(4);
    let shift = 0;
    breaks.forEach((b, i) => {
      shift += b.height;
      expect(lines[b.line]!.top + shift).toBe(pageContentTop(i + 1));
    });
  });

  it('lets a line taller than a page overflow instead of looping', () => {
    const lines: LineBox[] = [
      { top: PAGE_MARGIN, bottom: PAGE_MARGIN + 2000, block: 0 },
      { top: PAGE_MARGIN + 2000, bottom: PAGE_MARGIN + 2028, block: 1 },
    ];
    const { pageCount } = computePageBreaks(lines);
    expect(pageCount).toBeGreaterThanOrEqual(2);
  });

  it('honours content that starts lower on page 1 (e.g. under the chapter title)', () => {
    const lines = flow([LINES_PER_PAGE], PAGE_MARGIN + 100);
    const { breaks } = computePageBreaks(lines, false);
    expect(breaks).toHaveLength(1);
    expect(lines[breaks[0]!.line]!.bottom).toBeGreaterThan(pageContentBottom(0));
    expect(lines[breaks[0]!.line - 1]!.bottom).toBeLessThanOrEqual(pageContentBottom(0));
  });
});

describe('page bookkeeping helpers', () => {
  it('computes chapter start pages and the total', () => {
    expect(pageOffsets([3, 1, 0, 5])).toEqual({ starts: [0, 3, 4, 5], total: 10 });
  });

  it('estimates pages from text length', () => {
    expect(estimatePageCount(0, 2000)).toBe(1);
    expect(estimatePageCount(4001, 2000)).toBe(3);
    expect(estimatePageCount(100, 0)).toBe(1);
  });

  it('finds the containing range by binary search', () => {
    const starts = [0, 100, 250, 900];
    expect(indexAt(starts, -5)).toBe(0);
    expect(indexAt(starts, 0)).toBe(0);
    expect(indexAt(starts, 99)).toBe(0);
    expect(indexAt(starts, 100)).toBe(1);
    expect(indexAt(starts, 899)).toBe(2);
    expect(indexAt(starts, 5000)).toBe(3);
    expect(indexAt([], 10)).toBe(-1);
  });
});

describe('blankClickTarget', () => {
  const text = { left: 100, top: 50, right: 700, bottom: 900 };

  it('goes to the end when clicking below the text', () => {
    expect(blankClickTarget(400, 1000, text)).toEqual({ kind: 'end' });
    expect(blankClickTarget(400, 900, text)).toEqual({ kind: 'end' });
  });

  it('keeps a point already inside the text area', () => {
    expect(blankClickTarget(400, 300, text)).toEqual({ kind: 'point', x: 400, y: 300 });
  });

  it('snaps margin clicks to the nearest edge of the text area', () => {
    expect(blankClickTarget(20, 300, text)).toEqual({ kind: 'point', x: 101, y: 300 });
    expect(blankClickTarget(800, 300, text)).toEqual({ kind: 'point', x: 699, y: 300 });
    expect(blankClickTarget(400, 10, text)).toEqual({ kind: 'point', x: 400, y: 51 });
  });

  it('copes with a text area narrower than its inset', () => {
    const tiny = { left: 10, top: 10, right: 11, bottom: 11 };
    expect(blankClickTarget(0, 0, tiny)).toEqual({ kind: 'point', x: 11, y: 11 });
  });
});

describe('nearestChapterAt', () => {
  const tops = [0, 1000, 3000];
  const heights = [900, 1900, 500];

  it('returns the chapter containing y', () => {
    expect(nearestChapterAt(tops, heights, 400)).toBe(0);
    expect(nearestChapterAt(tops, heights, 2000)).toBe(1);
  });

  it('picks the closer chapter in a gap between chapters', () => {
    expect(nearestChapterAt(tops, heights, 920)).toBe(0);
    expect(nearestChapterAt(tops, heights, 980)).toBe(1);
    expect(nearestChapterAt(tops, heights, 2990)).toBe(2);
  });

  it('prefers the earlier chapter on a tie', () => {
    expect(nearestChapterAt(tops, heights, 950)).toBe(0);
  });

  it('clamps to the first and last chapter', () => {
    expect(nearestChapterAt(tops, heights, -50)).toBe(0);
    expect(nearestChapterAt(tops, heights, 9999)).toBe(2);
  });

  it('returns -1 with no chapters', () => {
    expect(nearestChapterAt([], [], 10)).toBe(-1);
  });
});

describe('thumbsFit', () => {
  const need = PAGE_WIDTH + 48 + 84 + THUMBS_PANEL_WIDTH;
  it('shows the previews panel only when it fits beside the pages', () => {
    expect(thumbsFit(need)).toBe(true);
    expect(thumbsFit(need - 1)).toBe(false);
    expect(thumbsFit(0)).toBe(false);
  });
});

describe('pageAtY', () => {
  const tops = [32, 32 + sectionHeight(3) + PAGE_GAP];
  const counts = [3, 2];
  it('finds the chapter and page', () => {
    expect(pageAtY(tops, counts, 40)).toEqual({ chapter: 0, page: 0 });
    expect(pageAtY(tops, counts, 32 + PAGE_STRIDE + 5)).toEqual({ chapter: 0, page: 1 });
    expect(pageAtY(tops, counts, tops[1]! + PAGE_STRIDE)).toEqual({ chapter: 1, page: 1 });
  });
  it('counts the gap under a page toward that page', () => {
    expect(pageAtY(tops, counts, 32 + PAGE_HEIGHT + 2)).toEqual({ chapter: 0, page: 0 });
  });
  it('clamps above the first page and past the last', () => {
    expect(pageAtY(tops, counts, -100)).toEqual({ chapter: 0, page: 0 });
    expect(pageAtY(tops, counts, 1e7)).toEqual({ chapter: 1, page: 1 });
  });
  it('returns null with no chapters', () => {
    expect(pageAtY([], [], 10)).toBeNull();
  });
});

describe('chaptersInRange', () => {
  const tops = [0, 100, 300];
  const heights = [80, 150, 50];
  it('lists chapters overlapping the window', () => {
    expect(chaptersInRange(tops, heights, 90, 120)).toEqual([1]);
    expect(chaptersInRange(tops, heights, 50, 310)).toEqual([0, 1, 2]);
    expect(chaptersInRange(tops, heights, 82, 99)).toEqual([]);
  });
  it('handles empty and inverted windows', () => {
    expect(chaptersInRange([], [], 0, 100)).toEqual([]);
    expect(chaptersInRange(tops, heights, 100, 50)).toEqual([]);
  });
});

describe('scrollIntoViewTop', () => {
  it('leaves a visible item alone', () => {
    expect(scrollIntoViewTop(100, 500, 200, 100)).toBe(100);
  });
  it('scrolls up to an item above the view', () => {
    expect(scrollIntoViewTop(300, 500, 200, 100)).toBe(192);
  });
  it('scrolls down just enough for an item below the view', () => {
    expect(scrollIntoViewTop(0, 500, 600, 100)).toBe(208);
  });
  it('never goes negative', () => {
    expect(scrollIntoViewTop(50, 500, 2, 100)).toBe(0);
  });
});

describe('caretOnEdgeLine', () => {
  const last = { top: 200, bottom: 228 };
  const first = { top: 72, bottom: 100 };
  it('is true on the last line going down', () => {
    expect(caretOnEdgeLine({ top: 201, bottom: 225 }, last, 'down')).toBe(true);
  });
  it('is false on an earlier line going down', () => {
    expect(caretOnEdgeLine({ top: 172, bottom: 197 }, last, 'down')).toBe(false);
  });
  it('is true on the first line going up', () => {
    expect(caretOnEdgeLine({ top: 74, bottom: 98 }, first, 'up')).toBe(true);
  });
  it('is false on a later line going up', () => {
    expect(caretOnEdgeLine({ top: 102, bottom: 126 }, first, 'up')).toBe(false);
  });
  it('tolerates a caret taller than the line box', () => {
    expect(caretOnEdgeLine({ top: 196, bottom: 232 }, last, 'down')).toBe(true);
  });
});

describe('currentReadingY', () => {
  it('uses the caret while it is inside the viewport', () => {
    expect(currentReadingY(1000, 900, 1700)).toBe(1700);
    expect(currentReadingY(1000, 900, 1000)).toBe(1000);
  });

  it('falls back to the reading line a third of the way down', () => {
    expect(currentReadingY(1000, 900, null)).toBe(1300);
  });

  it('ignores a caret scrolled above or below the viewport', () => {
    expect(currentReadingY(1000, 900, 999)).toBe(1300);
    expect(currentReadingY(1000, 900, 1900)).toBe(1300);
  });
});
