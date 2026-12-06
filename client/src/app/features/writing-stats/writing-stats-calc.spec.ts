import {
  addDays, booksInRange, chapterHistoryBounds, fillDailySeries, groupByWeek, spansMoreThanTwoMonths, friendlyDate, fullDate, BookStats, chaptersInRange, ChapterStats, DailyStats, daysInclusive,
  goalProgress, hourLabel, hourRangeLabel, hourTotals, inRange, pace, pctChange, peakIndex,
  previousRange, rewriteRatio, totals, weekdayTotals,
} from './writing-stats-calc';

const day = (date: string, added: number, deleted = 0, extra: Partial<DailyStats> = {}): DailyStats => ({
  date, wordsAdded: added, wordsDeleted: deleted, chapters: [], ...extra,
});

const ch = (chapterId: string, added: number, deleted = 0) => ({
  chapterId, title: chapterId.toUpperCase(), thumbnailUrl: null,
  wordsAdded: added, wordsDeleted: deleted, netWords: added - deleted,
});

describe('writing-stats-calc', () => {
  describe('dates', () => {
    it('adds days across month and year boundaries', () => {
      expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
      expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    });

    it('counts days inclusively', () => {
      expect(daysInclusive('2026-11-01', '2026-11-01')).toBe(1);
      expect(daysInclusive('2026-11-01', '2026-11-30')).toBe(30);
    });

    it('previousRange is the same length and ends the day before', () => {
      expect(previousRange('2026-11-04', '2026-12-04')).toEqual(['2026-10-04', '2026-11-03']);
      expect(previousRange('2026-12-04', '2026-12-04')).toEqual(['2026-12-03', '2026-12-03']);
    });
  });

  describe('totals and pctChange', () => {
    it('sums the days in a range', () => {
      const daily = [day('2026-11-01', 100, 10), day('2026-11-05', 50, 5), day('2026-11-10', 999)];
      expect(totals(inRange(daily, '2026-11-01', '2026-11-05'))).toEqual({ added: 150, deleted: 15, net: 135 });
      expect(totals([])).toEqual({ added: 0, deleted: 0, net: 0 });
    });

    it('returns null with nothing to compare, and handles negative baselines', () => {
      expect(pctChange(100, 0)).toBeNull();
      expect(pctChange(118, 100)).toBe(18);
      expect(pctChange(50, 100)).toBe(-50);
      expect(pctChange(-50, -100)).toBe(50);
    });
  });

  describe('pace', () => {
    it('averages words added over active days and sessions', () => {
      const daily = [
        day('2026-11-01', 900, 0, { sessions: 2 }),
        day('2026-11-02', 0),
        day('2026-11-03', 300, 100, { sessions: 1 }),
      ];
      expect(pace(daily)).toEqual({ activeDays: 2, sessions: 3, perActiveDay: 600, perSession: 400 });
    });

    it('counts an active day without session data as one session', () => {
      expect(pace([day('2026-11-01', 500)]).sessions).toBe(1);
    });

    it('returns nulls with no activity', () => {
      expect(pace([])).toEqual({ activeDays: 0, sessions: 0, perActiveDay: null, perSession: null });
    });
  });

  it('rewriteRatio is words cut per 100 added', () => {
    expect(rewriteRatio(4950, 4950)).toBe(100);
    expect(rewriteRatio(20201, 600)).toBe(3);
    expect(rewriteRatio(0, 50)).toBeNull();
  });

  describe('when you write', () => {
    it('sums hourly buckets and skips days without them', () => {
      const h1 = new Array(24).fill(0); h1[9] = 100; h1[21] = 50;
      const h2 = new Array(24).fill(0); h2[21] = 25;
      const out = hourTotals([day('2026-11-01', 150, 0, { hourly: h1 }), day('2026-11-02', 25, 0, { hourly: h2 }), day('2026-11-03', 10)]);
      expect(out[9]).toBe(100);
      expect(out[21]).toBe(75);
      expect(out).toHaveLength(24);
    });

    it('sums words added by weekday, Sunday first', () => {
      // 2026-11-01 is a Sunday, 2026-11-07 a Saturday
      const out = weekdayTotals([day('2026-11-01', 10), day('2026-11-08', 5), day('2026-11-07', 3)]);
      expect(out[0]).toBe(15);
      expect(out[6]).toBe(3);
    });

    it('peakIndex finds the largest value and is null when all zero', () => {
      expect(peakIndex([0, 4, 9, 9])).toBe(2);
      expect(peakIndex([0, 0])).toBeNull();
    });

    it('labels hours on a 12-hour clock', () => {
      expect(hourLabel(0)).toBe('12 AM');
      expect(hourLabel(12)).toBe('12 PM');
      expect(hourLabel(21)).toBe('9 PM');
      expect(hourRangeLabel(23)).toBe('11 PM – 12 AM');
    });
  });

  describe('chaptersInRange', () => {
    it('aggregates only the given days, most recently edited first', () => {
      const daily = [
        day('2026-11-01', 0, 0, { chapters: [ch('a', 100), ch('b', 10)] }),
        day('2026-11-03', 0, 0, { chapters: [ch('a', 20, 5)] }),
        day('2026-11-04', 0, 0, { chapters: [ch('c', 1)] }),
      ];
      const known: ChapterStats[] = [{ ...ch('a', 0), bookId: 'bk', lastSaved: '2026-01-01' }];
      const rows = chaptersInRange(daily, known);
      expect(rows.map(r => r.chapterId)).toEqual(['c', 'a', 'b']);
      expect(rows[1]).toMatchObject({ wordsAdded: 120, wordsDeleted: 5, netWords: 115, lastSaved: '2026-11-03', bookId: 'bk' });
      expect(rows[0].bookId).toBeNull();
    });

    it('drops chapters with no activity', () => {
      expect(chaptersInRange([day('2026-11-01', 0, 0, { chapters: [ch('z', 0)] })], [])).toEqual([]);
    });
  });

  describe('booksInRange', () => {
    const books: BookStats[] = [
      { bookId: 'b1', title: 'One', thumbnailUrl: null, totalWords: 50000, chapterCount: 20 },
      { bookId: 'b2', title: 'Two', thumbnailUrl: null, totalWords: 9000, chapterCount: 4 },
    ];
    const row = (chapterId: string, bookId: string | null, added: number, lastSaved: string): ChapterStats =>
      ({ ...ch(chapterId, added), bookId, lastSaved });

    it('rolls chapters up into their books, skipping unknown books', () => {
      const out = booksInRange([
        row('a', 'b1', 100, '2026-11-01'),
        row('b', 'b1', 50, '2026-11-05'),
        row('c', 'b2', 10, '2026-11-03'),
        row('d', 'missing', 999, '2026-11-09'),
        row('e', null, 999, '2026-11-09'),
      ], books);
      expect(out.map(b => b.bookId)).toEqual(['b1', 'b2']);
      expect(out[0]).toMatchObject({ netWords: 150, chaptersWorked: 2, lastSaved: '2026-11-05', totalWords: 50000 });
    });
  });

  describe('goalProgress', () => {
    const daily = [day('2026-12-01', 1200), day('2026-12-02', 300), day('2026-12-04', 600, 100)];

    it('is null without a goal', () => {
      expect(goalProgress(daily, 0, '2026-12-01', '2026-12-04', '2026-12-04')).toBeNull();
    });

    it("reports today's net and the days the goal was met", () => {
      expect(goalProgress(daily, 1000, '2026-12-01', '2026-12-04', '2026-12-04')).toEqual({
        goal: 1000, todayNet: 500, todayPct: 50, daysMet: 1, days: 4,
      });
    });

    it('caps progress at 100 and floors it at 0', () => {
      expect(goalProgress(daily, 250, '2026-12-01', '2026-12-04', '2026-12-04')!.todayPct).toBe(100);
      expect(goalProgress([day('2026-12-04', 0, 50)], 250, '2026-12-01', '2026-12-04', '2026-12-04')!.todayPct).toBe(0);
    });

    it('counts days only through today', () => {
      expect(goalProgress(daily, 1000, '2026-12-01', '2026-12-31', '2026-12-04')!.days).toBe(4);
    });
  });

  describe('friendlyDate', () => {
    const today = '2026-12-04';

    it('uses relative words within the last week', () => {
      expect(friendlyDate('2026-12-04', today, 'en-US')).toBe('Today');
      expect(friendlyDate('2026-12-03', today, 'en-US')).toBe('Yesterday');
      expect(friendlyDate('2026-12-01', today, 'en-US')).toBe('3 days ago');
      expect(friendlyDate('2026-11-28', today, 'en-US')).toBe('6 days ago');
    });

    it('switches to a short date from a week ago, across month boundaries', () => {
      expect(friendlyDate('2026-11-27', today, 'en-US')).toBe('Nov 27');
      expect(friendlyDate('2026-07-10', today, 'en-US')).toBe('Jul 10');
    });

    it('adds the year for an earlier year', () => {
      expect(friendlyDate('2025-12-30', today, 'en-US')).toBe('Dec 30, 2025');
      expect(friendlyDate('2026-12-31', '2027-01-01', 'en-US')).toBe('Yesterday');
    });

    it('shows a short date for a future day and a dash for no date', () => {
      expect(friendlyDate('2026-12-05', today, 'en-US')).toBe('Dec 5');
      expect(friendlyDate('', today, 'en-US')).toBe('—');
    });

    it('fullDate spells the date out for tooltips', () => {
      expect(fullDate('2026-11-12', 'en-US')).toBe('Thursday, November 12, 2026');
      expect(fullDate('')).toBe('');
    });
  });

  describe('chapter history', () => {
    const history = [
      { date: '2025-06-10', wordsAdded: 500, wordsDeleted: 0 },
      { date: '2026-11-01', wordsAdded: 100, wordsDeleted: 10 },
      { date: '2026-11-03', wordsAdded: 20, wordsDeleted: 5 },
    ];

    it('fills every day in range with zeros where nothing happened', () => {
      expect(fillDailySeries(history, '2026-11-01', '2026-11-04')).toEqual([
        { date: '2026-11-01', added: 100, deleted: 10 },
        { date: '2026-11-02', added: 0, deleted: 0 },
        { date: '2026-11-03', added: 20, deleted: 5 },
        { date: '2026-11-04', added: 0, deleted: 0 },
      ]);
    });

    it('counts preset ranges back from today like the page does', () => {
      expect(chapterHistoryBounds('30', '2026-12-05', history)).toEqual(['2026-11-05', '2026-12-05']);
      expect(chapterHistoryBounds('365', '2026-12-05', history)).toEqual(['2025-12-05', '2026-12-05']);
    });

    it('starts all time at the first recorded day, or today with no history', () => {
      expect(chapterHistoryBounds('all', '2026-12-05', history)).toEqual(['2025-06-10', '2026-12-05']);
      expect(chapterHistoryBounds('all', '2026-12-05', [])).toEqual(['2026-12-05', '2026-12-05']);
    });

    it('detects spans longer than two calendar months', () => {
      expect(spansMoreThanTwoMonths('2026-10-05', '2026-12-05')).toBe(false);
      expect(spansMoreThanTwoMonths('2026-10-04', '2026-12-05')).toBe(true);
      expect(spansMoreThanTwoMonths('2026-12-05', '2026-12-05')).toBe(false);
    });

    it('groups days into Sunday-to-Saturday weeks, trimming the ends', () => {
      // 2026-11-04 is a Wednesday; 2026-11-08 and 2026-11-15 are Sundays.
      const days = fillDailySeries([
        { date: '2026-11-04', wordsAdded: 10, wordsDeleted: 1 },
        { date: '2026-11-07', wordsAdded: 5, wordsDeleted: 0 },
        { date: '2026-11-08', wordsAdded: 7, wordsDeleted: 2 },
        { date: '2026-11-16', wordsAdded: 3, wordsDeleted: 3 },
      ], '2026-11-04', '2026-11-16');
      expect(groupByWeek(days)).toEqual([
        { date: '2026-11-04', end: '2026-11-07', added: 15, deleted: 1 },
        { date: '2026-11-08', end: '2026-11-14', added: 7, deleted: 2 },
        { date: '2026-11-15', end: '2026-11-16', added: 3, deleted: 3 },
      ]);
      expect(groupByWeek([])).toEqual([]);
    });

    it('uses the custom bounds when given', () => {
      expect(chapterHistoryBounds('custom', '2026-12-05', history, ['2026-10-01', '2026-10-31']))
        .toEqual(['2026-10-01', '2026-10-31']);
    });
  });
});
