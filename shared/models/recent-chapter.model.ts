/** A single chapter-visit record. Append-only: one row is inserted per visit or removal. */
export interface ChapterVisit {
  id: string;
  userSub: string;
  chapterId: string;
  chapterTitle: string;
  bookTitle: string;
  seriesTitle: string;
  thumbnailUrl?: string;
  visitedAt: number;
  /**
   * Set on the row inserted when the user removes the chapter from "Continue
   * writing". While it is the chapter's newest row, the chapter is left out.
   */
  removed?: boolean;
}

/** Shape returned to the client for the "Continue writing" list (one per chapter). */
export interface RecentChapter {
  chapterId: string;
  chapterTitle: string;
  bookTitle: string;
  seriesTitle: string;
  thumbnailUrl?: string;
  visitedAt: number;
}
