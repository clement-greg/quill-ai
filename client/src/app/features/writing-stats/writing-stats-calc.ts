/**
 * Pure calculations behind the Writing Stats page: everything that derives a
 * number from the daily stats the server returns, kept apart from the
 * component so it can be unit tested.
 */

export interface ChapterDayStat {
  chapterId: string;
  title: string;
  thumbnailUrl: string | null;
  wordsAdded: number;
  wordsDeleted: number;
  netWords: number;
}

export interface DailyStats {
  date: string;
  wordsAdded: number;
  wordsDeleted: number;
  /** Writing sessions that day (runs of saves less than 30 minutes apart). */
  sessions?: number;
  /** Words added in each local hour of the day, 0–23. */
  hourly?: number[];
  chapters: ChapterDayStat[];
}

export interface ChapterStats {
  chapterId: string;
  bookId?: string | null;
  title: string;
  thumbnailUrl: string | null;
  wordsAdded: number;
  wordsDeleted: number;
  netWords: number;
  lastSaved: string;
}

export interface BookStats {
  bookId: string;
  title: string;
  thumbnailUrl: string | null;
  /** Current length of the book, over its live chapters. */
  totalWords: number;
  chapterCount: number;
}

export interface BookRow extends BookStats {
  wordsAdded: number;
  wordsDeleted: number;
  netWords: number;
  chaptersWorked: number;
  lastSaved: string;
}

export interface Totals {
  added: number;
  deleted: number;
  net: number;
}

// ── Dates ────────────────────────────────────────────────────────────────────

