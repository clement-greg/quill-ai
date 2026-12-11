import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { of, firstValueFrom } from 'rxjs';
import { Entity } from '@shared/models/entity.model';
import { EntityService } from '@app/features/entities/entity.service';
import { SeriesService } from '@app/features/series/series.service';
import { HeaderService } from '@app/core/services/header.service';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { UserSettingsService } from '@app/core/services/user-settings.service';
import { PhotoGalleryComponent } from './photo-gallery';

const photoA = { url: 'https://blob/a.jpg', thumbnailUrl: 'https://blob/a-t.jpg', caption: 'Cap', hidden: true, folderId: 'f1' };
const photoB = { url: 'https://blob/b.mp4', thumbnailUrl: 'https://blob/b.mp4' };

function entity(photos = [photoA, photoB]): Entity {
  return { id: 'e1', name: 'Ada', type: 'PERSON', seriesId: 's1', photos } as unknown as Entity;
}

describe('PhotoGalleryComponent — crop', () => {
  let entityService: {
    uploadThumbnail: ReturnType<typeof vi.fn>;
    addPhoto: ReturnType<typeof vi.fn>;
    replacePhoto: ReturnType<typeof vi.fn>;
  };
  let dialog: { open: ReturnType<typeof vi.fn>; openDialogs: unknown[] };

  function create() {
    entityService = {
      uploadThumbnail: vi.fn(() => of({ url: 'https://blob/c.jpg', thumbnailUrl: 'https://blob/c-t.jpg' })),
      addPhoto: vi.fn(),
      replacePhoto: vi.fn(),
    };
    dialog = { open: vi.fn(), openDialogs: [] };
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: entityService },
        { provide: SeriesService, useValue: {} },
        { provide: HeaderService, useValue: { setPage: vi.fn() } },
        { provide: SeriesContextService, useValue: { currentSeriesId: signal(null) } },
        { provide: UserSettingsService, useValue: { showHiddenPhotos: signal(true) } },
        { provide: MatDialog, useValue: dialog },
      ],
    });
    const cmp = TestBed.createComponent(PhotoGalleryComponent).componentInstance;
    cmp.allEntities.set([entity()]);
    return cmp;
  }

  it('offers cropping only for gallery photos, not videos or a bare profile picture', () => {
    const cmp = create();
    const [img, video] = cmp.galleryPhotos();
    expect(cmp.canCrop(img)).toBe(true);
    expect(cmp.canCrop(video)).toBe(false);
    expect(cmp.canCrop({ entity: entity([]), photo: { url: 'https://blob/p.jpg', thumbnailUrl: 'x' } })).toBe(false);
    expect(cmp.canCrop(null)).toBe(false);
  });

  it('opens the cropper on the current photo through the image proxy', () => {
    const cmp = create();
    cmp.openLightbox(0);
    cmp.openCropper();
    expect(dialog.open).toHaveBeenCalledTimes(1);
    const data = dialog.open.mock.calls[0][1].data;
    expect(data.src).toBe('/api/image/a.jpg');
    expect(data.title).toBe('Cap');
  });

  it('saves a copy beside the original, keeping its folder, visibility and caption, and shows it', async () => {
    const cmp = create();
    const updated = entity([photoA, photoB, { ...photoA, url: 'https://blob/c.jpg', thumbnailUrl: 'https://blob/c-t.jpg' }]);
    entityService.addPhoto.mockReturnValue(of(updated));
    cmp.openLightbox(0);

    await firstValueFrom(cmp.saveCrop(cmp.galleryPhotos()[0], new Blob(['x'], { type: 'image/jpeg' }), 'copy'));

    const file = entityService.uploadThumbnail.mock.calls[0][0] as File;
    expect(file.type).toBe('image/jpeg');
    expect(entityService.addPhoto).toHaveBeenCalledWith('e1', 'https://blob/c.jpg', 'https://blob/c-t.jpg', true, 'f1', 'Cap');
    expect(cmp.galleryPhotos()).toHaveLength(3);
    expect(cmp.currentLightboxPhoto()?.photo.url).toBe('https://blob/c.jpg');
  });

  it('replaces the original in place', async () => {
    const cmp = create();
    entityService.replacePhoto.mockReturnValue(of(entity([{ ...photoA, url: 'https://blob/c.jpg', thumbnailUrl: 'https://blob/c-t.jpg' }, photoB])));
    cmp.openLightbox(0);

    await firstValueFrom(cmp.saveCrop(cmp.galleryPhotos()[0], new Blob(['x'], { type: 'image/png' }), 'replace'));

    expect(entityService.replacePhoto).toHaveBeenCalledWith('e1', 'https://blob/a.jpg', 'https://blob/c.jpg', 'https://blob/c-t.jpg');
    expect(cmp.lightboxIndex()).toBe(0);
    expect(cmp.currentLightboxPhoto()?.photo.url).toBe('https://blob/c.jpg');
  });

  it('leaves the keyboard to an open dialog', () => {
    const cmp = create();
    cmp.openLightbox(0);
    dialog.openDialogs = [{}];
    cmp.onDocumentKey(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(cmp.lightboxOpen()).toBe(true);
  });
});
