import { isGalleryMediaFile } from '@app/core/utils/gallery-media';

/**
 * Still images from a file list — chapter photos are reference pictures, so
 * video is left out. Builds on the gallery's test, which also accepts a file
 * iOS hands over with no MIME type but a photo extension.
 */
export function chapterPhotoFiles(files: Iterable<File> | ArrayLike<File> | null | undefined): File[] {
  return Array.from(files ?? []).filter(f => isGalleryMediaFile(f) && !f.type.startsWith('video/') && !isVideoName(f.name));
}

function isVideoName(name: string): boolean {
  return /\.(mp4|m4v|mov|webm|ogv)$/i.test(name);
}

/**
 * Whether a key or paste event came from somewhere that takes text — the
 * chapter editor, a note field — and so is not meant for the photo panel.
 */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') != null;
}
