/** CSS custom highlight name; styled by `::highlight(note-hover)` in styles.css. */
const NOTE_HOVER_HIGHLIGHT = 'note-hover';

interface HighlightRegistry { set(name: string, value: unknown): void; delete(name: string): void }

/** The pieces of text a note is on; editing can split a note's span in two. */
export function noteSpans(root: HTMLElement, noteId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-note-id]'))
    .filter(el => el.getAttribute('data-note-id') === noteId);
}

/**
 * Lights up the text of the hovered note, or nothing for null. Painted with the
 * CSS Custom Highlight API rather than a class, so an edit made while hovering
 * can't save it into the chapter.
 */
export function paintNoteHover(root: HTMLElement | null, noteId: string | null): void {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!css?.highlights || !Highlight) return;
  const ranges = root && noteId ? noteSpans(root, noteId).map(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range;
  }) : [];
  if (ranges.length) css.highlights.set(NOTE_HOVER_HIGHLIGHT, new Highlight(...ranges));
  else css.highlights.delete(NOTE_HOVER_HIGHLIGHT);
}
