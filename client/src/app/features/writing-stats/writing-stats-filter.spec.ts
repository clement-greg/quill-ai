import { Book } from '@shared/models/book.model';
import { Series } from '@shared/models/series.model';
import {
  NO_FILTER, STATS_FILTER_KEY, filterBookIds, loadStatsFilter, saveStatsFilter, sortBooks, validateStatsFilter,
} from './writing-stats-filter';

const series = [{ id: 's1', title: 'One' }, { id: 's2', title: 'Two' }] as Series[];
const books = [
  { id: 'b2', title: 'Second', seriesId: 's1', sortOrder: 2 },
  { id: 'b1', title: 'First', seriesId: 's1', sortOrder: 1 },
  { id: 'b3', title: 'Other', seriesId: 's2' },
] as Book[];

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  } as Storage;
}

describe('writing stats filter', () => {
  it('round-trips through storage and clears when empty', () => {
    const s = memStorage();
    saveStatsFilter({ seriesId: 's1', bookId: 'b1' }, s);
    expect(loadStatsFilter(s)).toEqual({ seriesId: 's1', bookId: 'b1' });
    saveStatsFilter(NO_FILTER, s);
    expect(s.getItem(STATS_FILTER_KEY)).toBeNull();
    expect(loadStatsFilter(s)).toEqual(NO_FILTER);
  });

  it('ignores malformed stored values', () => {
    const s = memStorage();
    s.setItem(STATS_FILTER_KEY, '{bad');
    expect(loadStatsFilter(s)).toEqual(NO_FILTER);
    s.setItem(STATS_FILTER_KEY, JSON.stringify({ seriesId: 4 }));
    expect(loadStatsFilter(s)).toEqual(NO_FILTER);
  });

  it('drops a series or book that no longer exists and aligns series to book', () => {
    expect(validateStatsFilter({ seriesId: 'gone', bookId: null }, series, books)).toEqual(NO_FILTER);
    expect(validateStatsFilter({ seriesId: 's1', bookId: 'gone' }, series, books)).toEqual({ seriesId: 's1', bookId: null });
    expect(validateStatsFilter({ seriesId: 's1', bookId: 'b3' }, series, books)).toEqual({ seriesId: 's2', bookId: 'b3' });
  });

  it('resolves the book ids to request', () => {
    expect(filterBookIds(NO_FILTER, books)).toBeNull();
    expect(filterBookIds({ seriesId: 's1', bookId: null }, books)?.sort()).toEqual(['b1', 'b2']);
    expect(filterBookIds({ seriesId: 's1', bookId: 'b2' }, books)).toEqual(['b2']);
  });

  it('sorts books by sortOrder then title', () => {
    expect(sortBooks(books).map(b => b.id)).toEqual(['b1', 'b2', 'b3']);
  });
});
