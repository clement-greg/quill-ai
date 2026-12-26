import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { getContainer } from '../services/cosmos';
import { ChapterVisit, RecentChapter } from '../../shared/models/recent-chapter.model';

const router = Router();
const MAX_ITEMS = 20;
// How many recent visits to scan when collapsing to distinct chapters. Bounds
// the query cost while staying well above MAX_ITEMS so revisits never hide an
// older distinct chapter that still belongs in the list.
const SCAN_LIMIT = 100;

// GET /api/recent-chapters — the most recent MAX_ITEMS distinct chapters.
router.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const container = getContainer('chapter-visits');
    const { resources: visits } = await container.items
      .query<ChapterVisit>({
        query:
          'SELECT TOP @limit * FROM c WHERE c.userSub = @sub AND (NOT IS_DEFINED(c.removed) OR c.removed = false) ORDER BY c.visitedAt DESC',
        parameters: [
          { name: '@sub', value: user.sub },
          { name: '@limit', value: SCAN_LIMIT },
        ],
      })
      .fetchAll();
    if (visits.length === 0) {
      res.json([]);
      return;
    }

    // Removals are read separately so they never use up the scan limit, which
    // would push older chapters off the list. Only those at least as new as the
    // oldest scanned visit can hide anything.
    const { resources: removals } = await container.items
      .query<ChapterVisit>({
        query:
          'SELECT * FROM c WHERE c.userSub = @sub AND c.removed = true AND c.visitedAt >= @oldest',
        parameters: [
          { name: '@sub', value: user.sub },
          { name: '@oldest', value: visits[visits.length - 1].visitedAt },
        ],
      })
      .fetchAll();
    const removedAt = new Map<string, number>();
    for (const r of removals) {
      removedAt.set(r.chapterId, Math.max(r.visitedAt, removedAt.get(r.chapterId) ?? 0));
    }

    const seen = new Set<string>();
    const recent: RecentChapter[] = [];
    for (const v of visits) {
      if (seen.has(v.chapterId)) continue;
      seen.add(v.chapterId);
      // Removed since its last visit: hidden until the chapter is visited again.
      if ((removedAt.get(v.chapterId) ?? 0) >= v.visitedAt) continue;
      recent.push({
        chapterId: v.chapterId,
        chapterTitle: v.chapterTitle,
        bookTitle: v.bookTitle,
        seriesTitle: v.seriesTitle,
        thumbnailUrl: v.thumbnailUrl,
        visitedAt: v.visitedAt,
      });
      if (recent.length >= MAX_ITEMS) break;
    }

    res.json(recent);
  } catch (err) {
    console.error('[recent-chapters] GET error:', err);
    res.status(500).json({ error: 'Failed to load recent chapters' });
  }
});

// POST /api/recent-chapters — record a chapter visit as a new, immutable row.
// Insert-only: never updates or deletes. History therefore cannot be clobbered
// by a stale client.
router.post('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const user = req.user!;
    const entry = req.body as Partial<ChapterVisit>;
    if (!entry?.chapterId) {
      res.status(400).json({ error: 'chapterId is required' });
      return;
    }

    const visit: ChapterVisit = {
      id: randomUUID(),
      userSub: user.sub,
      chapterId: entry.chapterId,
      chapterTitle: entry.chapterTitle ?? 'Chapter',
      bookTitle: entry.bookTitle ?? '',
      seriesTitle: entry.seriesTitle ?? '',
      thumbnailUrl: entry.thumbnailUrl,
      visitedAt: Date.now(),
    };

    await getContainer('chapter-visits').items.create(visit);
    res.status(201).json(visit);
  } catch (err) {
    console.error('[recent-chapters] POST error:', err);
    res.status(500).json({ error: 'Failed to record chapter visit' });
  }
});

// DELETE /api/recent-chapters/:chapterId — take a chapter off the list. Inserts
// a removal row rather than deleting visits, so the log stays append-only.
router.delete('/:chapterId', async (req: Request<{ chapterId: string }>, res: Response): Promise<void> => {
  try {
    const removal: ChapterVisit = {
      id: randomUUID(),
      userSub: req.user!.sub,
      chapterId: req.params.chapterId,
      chapterTitle: '',
      bookTitle: '',
      seriesTitle: '',
      visitedAt: Date.now(),
      removed: true,
    };

    await getContainer('chapter-visits').items.create(removal);
    res.status(204).end();
  } catch (err) {
    console.error('[recent-chapters] DELETE error:', err);
    res.status(500).json({ error: 'Failed to remove recent chapter' });
  }
});

export default router;
