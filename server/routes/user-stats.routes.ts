import { Router, Request, Response } from 'express';
import { getContainer } from '../services/cosmos';
import { withOwnerFilter } from '../middleware/owner-guard';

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

function tokenize(html: string): string[] {
  const text = stripHtml(html || '');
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

function toLocalDateStr(isoUtc: string, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(isoUtc));
}

// GET /api/user-stats/writing?days=365&tz=America/New_York
router.get('/writing', async (req: Request, res: Response): Promise<void> => {
  try {
    const days = Math.min(Math.max(parseInt(req.query['days'] as string) || 365, 1), 365);
    const rawTz = req.query['tz'] as string | undefined;
    let tz = 'UTC';
    if (rawTz) {
      try { Intl.DateTimeFormat(undefined, { timeZone: rawTz }); tz = rawTz; } catch { /* invalid, use UTC */ }
    }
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
    const chapterIds = [...byChapter.keys()];

    interface ChapterMeta { title: string; thumbnailUrl: string | null; createdAt?: string }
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
          }>();
          chapterMetaMap.set(id, {
            title: resource?.title?.trim() || 'Untitled Chapter',
            thumbnailUrl: proxyImageUrl(resource?.imageThumbnailUrl ?? resource?.imageUrl),
            createdAt: resource?.createdAt,
          });
        } catch {
          chapterMetaMap.set(id, { title: 'Untitled Chapter', thumbnailUrl: null });
        }
      }),
    );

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
    const dailyMap = new Map<string, DayBucket>();
    const bucket = (date: string): DayBucket => {
      if (!dailyMap.has(date)) dailyMap.set(date, { added: 0, deleted: 0 });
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
      .map(([date, { added, deleted }]) => {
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
        return { date, wordsAdded: added, wordsDeleted: deleted, chapters };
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

    res.json({
      daily,
      byChapter: byChapterStats,
      summary: {
        totalAdded,
        totalDeleted,
        netWords: totalAdded - totalDeleted,
        activeDays,
        totalVersionsSaved: resources.length,
        currentStreak: streak,
      },
    });
  } catch (err) {
    console.error('[user-stats] Error computing writing stats:', err);
    res.status(500).json({ error: 'Failed to compute writing stats' });
  }
});

export default router;
