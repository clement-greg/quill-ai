import { Book } from '@shared/models/book.model';
import { Series } from '@shared/models/series.model';

/** Which series and book the Writing Stats page is limited to; null means all. */
export interface StatsFilter {
  seriesId: string | null;
  bookId: string | null;
}

export const STATS_FILTER_KEY = 'writing-stats-filter-v1';
export const NO_FILTER: StatsFilter = { seriesId: null, bookId: null };

/** Reads the remembered filter; any unreadable value falls back to no filter. */
export function loadStatsFilter(storage: Pick<Storage, 'getItem'> = localStorage): StatsFilter {
  try {
    const raw = storage.getItem(STATS_FILTER_KEY);
    if (!raw) return NO_FILTER;
    const v = JSON.parse(raw);
    return {
      seriesId: typeof v?.seriesId === 'string' ? v.seriesId : null,
      bookId: typeof v?.bookId === 'string' ? v.bookId : null,
    };
  } catch {
    return NO_FILTER;
  }
}

export function saveStatsFilter(filter: StatsFilter, storage: Pick<Storage, 'setItem' | 'removeItem'> = localStorage): void {
  try {
    if (!filter.seriesId && !filter.bookId) storage.removeItem(STATS_FILTER_KEY);
    else storage.setItem(STATS_FILTER_KEY, JSON.stringify(filter));
  } catch { /* storage unavailable: the filter just isn't remembered */ }
}

/**
 * Drops a remembered series or book that no longer exists, and keeps the
 * series in step with the chosen book.
 */
export function validateStatsFilter(filter: StatsFilter, series: Series[], books: Book[]): StatsFilter {
  const book = filter.bookId ? books.find(b => b.id === filter.bookId) : undefined;
  if (book) return { seriesId: book.seriesId ?? null, bookId: book.id };
  const seriesOk = !!filter.seriesId && series.some(s => s.id === filter.seriesId);
  return { seriesId: seriesOk ? filter.seriesId : null, bookId: null };
}

/** Book ids to send to the stats API, or null for no filter. */
export function filterBookIds(filter: StatsFilter, books: Book[]): string[] | null {
  if (filter.bookId) return [filter.bookId];
  if (filter.seriesId) return books.filter(b => b.seriesId === filter.seriesId).map(b => b.id);
  return null;
}

/** Books sorted the way the series page lists them: by sortOrder, then title. */
export function sortBooks(books: Book[]): Book[] {
  return [...books].sort((a, b) =>
    (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
    (a.title ?? '').localeCompare(b.title ?? ''));
}
