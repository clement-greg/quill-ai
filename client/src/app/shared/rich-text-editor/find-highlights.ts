/**
 * Find-in-page highlighting for one editor. Matches are painted with the CSS
 * Custom Highlight API, never wrapped in tags, so the author can keep typing
 * while a search is open: the caret, undo history and saved text aren't touched.
 */

import { isSameTextRun } from '@app/shared/commented-text-dom';

/** CSS custom highlight names; styled by `::highlight(...)` in styles.css. */
export const SEARCH_HIGHLIGHT = 'search-match';
export const SEARCH_ACTIVE_HIGHLIGHT = 'search-match-active';

export interface FindState {
  count: number;
  /** The current match, or `count` when every match is before the author's place. */
  index: number;
  /** The match the author was on was edited away, so `index` is the next one
   *  along and hasn't been visited yet. */
  pending: boolean;
}

interface Span { start: number; end: number }
interface TextRun { text: string; start: number; nodes: { node: Text; start: number }[] }

interface HighlightRegistry { set(name: string, value: unknown): void; delete(name: string): void }
type HighlightCtor = new (...ranges: Range[]) => { priority: number };

/** Every editor's ranges; a named highlight is shared by the whole page. */
const painted = new Map<object, { matches: Range[]; active: Range | null }>();

function render(): void {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Highlight = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  if (!css?.highlights || !Highlight) return;
  const all = [...painted.values()];
  const layers: [string, Range[], number][] = [
    [SEARCH_HIGHLIGHT, all.flatMap(p => p.matches), 1],
    [SEARCH_ACTIVE_HIGHLIGHT, all.flatMap(p => p.active ?? []), 2],
  ];
  for (const [name, ranges, priority] of layers) {
    if (!ranges.length) { css.highlights.delete(name); continue; }
    const highlight = new Highlight(...ranges);
    highlight.priority = priority;
    css.highlights.set(name, highlight);
  }
}

/** Where a span of the old text sits in the new text. A span the edit touched
 *  grows to cover the whole edit. */
export function mapSpanThroughEdit(before: string, after: string, span: Span): Span {
  if (before === after) return span;
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shortest && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shortest - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const editEnd = before.length - suffix;
  const delta = after.length - before.length;
  if (span.end <= prefix) return span;
  if (span.start >= editEnd) return { start: span.start + delta, end: span.end + delta };
  return { start: Math.min(span.start, prefix), end: Math.max(span.end, editEnd) + delta };
}

/** Text runs in document order. Typing can split a text node in two, so
 *  adjacent text nodes count as one run, as they will once saved. So does text
 *  either side of the edge of a comment, which reads straight on. */
function textRuns(root: Node): TextRun[] {
  const runs: TextRun[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let last: Text | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    let run = runs.at(-1);
    if (!run || !isSameTextRun(last, n)) {
      run = { text: '', start: offset, nodes: [] };
      runs.push(run);
    }
    run.nodes.push({ node: n, start: run.text.length });
    run.text += n.data;
    offset += n.data.length;
    last = n;
  }
  return runs;
}

function rangeIn(run: TextRun, start: number, end: number): Range {
  const from = run.nodes.filter(n => n.start <= start).at(-1)!;
  const to = run.nodes.filter(n => n.start < end).at(-1)!;
  const range = document.createRange();
  range.setStart(from.node, start - from.start);
  range.setEnd(to.node, end - to.start);
  return range;
}

export class FindHighlights {
  private query = '';
  private text = '';
  private spans: Span[] = [];
  private ranges: Range[] = [];
  /** The author's place in the results, as offsets into `text`. */
  private cursor: Span | null = null;
  private current: FindState = { count: 0, index: 0, pending: false };
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly observer = new MutationObserver(() => {
    this.refreshTimer ??= setTimeout(() => {
      this.refreshTimer = null;
      this.refresh();
      this.onRefresh?.();
    }, 50);
  });

  /** `onRefresh` runs after the text changed and the matches were found again. */
  constructor(private readonly root: HTMLElement, private readonly onRefresh?: () => void) {}

