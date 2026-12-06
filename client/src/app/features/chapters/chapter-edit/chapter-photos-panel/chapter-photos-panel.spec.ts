import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { of, throwError } from 'rxjs';
import { ChapterPhoto } from '@shared/models/chapter.model';
import { ChapterService } from '../../chapter.service';
import { EntityService } from '@app/features/entities/entity.service';
import { ChapterPhotosPanelComponent } from './chapter-photos-panel';

const photo = (n: number): ChapterPhoto => ({ url: `https://blob/p${n}.jpg`, thumbnailUrl: `https://blob/p${n}_thumb.webp` });

function pasteEvent(files: File[], target: EventTarget = document.body): ClipboardEvent {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, 'clipboardData', { value: { files } });
  Object.defineProperty(event, 'target', { value: target });
  return event;
}

const keyEvent = (key: string) => {
  const event = new KeyboardEvent('keydown', { key, cancelable: true });
  Object.defineProperty(event, 'target', { value: document.body });
  return event;
};

describe('ChapterPhotosPanelComponent', () => {
  let getPhotos: ReturnType<typeof vi.fn>;
  let addPhotos: ReturnType<typeof vi.fn>;
  let removePhoto: ReturnType<typeof vi.fn>;
  let uploadThumbnail: ReturnType<typeof vi.fn>;
  let dialogOpen: ReturnType<typeof vi.fn>;
  let snackOpen: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getPhotos = vi.fn(() => of([photo(1), photo(2), photo(3)]));
    addPhotos = vi.fn((_id: string, added: ChapterPhoto[]) => of([photo(1), photo(2), photo(3), ...added]));
    removePhoto = vi.fn(() => of([photo(1), photo(3)]));
    uploadThumbnail = vi.fn(() => of(photo(9)));
    dialogOpen = vi.fn(() => ({ afterClosed: () => of(true) }));
    snackOpen = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        { provide: ChapterService, useValue: { getPhotos, addPhotos, removePhoto } },
        { provide: EntityService, useValue: { uploadThumbnail } },
        { provide: MatDialog, useValue: { open: dialogOpen } },
        { provide: MatSnackBar, useValue: { open: snackOpen } },
      ],
    });
  });

  function create(active = true) {
    const fixture = TestBed.createComponent(ChapterPhotosPanelComponent);
    fixture.componentRef.setInput('chapterId', 'ch1');
    fixture.componentRef.setInput('active', active);
    fixture.detectChanges();
    return { fixture, cmp: fixture.componentInstance };
  }

  it('loads the chapter photos', () => {
    const { cmp } = create();
    expect(getPhotos).toHaveBeenCalledWith('ch1');
    expect(cmp.photos().length).toBe(3);
    expect(cmp.loading()).toBe(false);
  });

  it('reloads when the chapter changes', () => {
    const { fixture, cmp } = create();
    getPhotos.mockReturnValue(of([photo(7)]));
    fixture.componentRef.setInput('chapterId', 'ch2');
    fixture.detectChanges();
    expect(getPhotos).toHaveBeenLastCalledWith('ch2');
    expect(cmp.photos()).toEqual([photo(7)]);
  });

  it('attaches a pasted image while the tab is showing', async () => {
    const { cmp } = create();
    const event = pasteEvent([new File(['x'], 'image.png', { type: 'image/png' })]);
    cmp.onDocumentPaste(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(addPhotos).toHaveBeenCalledWith('ch1', [photo(9)]));
    expect(cmp.photos().length).toBe(4);
    expect(cmp.uploadingCount()).toBe(0);
  });

  it('leaves a paste alone when the tab is hidden', () => {
    const { cmp } = create(false);
    const event = pasteEvent([new File(['x'], 'image.png', { type: 'image/png' })]);
    cmp.onDocumentPaste(event);
    expect(event.defaultPrevented).toBe(false);
    expect(uploadThumbnail).not.toHaveBeenCalled();
  });

  it('leaves a paste into the chapter text alone', () => {
    const { cmp } = create();
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    cmp.onDocumentPaste(pasteEvent([new File(['x'], 'image.png', { type: 'image/png' })], editor));
    expect(uploadThumbnail).not.toHaveBeenCalled();
  });

  it('ignores a paste with no image in it', () => {
    const { cmp } = create();
    const event = pasteEvent([]);
    cmp.onDocumentPaste(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('turns away a non-image file with a message', () => {
    const { cmp } = create();
    const input = document.createElement('input');
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'notes.txt', { type: 'text/plain' })] });
    cmp.onFileSelected({ target: input } as unknown as Event);
    expect(uploadThumbnail).not.toHaveBeenCalled();
    expect(snackOpen).toHaveBeenCalledWith('Only image files can be added', undefined, expect.anything());
  });

  it('reports a failed upload and clears the placeholder', async () => {
    uploadThumbnail.mockReturnValue(throwError(() => ({ error: { error: 'Too big' } })));
    const { cmp } = create();
    cmp.onDrop({
      preventDefault: () => undefined,
      dataTransfer: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] },
    } as unknown as DragEvent);
    await vi.waitFor(() => expect(snackOpen).toHaveBeenCalledWith('Too big', undefined, expect.anything()));
    expect(cmp.uploadingCount()).toBe(0);
  });

  it('pages through the photos in the lightbox, wrapping at both ends', () => {
    const { cmp } = create();
    cmp.openLightbox(2);
    expect(cmp.lightboxOpen()).toBe(true);
    cmp.next();
    expect(cmp.lightboxIndex()).toBe(0);
    cmp.prev();
    expect(cmp.lightboxIndex()).toBe(2);
    cmp.closeLightbox();
  });

  it('pages with the arrow keys and closes on Escape', () => {
    const { cmp } = create();
    cmp.openLightbox(0);
    cmp.onLightboxKey(keyEvent('ArrowRight'));
    expect(cmp.lightboxIndex()).toBe(1);
    cmp.onLightboxKey(keyEvent('ArrowLeft'));
    expect(cmp.lightboxIndex()).toBe(0);
    cmp.onLightboxKey(keyEvent('Escape'));
    expect(cmp.lightboxOpen()).toBe(false);
  });

  it('removes the photo on show and stays on the next one', () => {
    const { cmp } = create();
    cmp.openLightbox(1);
    cmp.deleteCurrent();
    expect(removePhoto).toHaveBeenCalledWith('ch1', photo(2).url);
    expect(cmp.photos()).toEqual([photo(1), photo(3)]);
    expect(cmp.currentPhoto()).toEqual(photo(3));
    cmp.closeLightbox();
  });

  it('keeps the photo when the removal is cancelled', () => {
    dialogOpen.mockReturnValue({ afterClosed: () => of(false) });
    const { cmp } = create();
    cmp.openLightbox(0);
    cmp.deleteCurrent();
    expect(removePhoto).not.toHaveBeenCalled();
    cmp.closeLightbox();
  });

  it('closes the lightbox when the last photo is removed', () => {
    getPhotos.mockReturnValue(of([photo(1)]));
    removePhoto.mockReturnValue(of([]));
    const { cmp } = create();
    cmp.openLightbox(0);
    cmp.deleteCurrent();
    expect(cmp.lightboxOpen()).toBe(false);
  });
});
