import { chapterPhotoFiles, isTextEntryTarget } from './chapter-photo-files';

const file = (name: string, type: string) => new File(['x'], name, { type });

describe('chapterPhotoFiles', () => {
  it('keeps images and drops video and other files', () => {
    const picked = [
      file('a.png', 'image/png'),
      file('b.mp4', 'video/mp4'),
      file('c.txt', 'text/plain'),
      file('d.HEIC', ''),
      file('e.mov', ''),
    ];
    expect(chapterPhotoFiles(picked).map(f => f.name)).toEqual(['a.png', 'd.HEIC']);
  });

  it('copes with no files', () => {
    expect(chapterPhotoFiles(null)).toEqual([]);
  });
});

describe('isTextEntryTarget', () => {
  it('is true inside an editable element', () => {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    const p = document.createElement('p');
    editor.appendChild(p);
    expect(isTextEntryTarget(p)).toBe(true);
    expect(isTextEntryTarget(document.createElement('textarea'))).toBe(true);
  });

  it('is false elsewhere', () => {
    expect(isTextEntryTarget(document.createElement('div'))).toBe(false);
    expect(isTextEntryTarget(null)).toBe(false);
  });
});
