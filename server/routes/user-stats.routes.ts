import { Router, Request, Response } from 'express';
import { getContainer } from '../services/cosmos';
import { withOwnerFilter } from '../middleware/owner-guard';
import { stripCommentedText } from '../../shared/models/commented-text';

const router = Router();

/** Version snapshots share their container with fact-check reports; see cosmos.ts. */
const VERSION_DOC_TYPE = 'version';

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The words that count. Commented-out text doesn't, so commenting out saved
 *  words shows up in a diff as removing them. */
function tokenize(html: string): string[] {
  const text = stripHtml(stripCommentedText(html));
  return text ? text.split(/\s+/) : [];
}

/**
 * Multiset (bag-of-words) diff: counts how many times each word appears in
 * prev vs curr. Words appearing more in curr → added; fewer → deleted.
 * O(n) time and space, no external dependencies.
 */
function wordDiff(prevTokens: string[], currTokens: string[]): { added: number; removed: number } {
  const counts = new Map<string, number>();
  for (const w of prevTokens) counts.set(w, (counts.get(w) ?? 0) - 1);
  for (const w of currTokens) counts.set(w, (counts.get(w) ?? 0) + 1);
  let added = 0, removed = 0;
  for (const delta of counts.values()) {
    if (delta > 0) added += delta;
    else if (delta < 0) removed += -delta;
  }
  return { added, removed };
}

/** Saves further apart than this start a new writing session. */
export const SESSION_GAP_MS = 30 * 60 * 1000;

/** Counts writing sessions in a list of save times: runs of saves less than SESSION_GAP_MS apart. */
export function countSessions(times: number[]): number {
  if (!times.length) return 0;
  const sorted = [...times].sort((a, b) => a - b);
  let sessions = 1;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > SESSION_GAP_MS) sessions++;
  }
  return sessions;
}

function resolveTz(rawTz: string | undefined): string {
  if (!rawTz) return 'UTC';
  try { Intl.DateTimeFormat(undefined, { timeZone: rawTz }); return rawTz; } catch { return 'UTC'; }
}

function toLocalHour(isoUtc: string, tz: string): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' })
    .format(new Date(isoUtc));
  return parseInt(h, 10) % 24;
}

function toLocalDateStr(isoUtc: string, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(isoUtc));
}

/** Parses a comma-separated `bookIds` query value; null when absent (no filter). */
export function parseBookIds(raw: unknown): Set<string> | null {
  if (typeof raw !== 'string') return null;
  return new Set(raw.split(',').map(s => s.trim()).filter(Boolean));
}

