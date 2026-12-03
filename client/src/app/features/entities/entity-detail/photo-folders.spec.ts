import { EntityPhoto, EntityPhotoFolder } from '@shared/models/entity.model';
import { childFolders, flattenFolders, folderPath, folderPhotoCounts, photosInFolder } from './photo-folders';

const folders: EntityPhotoFolder[] = [
  { id: 'trips', name: 'Trips' },
  { id: 'ys', name: 'Yellowstone', parentId: 'trips' },
  { id: 'beach', name: 'beach', parentId: 'trips' },
  { id: 'fam', name: 'Family' },
];

const photo = (url: string, folderId?: string): EntityPhoto => ({ url, thumbnailUrl: url, ...(folderId ? { folderId } : {}) });

describe('photo folders', () => {
  it('lists the folders directly inside a parent, sorted by name ignoring case', () => {
    expect(childFolders(folders, null).map(f => f.id)).toEqual(['fam', 'trips']);
    expect(childFolders(folders, 'trips').map(f => f.id)).toEqual(['beach', 'ys']);
    expect(childFolders(folders, 'fam')).toEqual([]);
  });

  it('builds the breadcrumb path from the top level down', () => {
    expect(folderPath(folders, 'ys').map(f => f.id)).toEqual(['trips', 'ys']);
    expect(folderPath(folders, null)).toEqual([]);
    expect(folderPath(folders, 'missing')).toEqual([]);
  });

  it('survives a parent cycle in bad data', () => {
    const cyclic: EntityPhotoFolder[] = [
      { id: 'a', name: 'A', parentId: 'b' },
      { id: 'b', name: 'B', parentId: 'a' },
    ];
    expect(folderPath(cyclic, 'a').map(f => f.id)).toEqual(['b', 'a']);
    expect(folderPhotoCounts(cyclic, [photo('1', 'a')]).get('a')).toBe(1);
  });

  it('flattens the tree depth-first with depths', () => {
    expect(flattenFolders(folders).map(({ folder, depth }) => `${depth}:${folder.id}`))
      .toEqual(['0:fam', '0:trips', '1:beach', '1:ys']);
  });

  it('filters photos to one folder, with null meaning the top level', () => {
    const photos = [photo('a'), photo('b', 'trips'), photo('c', 'ys')];
    expect(photosInFolder(photos, null).map(p => p.url)).toEqual(['a']);
    expect(photosInFolder(photos, 'trips').map(p => p.url)).toEqual(['b']);
  });

  it('counts photos in a folder including its subfolders', () => {
    const counts = folderPhotoCounts(folders, [photo('a'), photo('b', 'trips'), photo('c', 'ys'), photo('d', 'ys')]);
    expect(counts.get('trips')).toBe(3);
    expect(counts.get('ys')).toBe(2);
    expect(counts.get('fam')).toBe(0);
  });
});