  get state(): FindState { return this.current; }
  get matches(): readonly Range[] { return this.ranges; }
  get active(): Range | null {
    return this.cursor && !this.current.pending ? this.ranges[this.current.index] ?? null : null;
  }

  search(query: string): number {
    this.clear();
    if (!query.trim()) return 0;
    this.query = query;
    this.scan();
    this.current = { count: this.spans.length, index: 0, pending: false };
    this.observer.observe(this.root, { childList: true, characterData: true, subtree: true });
    this.paint();
    return this.spans.length;
  }

  /** Makes the nth match the current one. */
  activate(index: number): Range | null {
    const span = this.spans[index];
    if (!span) return null;
    this.cursor = span;
    this.current = { count: this.spans.length, index, pending: false };
    this.paint();
    return this.ranges[index]!;
  }

  /** Finds the matches again after an edit, keeping the author's place. */
  refresh(): void {
    if (!this.query) return;
    const before = this.text;
    this.scan();
    const count = this.spans.length;
    if (!this.cursor) {
      this.current = { count, index: 0, pending: false };
    } else {
      const place = mapSpanThroughEdit(before, this.text, this.cursor);
      const kept = this.spans.findIndex(s => s.start < place.end && s.end > place.start);
      const next = this.spans.findIndex(s => s.start >= place.start);
      this.cursor = kept >= 0 ? this.spans[kept]! : place;
      this.current = kept >= 0
        ? { count, index: kept, pending: false }
        : { count, index: next >= 0 ? next : count, pending: true };
    }
    this.paint();
  }

  clear(): void {
    this.observer.disconnect();
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    this.query = '';
    this.text = '';
    this.spans = [];
    this.ranges = [];
    this.cursor = null;
    this.current = { count: 0, index: 0, pending: false };
    if (painted.delete(this)) render();
  }

  private scan(): void {
    const needle = this.query.toLowerCase();
    const runs = textRuns(this.root);
    this.text = runs.map(r => r.text).join('');
    this.spans = [];
    this.ranges = [];
    for (const run of runs) {
      const lower = run.text.toLowerCase();
      // A few letters change length in lower case, which would shift offsets.
      const hay = lower.length === run.text.length ? lower : run.text;
      for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) {
        const end = i + needle.length;
        this.spans.push({ start: run.start + i, end: run.start + end });
        this.ranges.push(rangeIn(run, i, end));
      }
    }
  }

  private paint(): void {
    const active = this.active;
    painted.set(this, { matches: this.ranges.filter(r => r !== active), active });
    render();
  }
}

/** Stops watching the previous scroll to a match. */
let settling: AbortController | null = null;

/** Centers a match in the element that scrolls it. A chapter that has only just
 *  been mounted is still being laid out into pages, which can move the match
 *  while the scroll runs, so its position is checked once more at the end. */
export function scrollMatchToCenter(match: () => Range | null, recheck = true): void {
  settling?.abort();
  const range = match();
  if (!range) return;
  let scroller: Element | null = range.startContainer.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement;
  }
  const page = document.scrollingElement;
  const box = scroller ?? page;
  if (!box) return;
  const view = box === page
    ? { top: 0, height: window.innerHeight }
    : { top: box.getBoundingClientRect().top, height: box.clientHeight };
  const rect = range.getBoundingClientRect();
  if (!recheck && rect.top >= view.top && rect.bottom <= view.top + view.height) return;
  box.scrollBy({ top: rect.top + rect.height / 2 - (view.top + view.height / 2), behavior: 'smooth' });
  if (!recheck) return;

  settling = new AbortController();
  const { signal } = settling;
  // The author has moved on: leave the view where they put it.
  for (const type of ['wheel', 'pointerdown', 'keydown']) {
    window.addEventListener(type, () => settling?.abort(), { signal, capture: true, passive: true });
  }
  window.addEventListener('scrollend', event => {
    if (event.target === box || event.target === document) scrollMatchToCenter(match, false);
  }, { signal, capture: true });
}