function parseDate(ds: string): Date {
  const [y, m, d] = ds.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function formatDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addDays(ds: string, n: number): string {
  const d = parseDate(ds);
  d.setDate(d.getDate() + n);
  return formatDate(d);
}

/** Days from start to end, both included. */
export function daysInclusive(start: string, end: string): number {
  return Math.round((parseDate(end).getTime() - parseDate(start).getTime()) / 86_400_000) + 1;
}

/** The period of the same length that ends the day before start. */
export function previousRange(start: string, end: string): [string, string] {
  const len = daysInclusive(start, end);
  const prevEnd = addDays(start, -1);
  return [addDays(prevEnd, -(len - 1)), prevEnd];
}

// ── Totals and comparison ────────────────────────────────────────────────────

export function inRange(daily: DailyStats[], start: string, end: string): DailyStats[] {
  return daily.filter(d => d.date >= start && d.date <= end);
}

export function totals(daily: DailyStats[]): Totals {
  const added = daily.reduce((s, d) => s + d.wordsAdded, 0);
  const deleted = daily.reduce((s, d) => s + d.wordsDeleted, 0);
  return { added, deleted, net: added - deleted };
}

/** Percent change from prev to cur, or null when there is nothing to compare against. */
export function pctChange(cur: number, prev: number): number | null {
  if (prev === 0) return null;
  return Math.round(((cur - prev) / Math.abs(prev)) * 100);
}

// ── Sessions and pace ────────────────────────────────────────────────────────

export interface Pace {
  activeDays: number;
  sessions: number;
  /** Words added per day with any activity. */
  perActiveDay: number | null;
  /** Words added per writing session. */
  perSession: number | null;
}

export function pace(daily: DailyStats[]): Pace {
  const active = daily.filter(d => d.wordsAdded > 0 || d.wordsDeleted > 0);
  const added = active.reduce((s, d) => s + d.wordsAdded, 0);
  // A day with activity but no session count (older server) still counts as one session
  const sessions = active.reduce((s, d) => s + Math.max(d.sessions ?? 1, 1), 0);
  return {
    activeDays: active.length,
    sessions,
    perActiveDay: active.length ? Math.round(added / active.length) : null,
    perSession: sessions ? Math.round(added / sessions) : null,
  };
}

/** Words cut per 100 added, or null when nothing was added. */
export function rewriteRatio(added: number, deleted: number): number | null {
  if (added <= 0) return null;
  return Math.round((deleted / added) * 100);
}

// ── When you write ───────────────────────────────────────────────────────────

export function hourTotals(daily: DailyStats[]): number[] {
  const out = new Array<number>(24).fill(0);
  for (const d of daily) {
    d.hourly?.forEach((n, h) => { if (h < 24) out[h] += n; });
  }
  return out;
}

/** Words added per weekday, Sunday first. */
export function weekdayTotals(daily: DailyStats[]): number[] {
  const out = new Array<number>(7).fill(0);
  for (const d of daily) out[parseDate(d.date).getDay()] += d.wordsAdded;
  return out;
}

/** Index of the largest value, or null when every value is 0. */
export function peakIndex(values: number[]): number | null {
  let best: number | null = null;
  values.forEach((v, i) => {
    if (v > 0 && (best === null || v > values[best])) best = i;
  });
  return best;
}

export function hourLabel(h: number): string {
  const hour = ((h % 24) + 24) % 24;
  const suffix = hour < 12 ? 'AM' : 'PM';
  const n = hour % 12 === 0 ? 12 : hour % 12;
  return `${n} ${suffix}`;
}

/** "9 PM – 10 PM" for the hour starting at h. */
export function hourRangeLabel(h: number): string {
  return `${hourLabel(h)} – ${hourLabel(h + 1)}`;
}

// ── Chapters and books in a range ────────────────────────────────────────────

/** Per-chapter totals over the given days, most recently edited first. */
export function chaptersInRange(daily: DailyStats[], known: ChapterStats[]): ChapterStats[] {
  const bookOf = new Map(known.map(c => [c.chapterId, c.bookId ?? null]));
  const map = new Map<string, ChapterStats>();
  for (const day of daily) {
    for (const c of day.chapters) {
      let row = map.get(c.chapterId);
      if (!row) {
        row = {
          chapterId: c.chapterId,
          bookId: bookOf.get(c.chapterId) ?? null,
          title: c.title,
          thumbnailUrl: c.thumbnailUrl,
          wordsAdded: 0,
          wordsDeleted: 0,
          netWords: 0,
          lastSaved: day.date,
        };
        map.set(c.chapterId, row);
      }
      row.wordsAdded += c.wordsAdded;
      row.wordsDeleted += c.wordsDeleted;
      row.netWords = row.wordsAdded - row.wordsDeleted;
      if (day.date > row.lastSaved) row.lastSaved = day.date;
    }
  }
  return [...map.values()]
    .filter(c => c.wordsAdded > 0 || c.wordsDeleted > 0)
    .sort((a, b) =>
      b.lastSaved.localeCompare(a.lastSaved) ||
      (b.wordsAdded + b.wordsDeleted) - (a.wordsAdded + a.wordsDeleted));
}

/** Books with activity among the given chapters, most recently edited first. */
export function booksInRange(chapters: ChapterStats[], books: BookStats[]): BookRow[] {
  const rows = new Map<string, BookRow>();
  const byId = new Map(books.map(b => [b.bookId, b]));
  for (const c of chapters) {
    const book = c.bookId ? byId.get(c.bookId) : undefined;
    if (!book) continue;
    let row = rows.get(book.bookId);
    if (!row) {
      row = { ...book, wordsAdded: 0, wordsDeleted: 0, netWords: 0, chaptersWorked: 0, lastSaved: c.lastSaved };
      rows.set(book.bookId, row);
    }
    row.wordsAdded += c.wordsAdded;
    row.wordsDeleted += c.wordsDeleted;
    row.netWords = row.wordsAdded - row.wordsDeleted;
    row.chaptersWorked++;
    if (c.lastSaved > row.lastSaved) row.lastSaved = c.lastSaved;
  }
  return [...rows.values()].sort((a, b) =>
    b.lastSaved.localeCompare(a.lastSaved) || b.netWords - a.netWords);
}

// ── Daily goal ───────────────────────────────────────────────────────────────

export interface GoalProgress {
  goal: number;
  todayNet: number;
  /** Today's progress toward the goal, 0–100. */
  todayPct: number;
  /** Days in the range whose net words reached the goal. */
  daysMet: number;
  /** Days in the range (through today at most). */
  days: number;
}

export function goalProgress(
  daily: DailyStats[], goal: number, start: string, end: string, today: string,
): GoalProgress | null {
  if (goal <= 0) return null;
  const todayEntry = daily.find(d => d.date === today);
  const todayNet = todayEntry ? todayEntry.wordsAdded - todayEntry.wordsDeleted : 0;
  const lastDay = end < today ? end : today;
  const days = lastDay >= start ? daysInclusive(start, lastDay) : 0;
  const daysMet = inRange(daily, start, lastDay)
    .filter(d => d.wordsAdded - d.wordsDeleted >= goal).length;
  return {
    goal,
    todayNet,
    todayPct: Math.max(0, Math.min(100, Math.round((todayNet / goal) * 100))),
    daysMet,
    days,
  };
}

// ── Friendly dates ───────────────────────────────────────────────────────────

/**
 * "Today", "Yesterday" or "3 days ago" within the last week; otherwise a short
 * date ("Nov 12"), with the year only when it isn't the current one.
 */
export function friendlyDate(ds: string, today: string, locale?: string): string {
  if (!ds) return '—';
  const ago = daysInclusive(ds, today) - 1;
  if (ago === 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  if (ago > 1 && ago < 7) return `${ago} days ago`;
  const sameYear = ds.slice(0, 4) === today.slice(0, 4);
  return parseDate(ds).toLocaleDateString(locale, {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** The full date, for a tooltip: "Thursday, November 12, 2026". */
export function fullDate(ds: string, locale?: string): string {
  if (!ds) return '';
  return parseDate(ds).toLocaleDateString(locale, {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  });
}

// ── Chapter history ──────────────────────────────────────────────────────────

export interface ChapterDayPoint {
  /** The day, or the first day of a weekly bucket. */
  date: string;
  /** Last day of a weekly bucket; absent for a single day. */
  end?: string;
  added: number;
  deleted: number;
}

/** A chapter's words added and removed on one day, as the chapter history endpoint returns it. */
export interface ChapterHistoryDay {
  date: string;
  wordsAdded: number;
  wordsDeleted: number;
}

export type ChapterHistoryRange = '30' | '90' | '365' | 'all' | 'custom';

/**
 * First and last day to chart for a range. 'all' starts at the chapter's first
 * recorded day (today when it has none); 'custom' uses the given bounds.
 */
export function chapterHistoryBounds(
  range: ChapterHistoryRange, today: string, history: ChapterHistoryDay[], custom?: [string, string],
): [string, string] {
  if (range === 'custom' && custom) return custom;
  if (range === 'all' || range === 'custom') {
    const first = history.reduce<string | null>((min, d) => (min === null || d.date < min ? d.date : min), null);
    return [first && first < today ? first : today, today];
  }
  return [addDays(today, -parseInt(range)), today];
}

/** One point per day from start to end, with zeros on days the chapter wasn't touched. */
export function fillDailySeries(history: ChapterHistoryDay[], start: string, end: string): ChapterDayPoint[] {
  const byDate = new Map<string, ChapterDayPoint>();
  for (const d of history) {
    if (d.date < start || d.date > end) continue;
    const p = byDate.get(d.date) ?? { date: d.date, added: 0, deleted: 0 };
    p.added += d.wordsAdded;
    p.deleted += d.wordsDeleted;
    byDate.set(d.date, p);
  }
  const out: ChapterDayPoint[] = [];
  for (let ds = start; ds <= end; ds = addDays(ds, 1)) {
    out.push(byDate.get(ds) ?? { date: ds, added: 0, deleted: 0 });
  }
  return out;
}

/** True when start is more than two calendar months before end. */
export function spansMoreThanTwoMonths(start: string, end: string): boolean {
  const d = parseDate(end);
  d.setMonth(d.getMonth() - 2);
  return start < formatDate(d);
}

/**
 * Rolls consecutive daily points into Sunday-to-Saturday weeks. The first and
 * last weeks are trimmed to the points given, so each bucket's date and end
 * are days actually covered.
 */
export function groupByWeek(points: ChapterDayPoint[]): ChapterDayPoint[] {
  const out: ChapterDayPoint[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && parseDate(p.date).getDay() !== 0) {
      last.added += p.added;
      last.deleted += p.deleted;
      last.end = p.date;
    } else {
      out.push({ date: p.date, end: p.date, added: p.added, deleted: p.deleted });
    }
  }
  return out;
}
