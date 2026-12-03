import { EntityPhoto, EntityPhotoFolder } from '@shared/models/entity.model';

/** The folders directly inside `parentId` (`null` = top level), by name. */
export function childFolders(folders: EntityPhotoFolder[], parentId: string | null): EntityPhotoFolder[] {
  return folders
    .filter(f => (f.parentId ?? null) === parentId)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

/** The chain of folders from the top level down to `folderId`, for a breadcrumb. */
export function folderPath(folders: EntityPhotoFolder[], folderId: string | null): EntityPhotoFolder[] {
  const byId = new Map(folders.map(f => [f.id, f]));
  const path: EntityPhotoFolder[] = [];
  const seen = new Set<string>();
  let current = folderId ? byId.get(folderId) : undefined;
  // `seen` guards against a cycle in bad data looping forever.
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return path;
}

/** Every folder, depth-first and indented by depth — for a "Move to folder" list. */
export function flattenFolders(folders: EntityPhotoFolder[]): { folder: EntityPhotoFolder; depth: number }[] {
  const out: { folder: EntityPhotoFolder; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of childFolders(folders, parentId)) {
      if (seen.has(folder.id)) continue;
      seen.add(folder.id);
      out.push({ folder, depth });
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** The photos filed directly in `folderId` (`null` = top level), in gallery order. */
export function photosInFolder<T extends EntityPhoto>(photos: T[], folderId: string | null): T[] {
  return photos.filter(p => (p.folderId ?? null) === folderId);
}

/** How many photos sit in each folder and everything beneath it, keyed by folder id. */
export function folderPhotoCounts(folders: EntityPhotoFolder[], photos: EntityPhoto[]): Map<string, number> {
  const direct = new Map<string, number>();
  for (const p of photos) {
    if (p.folderId) direct.set(p.folderId, (direct.get(p.folderId) ?? 0) + 1);
  }
  const counts = new Map<string, number>();
  const total = (id: string, seen: Set<string>): number => {
    if (counts.has(id)) return counts.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    let sum = direct.get(id) ?? 0;
    for (const child of folders) if (child.parentId === id) sum += total(child.id, seen);
    counts.set(id, sum);
    return sum;
  };
  for (const f of folders) total(f.id, new Set());
  return counts;
}
