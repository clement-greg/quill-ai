import { getContainer } from './cosmos';
import { reindexChapterChunks } from './chapter-chunks';
import { refreshChapterSummary } from './chapter-summary';
import { Book } from '../../shared/models/book.model';
import { BookNote } from '../../shared/models/book-note.model';
import { Chapter } from '../../shared/models/chapter.model';
import { Entity } from '../../shared/models/entity.model';
import { syncEntityReferences } from '../../shared/models/entity-names';

const MAX_ATTEMPTS = 4;

type Stored<T> = T & { _etag?: string };

/**
 * Rewrites one document's references, guarding against a save landing between
 * the read and the write. Returns the stored document, or null if unchanged.
 *
 * `modifiedAt` is deliberately left alone: the editor discards an unsaved local
 * draft older than it, and a rename must not cost the author their edits.
 */
async function rewrite<T extends { id: string; content?: string }>(
  containerName: string,
  doc: Stored<T>,
  previous: Entity,
  entity: Entity,
): Promise<T | null> {
  const item = getContainer(containerName).item(doc.id, doc.id);
  let current: Stored<T> | undefined = doc;
  for (let attempt = 1; current; attempt++) {
    const content = syncEntityReferences(current.content ?? '', [entity], [previous]);
    if (content === (current.content ?? '')) return null;
    try {
      const { resource } = await item.replace(
        { ...current, content },
        current._etag ? { accessCondition: { type: 'IfMatch', condition: current._etag } } : undefined,
      );
      return (resource as unknown as T) ?? null;
    } catch (err) {
      if ((err as { code?: number }).code !== 412 || attempt >= MAX_ATTEMPTS) throw err;
      current = (await item.read()).resource as Stored<T> | undefined;
    }
  }
  return null;
}

/**
 * Carries an entity's current names into the text of every chapter and book
 * note in its series. Cheap when nothing is out of date, so it runs on every
 * entity save and also repairs text an earlier rename missed. Returns the
 * chapters that changed.
 */
export async function updateEntityReferences(previous: Entity, entity: Entity): Promise<Chapter[]> {
  const owner = entity.owner;
  if (!entity.seriesId || !owner) return [];
  // Archived books and chapters are included, so restoring one doesn't bring the old name back.
  const { resources: books } = await getContainer('books').items
    .query<Book>({
      query: 'SELECT c.id FROM c WHERE c.seriesId = @seriesId AND c.owner = @owner',
      parameters: [{ name: '@seriesId', value: entity.seriesId }, { name: '@owner', value: owner }],
    })
    .fetchAll();
  if (books.length === 0) return [];

  const bookIds = books.map((b, i) => ({ name: `@bookId${i}`, value: b.id }));
  const mentioning = {
    query:
      `SELECT * FROM c WHERE c.bookId IN (${bookIds.map(p => p.name).join(', ')}) ` +
      'AND c.owner = @owner AND CONTAINS(c.content, @entityId)',
    parameters: [...bookIds, { name: '@owner', value: owner }, { name: '@entityId', value: entity.id }],
  };
  const [{ resources: chapters }, { resources: notes }] = await Promise.all([
    getContainer('chapters').items.query<Chapter>(mentioning).fetchAll(),
    getContainer('book-notes').items.query<BookNote>(mentioning).fetchAll(),
  ]);

  // One failed document must not stop the others from being renamed.
  const changed: Chapter[] = [];
  for (const chapter of chapters) {
    try {
      const saved = await rewrite('chapters', chapter, previous, entity);
      if (saved) changed.push(saved);
    } catch (err) {
      console.error(`Failed to update references to entity ${entity.id} in chapter ${chapter.id}:`, err);
    }
  }
  for (const note of notes) {
    try {
      await rewrite('book-notes', note, previous, entity);
    } catch (err) {
      console.error(`Failed to update references to entity ${entity.id} in note ${note.id}:`, err);
    }
  }
  return changed;
}

/** Refreshes the search index and summaries of renamed chapters, one at a time. Never throws. */
export async function refreshRenamedChapters(chapters: Chapter[]): Promise<void> {
  for (const chapter of chapters) {
    await reindexChapterChunks(chapter);
    await refreshChapterSummary(chapter);
  }
}