// GET /api/user-stats/writing?days=365&tz=America/New_York[&bookIds=a,b]
// With bookIds, only chapters in those books count toward any stat.
router.get('/writing', async (req: Request, res: Response): Promise<void> => {
  try {
    const days = Math.min(Math.max(parseInt(req.query['days'] as string) || 365, 1), 365);
    const tz = resolveTz(req.query['tz'] as string | undefined);
    const bookFilter = parseBookIds(req.query['bookIds']);
    const since = new Date();
    since.setDate(since.getDate() - days);
    const sinceIso = since.toISOString();

    const versionsContainer = getContainer('chapter-versions');

    // Cross-partition query. ORDER BY omitted to avoid needing a composite index.
    // The container also holds fact-check reports, so filter on docType.
    const { resources } = await versionsContainer.items
      .query(withOwnerFilter(req, {
        query:
          'SELECT c.chapterId, c.savedAt, c.content FROM c WHERE c.savedAt >= @since ' +
          'AND (NOT IS_DEFINED(c.docType) OR c.docType = @docType)',
        parameters: [
          { name: '@since', value: sinceIso },
          { name: '@docType', value: VERSION_DOC_TYPE },
        ],
      }))
      .fetchAll();

    // Sort by chapter then time so diffs are computed in the right order
    resources.sort((a: any, b: any) => {
      const cmp = (a.chapterId as string).localeCompare(b.chapterId);
      return cmp !== 0 ? cmp : (a.savedAt as string).localeCompare(b.savedAt);
    });

    // Group versions by chapter
    const byChapter = new Map<string, { savedAt: string; content: string }[]>();
    for (const v of resources) {
      if (!byChapter.has(v.chapterId)) byChapter.set(v.chapterId, []);
      byChapter.get(v.chapterId)!.push(v);
    }

    function proxyImageUrl(azureUrl: string | undefined): string | null {
      if (!azureUrl) return null;
      const filename = azureUrl.split('/').pop();
      return filename ? `/api/image/${filename}` : null;
    }

    // Fetch chapter metadata in parallel (chapters partition key = /id → efficient point reads)
    const chaptersContainer = getContainer('chapters');
    let chapterIds = [...byChapter.keys()];

    interface ChapterMeta { title: string; thumbnailUrl: string | null; createdAt?: string; bookId?: string }
    const chapterMetaMap = new Map<string, ChapterMeta>();

    // The last version saved before the window, per chapter: what the first
    // in-window version is diffed against. null when the chapter has none.
    const baselineMap = new Map<string, string | null>();

    await Promise.all(
      chapterIds.map(async (id) => {
        try {
          const { resource } = await chaptersContainer.item(id, id).read<{
            id: string;
            title?: string;
            imageThumbnailUrl?: string;
            imageUrl?: string;
            createdAt?: string;
            bookId?: string;
          }>();
          chapterMetaMap.set(id, {
            title: resource?.title?.trim() || 'Untitled Chapter',
            thumbnailUrl: proxyImageUrl(resource?.imageThumbnailUrl ?? resource?.imageUrl),
            createdAt: resource?.createdAt,
            bookId: resource?.bookId,
          });
        } catch {
          chapterMetaMap.set(id, { title: 'Untitled Chapter', thumbnailUrl: null });
        }
      }),
    );

    // Book filter: drop chapters outside the chosen books before any counting.
    let versionsSaved = resources.length;
    if (bookFilter) {
      chapterIds = chapterIds.filter(id => {
        const bookId = chapterMetaMap.get(id)?.bookId;
        return !!bookId && bookFilter.has(bookId);
      });
      const kept = new Set(chapterIds);
      for (const id of [...byChapter.keys()]) if (!kept.has(id)) byChapter.delete(id);
      versionsSaved = chapterIds.reduce((n, id) => n + byChapter.get(id)!.length, 0);
    }

    await Promise.all(
      chapterIds.map(async (id) => {
        const { resources: prior } = await versionsContainer.items
          .query(withOwnerFilter(req, {
            query:
              'SELECT TOP 1 c.content FROM c WHERE c.chapterId = @chapterId AND c.savedAt < @since ' +
              'AND (NOT IS_DEFINED(c.docType) OR c.docType = @docType) ORDER BY c.savedAt DESC',
            parameters: [
              { name: '@chapterId', value: id },
              { name: '@since', value: sinceIso },
              { name: '@docType', value: VERSION_DOC_TYPE },
            ],
          }), { partitionKey: id })
          .fetchAll();
        baselineMap.set(id, prior.length > 0 ? (prior[0].content ?? '') : null);
      }),
    );

    interface DayBucket { added: number; deleted: number }
    interface DayTotals extends DayBucket { hourly: number[]; saveTimes: number[] }
    const dailyMap = new Map<string, DayTotals>();
    const bucket = (date: string): DayTotals => {
      if (!dailyMap.has(date)) {
        dailyMap.set(date, { added: 0, deleted: 0, hourly: new Array(24).fill(0), saveTimes: [] });
      }
      return dailyMap.get(date)!;
    };

    // Per-day, per-chapter breakdown: date → chapterId → words added/deleted that day
    const dailyChapterMap = new Map<string, Map<string, DayBucket>>();
    const chapterBucket = (date: string, chapterId: string): DayBucket => {
      let cm = dailyChapterMap.get(date);
      if (!cm) { cm = new Map(); dailyChapterMap.set(date, cm); }
      let cb = cm.get(chapterId);
      if (!cb) { cb = { added: 0, deleted: 0 }; cm.set(chapterId, cb); }
      return cb;
    };

    // Per-chapter totals accumulated alongside per-day totals
    interface ChapterTotals { added: number; deleted: number; lastSaved: string }
    const chapterTotals = new Map<string, ChapterTotals>();

    for (const [chapterId, versions] of byChapter.entries()) {
      const baseline = baselineMap.get(chapterId) ?? null;
      const createdAt = chapterMetaMap.get(chapterId)?.createdAt;
      // With no earlier version to compare against, a chapter that already
      // existed before the window (or predates createdAt tracking) has unknown
      // prior content. Its first in-window version only establishes the
      // baseline; counting it against an empty string would report the whole
      // chapter as words written that day.
      const firstIsBaselineOnly = baseline === null && (!createdAt || createdAt < sinceIso);

      let prevTokens: string[] = baseline === null ? [] : tokenize(baseline);
      let chapAdded = 0, chapDeleted = 0, lastSaved = '';
      versions.forEach((version, i) => {
        const currTokens = tokenize(version.content);
        if (!(i === 0 && firstIsBaselineOnly)) {
          const { added, removed } = wordDiff(prevTokens, currTokens);
          const date = toLocalDateStr(version.savedAt, tz);
          const b = bucket(date);
          b.added += added;
          b.deleted += removed;
          b.hourly[toLocalHour(version.savedAt, tz)] += added;
          if (added > 0 || removed > 0) b.saveTimes.push(Date.parse(version.savedAt));
          const cb = chapterBucket(date, chapterId);
          cb.added += added;
          cb.deleted += removed;
          chapAdded += added;
          chapDeleted += removed;
          lastSaved = date;
        }
        prevTokens = currTokens;
      });
      chapterTotals.set(chapterId, { added: chapAdded, deleted: chapDeleted, lastSaved });
    }

    const metaFor = (id: string): ChapterMeta =>
      chapterMetaMap.get(id) ?? { title: 'Untitled Chapter', thumbnailUrl: null };

    // Daily totals, each carrying a per-chapter breakdown of that day's activity
    const daily = Array.from(dailyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, { added, deleted, hourly, saveTimes }]) => {
        const cm = dailyChapterMap.get(date);
        const chapters = cm
          ? Array.from(cm.entries())
              .map(([id, b]) => {
                const meta = metaFor(id);
                return {
                  chapterId: id,
                  title: meta.title,
                  thumbnailUrl: meta.thumbnailUrl,
                  wordsAdded: b.added,
                  wordsDeleted: b.deleted,
                  netWords: b.added - b.deleted,
                };
              })
              .filter(c => c.wordsAdded > 0 || c.wordsDeleted > 0)
              .sort((a, b) => (b.wordsAdded + b.wordsDeleted) - (a.wordsAdded + a.wordsDeleted))
          : [];
        return { date, wordsAdded: added, wordsDeleted: deleted, sessions: countSessions(saveTimes), hourly, chapters };
      });

    const totalAdded   = daily.reduce((s, d) => s + d.wordsAdded, 0);
    const totalDeleted = daily.reduce((s, d) => s + d.wordsDeleted, 0);
    const activeDays   = daily.filter(d => d.wordsAdded > 0 || d.wordsDeleted > 0).length;

    // Streak: consecutive active days up to and including today
    const dateSet = new Set(daily.map(d => d.date));
    const today = new Date();
    const todayStr = toLocalDateStr(today.toISOString(), tz);
    let streak = 0;
    const startOffset = dateSet.has(todayStr) ? 0 : 1;
    for (let i = startOffset; i < days; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const ds = toLocalDateStr(d.toISOString(), tz);
      if (dateSet.has(ds)) streak++;
      else break;
    }

    const byChapterStats = chapterIds
      .map(id => {
        const { added, deleted, lastSaved } = chapterTotals.get(id)!;
        const meta = metaFor(id);
        return {
          chapterId: id,
          bookId: meta.bookId ?? null,
          title: meta.title,
          thumbnailUrl: meta.thumbnailUrl,
          wordsAdded: added,
          wordsDeleted: deleted,
          netWords: added - deleted,
          lastSaved,
        };
      })
      // Drop chapters with no activity in this window
      .filter(ch => ch.wordsAdded > 0 || ch.wordsDeleted > 0)
      // Most recently edited first; ties broken by the most activity
      .sort((a, b) =>
        b.lastSaved.localeCompare(a.lastSaved) ||
        (b.wordsAdded + b.wordsDeleted) - (a.wordsAdded + a.wordsDeleted));

    // Current length of every book a chapter was worked on in, counted over
    // its live (non-archived) chapters.
    const bookIds = [...new Set(byChapterStats.map(c => c.bookId).filter((id): id is string => !!id))];
    const booksContainer = getContainer('books');
    const books = (await Promise.all(bookIds.map(async (bookId) => {
      let title = 'Untitled Book';
      let thumbnailUrl: string | null = null;
      try {
        const { resource } = await booksContainer.item(bookId, bookId).read<{
          title?: string; thumnailUrl?: string; deleted?: boolean;
        }>();
        if (!resource || resource.deleted) return null;
        title = resource.title?.trim() || title;
        thumbnailUrl = proxyImageUrl(resource.thumnailUrl);
      } catch {
        return null;
      }
      const { resources: bookChapters } = await chaptersContainer.items
        .query(withOwnerFilter(req, {
          query:
            'SELECT c.content FROM c WHERE c.bookId = @bookId ' +
            'AND (NOT IS_DEFINED(c.archived) OR c.archived = false)',
          parameters: [{ name: '@bookId', value: bookId }],
        }))
        .fetchAll();
      const totalWords = bookChapters.reduce((sum: number, c: { content?: string }) => sum + tokenize(c.content ?? '').length, 0);
      return { bookId, title, thumbnailUrl, totalWords, chapterCount: bookChapters.length };
    }))).filter((b): b is NonNullable<typeof b> => b !== null);

    res.json({
      daily,
      byChapter: byChapterStats,
      books,
      summary: {
        totalAdded,
        totalDeleted,
        netWords: totalAdded - totalDeleted,
        activeDays,
        totalVersionsSaved: versionsSaved,
        currentStreak: streak,
      },
    });
  } catch (err) {
    console.error('[user-stats] Error computing writing stats:', err);
    res.status(500).json({ error: 'Failed to compute writing stats' });
  }
});

