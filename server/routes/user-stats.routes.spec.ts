import request from 'supertest';

jest.mock('../services/cosmos', () => {
  const { createFakeCosmos } = jest.requireActual('../testing/fake-cosmos');
  const fake = createFakeCosmos();
  return { getContainer: fake.getContainer, __fake: fake };
});

import userStatsRoutes, { countSessions, SESSION_GAP_MS } from './user-stats.routes';
import { makeTestApp, USER_A } from '../testing/test-app';
import { FakeCosmos } from '../testing/fake-cosmos';

const fake = jest.requireMock('../services/cosmos').__fake as FakeCosmos;
const app = makeTestApp('/api/user-stats', userStatsRoutes);

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY).toISOString();
const words = (n: number, word = 'w'): string => `<p>${Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ')}</p>`;

let seq = 0;
const version = (chapterId: string, savedAt: string, content: string, extra: Record<string, unknown> = {}) => ({
  id: `v-${++seq}`, chapterId, savedAt, content, owner: USER_A, ...extra,
});

const getStats = () =>
  request(app).get('/api/user-stats/writing?days=30&tz=UTC').set('x-test-user', USER_A);

beforeEach(() => {
  fake.reset();
});

describe('GET /api/user-stats/writing', () => {
  it('counts commenting out saved words as removing them, and never counts words saved commented out', async () => {
    const out = (text: string) => `<del class="commented-out">${text}</del>`;
    fake.container('chapters').seed(
      { id: 'ch-a', title: 'A', bookId: 'book-1', createdAt: daysAgo(400), owner: USER_A, content: `<p>one two ${out('three four')}</p>` },
    );
    fake.container('books').seed({ id: 'book-1', title: 'Book', owner: USER_A });
    fake.container('chapter-versions').seed(
      version('ch-a', daysAgo(100), '<p>one two three four</p>'),
      version('ch-a', daysAgo(5), `<p>one two ${out('three four')}</p>`),
      version('ch-a', daysAgo(4), `<p>one two ${out('three four five six')}</p>`),
    );
    const { body } = await getStats();
    expect(body.summary.totalAdded).toBe(0);
    expect(body.summary.totalDeleted).toBe(2);
    expect(body.books[0].totalWords).toBe(2);
  });

  it('counts only chapters in the books named by bookIds', async () => {
    fake.container('chapters').seed(
      { id: 'ch-a', title: 'A', bookId: 'book-1', createdAt: daysAgo(400), owner: USER_A },
      { id: 'ch-b', title: 'B', bookId: 'book-2', createdAt: daysAgo(400), owner: USER_A },
    );
    fake.container('chapter-versions').seed(
      version('ch-a', daysAgo(100), words(100)),
      version('ch-a', daysAgo(5), words(110)),
      version('ch-b', daysAgo(100), words(100)),
      version('ch-b', daysAgo(4), words(150)),
    );

    const all = await getStats();
    expect(all.body.summary.totalAdded).toBe(60);

    const res = await request(app)
      .get('/api/user-stats/writing?days=30&tz=UTC&bookIds=book-2')
      .set('x-test-user', USER_A);
    expect(res.status).toBe(200);
    expect(res.body.summary.totalAdded).toBe(50);
    expect(res.body.summary.totalVersionsSaved).toBe(1);
    expect(res.body.byChapter.map((c: { chapterId: string }) => c.chapterId)).toEqual(['ch-b']);

    const none = await request(app)
      .get('/api/user-stats/writing?days=30&tz=UTC&bookIds=')
      .set('x-test-user', USER_A);
    expect(none.body.summary.totalAdded).toBe(0);
    expect(none.body.daily).toHaveLength(0);
  });

  it('diffs the first in-window version against the last version before the window, however old', async () => {
    fake.container('chapters').seed({ id: 'ch-old', title: 'Old', createdAt: daysAgo(400), owner: USER_A });
    fake.container('chapter-versions').seed(
      version('ch-old', daysAgo(200), words(5000)),
      version('ch-old', daysAgo(5), words(5010)),
    );

    const res = await getStats();
    expect(res.status).toBe(200);
    expect(res.body.summary.totalAdded).toBe(10);
    expect(res.body.summary.totalDeleted).toBe(0);
  });

  it('does not count a pre-existing chapter with no earlier version as all-new words', async () => {
    fake.container('chapters').seed({ id: 'ch-legacy', title: 'Legacy', createdAt: daysAgo(400), owner: USER_A });
    fake.container('chapter-versions').seed(
      version('ch-legacy', daysAgo(10), words(8000)),
      version('ch-legacy', daysAgo(9), words(8025)),
    );

    const res = await getStats();
    expect(res.body.summary.totalAdded).toBe(25);
    expect(res.body.daily).toHaveLength(1);
  });

  it('treats a chapter with no createdAt and no earlier version as pre-existing', async () => {
    fake.container('chapters').seed({ id: 'ch-untracked', title: 'Untracked', owner: USER_A });
    fake.container('chapter-versions').seed(version('ch-untracked', daysAgo(3), words(3000)));

    const res = await getStats();
    expect(res.body.summary.totalAdded).toBe(0);
    expect(res.body.byChapter).toEqual([]);
  });

  it('counts every word of a chapter created inside the window', async () => {
    fake.container('chapters').seed({ id: 'ch-new', title: 'New', createdAt: daysAgo(4), owner: USER_A });
    fake.container('chapter-versions').seed(version('ch-new', daysAgo(3), words(120)));

    const res = await getStats();
    expect(res.body.summary.totalAdded).toBe(120);
    expect(res.body.byChapter[0]).toMatchObject({ chapterId: 'ch-new', wordsAdded: 120 });
  });

  it('ignores fact-check reports stored in the versions container', async () => {
    fake.container('chapters').seed({ id: 'ch-a', title: 'A', createdAt: daysAgo(400), owner: USER_A });
    fake.container('chapter-versions').seed(
      version('ch-a', daysAgo(40), words(100)),
      version('ch-a', daysAgo(2), words(110)),
      version('ch-a', daysAgo(1), '', { docType: 'fact-check-report', findings: [] }),
    );

    const res = await getStats();
    expect(res.body.summary.totalAdded).toBe(10);
    expect(res.body.summary.totalDeleted).toBe(0);
  });
  it('lists chapters most recently edited first, not by most activity', async () => {
    fake.container('chapters').seed(
      { id: 'ch-big', title: 'Big', createdAt: daysAgo(20), owner: USER_A },
      { id: 'ch-recent', title: 'Recent', createdAt: daysAgo(20), owner: USER_A },
      { id: 'ch-mid', title: 'Mid', createdAt: daysAgo(20), owner: USER_A },
    );
    fake.container('chapter-versions').seed(
      version('ch-big', daysAgo(10), words(5000)),
      version('ch-recent', daysAgo(1), words(10)),
      version('ch-mid', daysAgo(5), words(200)),
    );

    const res = await getStats();
    expect(res.body.byChapter.map((c: { chapterId: string }) => c.chapterId))
      .toEqual(['ch-recent', 'ch-mid', 'ch-big']);
  });

  it('counts saves more than 30 minutes apart as separate sessions', async () => {
    fake.container('chapters').seed({ id: 'ch-s', title: 'S', createdAt: daysAgo(20), owner: USER_A });
    const base = new Date(Date.now() - 2 * DAY);
    base.setUTCHours(9, 0, 0, 0);
    const at = (mins: number) => new Date(base.getTime() + mins * 60_000).toISOString();
    fake.container('chapter-versions').seed(
      version('ch-s', at(0), words(10)),
      version('ch-s', at(20), words(20)),
      version('ch-s', at(45), words(30)),
      version('ch-s', at(120), words(40)),
    );

    const res = await getStats();
    expect(res.body.daily).toHaveLength(1);
    expect(res.body.daily[0].sessions).toBe(2);
  });

  it('buckets words added by the local hour they were saved', async () => {
    fake.container('chapters').seed({ id: 'ch-h', title: 'H', createdAt: daysAgo(20), owner: USER_A });
    const saved = new Date(Date.now() - 3 * DAY);
    saved.setUTCHours(14, 15, 0, 0);
    fake.container('chapter-versions').seed(version('ch-h', saved.toISOString(), words(50)));

    const res = await getStats();
    const hourly: number[] = res.body.daily[0].hourly;
    expect(hourly).toHaveLength(24);
    expect(hourly[14]).toBe(50);
    expect(hourly.reduce((a, b) => a + b, 0)).toBe(50);
  });

  it('reports the current length of each book worked on, skipping archived chapters', async () => {
    fake.container('books').seed({ id: 'bk-1', title: 'Book One', owner: USER_A });
    fake.container('chapters').seed(
      { id: 'ch-1', title: 'One', bookId: 'bk-1', createdAt: daysAgo(20), content: words(100), owner: USER_A },
      { id: 'ch-2', title: 'Two', bookId: 'bk-1', createdAt: daysAgo(200), content: words(40), owner: USER_A },
      { id: 'ch-3', title: 'Old', bookId: 'bk-1', archived: true, content: words(999), owner: USER_A },
    );
    fake.container('chapter-versions').seed(version('ch-1', daysAgo(2), words(100)));

    const res = await getStats();
    expect(res.body.byChapter[0].bookId).toBe('bk-1');
    expect(res.body.books).toEqual([
      expect.objectContaining({ bookId: 'bk-1', title: 'Book One', totalWords: 140, chapterCount: 2 }),
    ]);
  });

  it('leaves out books that are deleted or missing', async () => {
    fake.container('books').seed({ id: 'bk-gone', title: 'Gone', deleted: true, owner: USER_A });
    fake.container('chapters').seed(
      { id: 'ch-a', title: 'A', bookId: 'bk-gone', createdAt: daysAgo(20), owner: USER_A },
      { id: 'ch-b', title: 'B', bookId: 'bk-missing', createdAt: daysAgo(20), owner: USER_A },
    );
    fake.container('chapter-versions').seed(
      version('ch-a', daysAgo(2), words(10)),
      version('ch-b', daysAgo(2), words(10)),
    );

    const res = await getStats();
    expect(res.body.books).toEqual([]);
  });
});