// GET /api/user-stats/writing/chapter/:chapterId?tz=America/New_York
// Words added and removed per local day over a chapter's whole version history.
router.get('/writing/chapter/:chapterId', async (req: Request, res: Response): Promise<void> => {
  try {
    const chapterId = req.params['chapterId'] as string;
    const tz = resolveTz(req.query['tz'] as string | undefined);

    const { resources } = await getContainer('chapter-versions').items
      .query(withOwnerFilter(req, {
        query:
          'SELECT c.savedAt, c.content FROM c WHERE c.chapterId = @chapterId ' +
          'AND (NOT IS_DEFINED(c.docType) OR c.docType = @docType)',
        parameters: [
          { name: '@chapterId', value: chapterId },
          { name: '@docType', value: VERSION_DOC_TYPE },
        ],
      }), { partitionKey: chapterId })
      .fetchAll();
    const versions = (resources as { savedAt: string; content: string }[])
      .sort((a, b) => a.savedAt.localeCompare(b.savedAt));

    let createdAt: string | undefined;
    if (versions.length) {
      try {
        const { resource } = await getContainer('chapters').item(chapterId, chapterId).read<{ createdAt?: string }>();
        createdAt = resource?.createdAt;
      } catch { /* missing chapter: treat as untracked */ }
    }

    // Same rule as /writing with the window opened all the way back: a chapter
    // without createdAt predates tracking, so its first version is only a baseline.
    const firstIsBaselineOnly = !createdAt;
    const byDate = new Map<string, { added: number; deleted: number }>();
    let prevTokens: string[] = [];
    versions.forEach((version, i) => {
      const currTokens = tokenize(version.content);
      if (!(i === 0 && firstIsBaselineOnly)) {
        const { added, removed } = wordDiff(prevTokens, currTokens);
        if (added > 0 || removed > 0) {
          const date = toLocalDateStr(version.savedAt, tz);
          const b = byDate.get(date) ?? { added: 0, deleted: 0 };
          b.added += added;
          b.deleted += removed;
          byDate.set(date, b);
        }
      }
      prevTokens = currTokens;
    });

    const daily = [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, b]) => ({ date, wordsAdded: b.added, wordsDeleted: b.deleted }));
    res.json({ chapterId, daily });
  } catch (err) {
    console.error('[user-stats] Error computing chapter history:', err);
    res.status(500).json({ error: 'Failed to compute chapter history' });
  }
});

export default router;