describe('GET /api/user-stats/writing/chapter/:chapterId', () => {
  const getHistory = (id: string) =>
    request(app).get(`/api/user-stats/writing/chapter/${id}?tz=UTC`).set('x-test-user', USER_A);

  it('returns added and removed words per day across the whole history, oldest first', async () => {
    fake.container('chapters').seed({ id: 'ch-h', title: 'H', createdAt: daysAgo(800), owner: USER_A });
    fake.container('chapter-versions').seed(
      version('ch-h', daysAgo(2), words(90)),
      version('ch-h', daysAgo(700), words(100)),
      version('ch-h', daysAgo(500), words(130)),
      version('ch-h', daysAgo(1), words(90) + words(5, 'x')),
      version('ch-other', daysAgo(1), words(999)),
    );

    const res = await getHistory('ch-h');
    expect(res.status).toBe(200);
    expect(res.body.daily.map((d: { wordsAdded: number; wordsDeleted: number }) => [d.wordsAdded, d.wordsDeleted]))
      .toEqual([[100, 0], [30, 0], [0, 40], [5, 0]]);
    expect(res.body.daily[0].date).toBe(daysAgo(700).slice(0, 10));
  });

  it('treats the first version of a chapter without createdAt as a baseline only', async () => {
    fake.container('chapters').seed({ id: 'ch-u', title: 'U', owner: USER_A });
    fake.container('chapter-versions').seed(
      version('ch-u', daysAgo(10), words(3000)),
      version('ch-u', daysAgo(9), words(3012)),
    );

    const res = await getHistory('ch-u');
    expect(res.body.daily).toHaveLength(1);
    expect(res.body.daily[0]).toMatchObject({ wordsAdded: 12, wordsDeleted: 0 });
  });

  it("does not return another user's versions or fact-check reports", async () => {
    fake.container('chapters').seed({ id: 'ch-b', title: 'B', createdAt: daysAgo(30), owner: 'someone-else' });
    fake.container('chapter-versions').seed(
      version('ch-b', daysAgo(5), words(50), { owner: 'someone-else' }),
      version('ch-b', daysAgo(4), '', { docType: 'fact-check-report', findings: [] }),
    );

    const res = await getHistory('ch-b');
    expect(res.status).toBe(200);
    expect(res.body.daily).toEqual([]);
  });
});

describe('countSessions', () => {
  it('returns 0 for no saves and 1 for a single save', () => {
    expect(countSessions([])).toBe(0);
    expect(countSessions([1000])).toBe(1);
  });

  it('sorts unsorted times before splitting on the gap', () => {
    const m = 60_000;
    expect(countSessions([100 * m, 0, 10 * m, 130 * m])).toBe(2);
    expect(countSessions([0, SESSION_GAP_MS])).toBe(1);
    expect(countSessions([0, SESSION_GAP_MS + 1])).toBe(2);
  });
});
