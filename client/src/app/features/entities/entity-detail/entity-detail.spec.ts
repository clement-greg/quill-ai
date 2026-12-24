import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { EMPTY, Subject, of, throwError } from 'rxjs';
import { Entity } from '@shared/models/entity.model';
import { EntityDetailComponent } from './entity-detail';
import { EntityService } from '../entity.service';
import { TimelineEventService } from '../timeline-event.service';
import { EntityRelationshipService } from '../entity-relationship.service';
import { MapService } from '@app/features/maps/map.service';
import { UserSettingsService } from '@app/core/services/user-settings.service';

/** Any method called on it returns an observable that never emits, so stray loads leave the test's state alone. */
function stubService<T>(overrides: Partial<Record<keyof T, unknown>> = {}): T {
  return new Proxy(overrides, {
    get: (target, prop) => (prop in target ? target[prop as keyof T] : () => EMPTY),
  }) as T;
}

function entityWith(urls: string[], id = 'e1'): Entity {
  return { id, name: 'Ada', type: 'PERSON', seriesId: 's1', photos: urls.map(url => ({ url })) } as Entity;
}

describe('EntityDetailComponent lightbox removal', () => {
  let removePhoto: ReturnType<typeof vi.fn>;
  let setPhotosHidden: ReturnType<typeof vi.fn>;
  let snackOpen: ReturnType<typeof vi.fn>;
  const showHiddenPhotos = signal(false);

  beforeEach(() => {
    vi.useFakeTimers();
    removePhoto = vi.fn();
    setPhotosHidden = vi.fn();
    snackOpen = vi.fn();
    showHiddenPhotos.set(false);
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: stubService<EntityService>({ updated$: new Subject(), removePhoto, setPhotosHidden }) },
        { provide: TimelineEventService, useValue: stubService<TimelineEventService>() },
        { provide: EntityRelationshipService, useValue: stubService<EntityRelationshipService>() },
        { provide: MapService, useValue: stubService<MapService>({ saved: new Subject() }) },
        { provide: MatDialog, useValue: stubService<MatDialog>() },
        { provide: MatSnackBar, useValue: { open: snackOpen } },
        { provide: UserSettingsService, useValue: stubService<UserSettingsService>({ showHiddenPhotos }) },
      ],
    });
  });

  afterEach(() => vi.useRealTimers());

  function openOn(urls: string[], index: number) {
    const fixture = TestBed.createComponent(EntityDetailComponent);
    fixture.componentRef.setInput('entityId', 'e1');
    const cmp = fixture.componentInstance;
    cmp.entity.set(entityWith(urls));
    cmp.openLightbox(index);
    cmp.lightboxMediaLoaded.set(true);
    return cmp;
  }

  it('plays the exit before swapping in the next photo, even when the server answers at once', () => {
    removePhoto.mockReturnValue(of(entityWith(['a', 'c'])));
    const cmp = openOn(['a', 'b', 'c'], 1);
    const keyBefore = cmp.lightboxKey();

    cmp.lightboxDelete();
    expect(cmp.removalState()).toBe('exiting');
    expect(cmp.currentLightboxPhoto()?.url).toBe('b');

    vi.advanceTimersByTime(399);
    expect(cmp.currentLightboxPhoto()?.url).toBe('b');
    vi.advanceTimersByTime(1);
    expect(cmp.removingPhoto()).toBe(false);
    expect(cmp.currentLightboxPhoto()?.url).toBe('c');
    expect(cmp.lightboxKey()).toBe(keyBefore + 1);
    expect(cmp.slideDir()).toBe('next');
    expect(cmp.lightboxMediaLoaded()).toBe(false);
  });

  it('shows the working state for as long as a slow server takes, then exits', () => {
    const response = new Subject<Entity>();
    removePhoto.mockReturnValue(response);
    const cmp = openOn(['a', 'b'], 0);

    cmp.lightboxDelete();
    expect(cmp.removalState()).toBe('working');
    expect(cmp.removalLabel()).toBe('Deleting…');
    expect(cmp.deletingPhoto()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(cmp.removalState()).toBe('working');

    response.next(entityWith(['b']));
    response.complete();
    expect(cmp.removalState()).toBe('exiting');
    expect(cmp.currentLightboxPhoto()?.url).toBe('a');

    vi.advanceTimersByTime(400);
    expect(cmp.removalState()).toBe('idle');
    expect(cmp.currentLightboxPhoto()?.url).toBe('b');
  });

  it('ignores a second press while the first delete is in flight', () => {
    removePhoto.mockReturnValue(new Subject<Entity>());
    const cmp = openOn(['a', 'b'], 0);

    cmp.lightboxDelete();
    cmp.lightboxDelete();
    expect(removePhoto).toHaveBeenCalledTimes(1);
  });

  it('closes the lightbox when the last photo is deleted', () => {
    removePhoto.mockReturnValue(of(entityWith([])));
    const cmp = openOn(['a'], 0);

    cmp.lightboxDelete();
    vi.advanceTimersByTime(400);
    expect(cmp.lightboxOpen()).toBe(false);
  });

  it('restores the photo and reports when the delete fails', () => {
    const response = new Subject<Entity>();
    removePhoto.mockReturnValue(response);
    const cmp = openOn(['a', 'b'], 0);

    cmp.lightboxDelete();
    response.error(new Error('boom'));
    expect(cmp.removalState()).toBe('idle');
    expect(cmp.currentLightboxPhoto()?.url).toBe('a');
    expect(snackOpen).toHaveBeenCalledWith('Delete failed', undefined, { duration: 4000 });
  });

  it('labels a hide as hiding and leaves the Delete button alone', () => {
    setPhotosHidden.mockReturnValue(new Subject<Entity>());
    const cmp = openOn(['a', 'b'], 0);

    cmp.lightboxHide();
    expect(cmp.removalState()).toBe('working');
    expect(cmp.removalLabel()).toBe('Hiding…');
    expect(cmp.deletingPhoto()).toBe(false);
  });

  it('animates a hide away when hidden photos are not shown', () => {
    setPhotosHidden.mockReturnValue(of(entityWith(['a', 'b'])));
    const cmp = openOn(['a', 'b'], 0);

    cmp.lightboxHide();
    expect(cmp.removalState()).toBe('exiting');
    vi.advanceTimersByTime(400);
    expect(cmp.removalState()).toBe('idle');
  });

  it('hides in place without an exit when hidden photos are shown', () => {
    showHiddenPhotos.set(true);
    setPhotosHidden.mockReturnValue(of(entityWith(['a', 'b'])));
    const cmp = openOn(['a', 'b'], 0);
    const keyBefore = cmp.lightboxKey();

    cmp.lightboxHide();
    expect(cmp.removingPhoto()).toBe(false);
    expect(cmp.lightboxKey()).toBe(keyBefore);
    expect(cmp.currentLightboxPhoto()?.url).toBe('a');
  });
});

describe('EntityDetailComponent lightbox keyboard', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: stubService<EntityService>({ updated$: new Subject() }) },
        { provide: TimelineEventService, useValue: stubService<TimelineEventService>() },
        { provide: EntityRelationshipService, useValue: stubService<EntityRelationshipService>() },
        { provide: MapService, useValue: stubService<MapService>({ saved: new Subject() }) },
        { provide: MatDialog, useValue: stubService<MatDialog>() },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        { provide: UserSettingsService, useValue: stubService<UserSettingsService>({ showHiddenPhotos: signal(false) }) },
      ],
    });
  });

  function openOn(urls: string[], index: number) {
    const fixture = TestBed.createComponent(EntityDetailComponent);
    fixture.componentRef.setInput('entityId', 'e1');
    const cmp = fixture.componentInstance;
    cmp.entity.set(entityWith(urls));
    cmp.openLightbox(index);
    return cmp;
  }

  function press(key: string, target: EventTarget = document.body): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  it('pages with the arrow keys without the lightbox having focus', () => {
    const cmp = openOn(['a', 'b', 'c'], 1);

    const right = press('ArrowRight');
    expect(cmp.currentLightboxPhoto()?.url).toBe('c');
    expect(right.defaultPrevented).toBe(true);

    press('ArrowLeft');
    press('ArrowLeft');
    expect(cmp.currentLightboxPhoto()?.url).toBe('a');
  });

  it('wraps around at either end', () => {
    const cmp = openOn(['a', 'b'], 0);

    press('ArrowLeft');
    expect(cmp.currentLightboxPhoto()?.url).toBe('b');
    press('ArrowRight');
    expect(cmp.currentLightboxPhoto()?.url).toBe('a');
  });

  it('closes on Escape', () => {
    const cmp = openOn(['a', 'b'], 0);

    press('Escape');
    expect(cmp.lightboxOpen()).toBe(false);
  });

  it('does nothing while the lightbox is closed', () => {
    const cmp = openOn(['a', 'b'], 0);
    cmp.closeLightbox();

    const event = press('ArrowRight');
    expect(cmp.lightboxIndex()).toBe(0);
    expect(event.defaultPrevented).toBe(false);
  });

  it('leaves keys typed into another element alone', () => {
    const cmp = openOn(['a', 'b'], 0);
    const input = document.createElement('input');
    document.body.appendChild(input);

    const event = press('ArrowRight', input);
    expect(cmp.currentLightboxPhoto()?.url).toBe('a');
    expect(event.defaultPrevented).toBe(false);
    input.remove();
  });

  it('leaves arrow keys to the video player controls', () => {
    const cmp = openOn(['a', 'b'], 0);
    const content = document.createElement('div');
    content.className = 'lightbox-content';
    const controls = document.createElement('div');
    controls.setAttribute('data-vp-controls', '');
    content.appendChild(controls);
    document.body.appendChild(content);

    press('ArrowRight', controls);
    expect(cmp.currentLightboxPhoto()?.url).toBe('a');
    content.remove();
  });
});

describe('EntityDetailComponent generated media landing', () => {
  let getById: ReturnType<typeof vi.fn>;
  let getOutstandingJobs: ReturnType<typeof vi.fn>;
  const job = { id: 'job1', kind: 'images', entityId: 'e1', state: 'running', requestedCount: 1 };

  beforeEach(() => {
    vi.useFakeTimers();
    // The gallery's lazy tiles watch the viewport; jsdom has no observer.
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    getById = vi.fn().mockReturnValue(of(entityWith(['a'])));
    getOutstandingJobs = vi.fn().mockReturnValue(of({ jobs: [job] }));
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: stubService<EntityService>({ updated$: new Subject(), getById, getOutstandingJobs }) },
        { provide: TimelineEventService, useValue: stubService<TimelineEventService>() },
        { provide: EntityRelationshipService, useValue: stubService<EntityRelationshipService>() },
        { provide: MapService, useValue: stubService<MapService>({ saved: new Subject() }) },
        { provide: MatDialog, useValue: stubService<MatDialog>() },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        { provide: UserSettingsService, useValue: stubService<UserSettingsService>({ showHiddenPhotos: signal(true) }) },
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function load() {
    const fixture = TestBed.createComponent(EntityDetailComponent);
    fixture.componentRef.setInput('entityId', 'e1');
    TestBed.flushEffects();
    return fixture;
  }

  it('reloads in place, never swapping the page for the spinner, when a job lands', () => {
    const fixture = load();
    const cmp = fixture.componentInstance;
    expect(cmp.loading()).toBe(false);
    expect(cmp.outstandingJobs()).toHaveLength(1);

    getById.mockClear();
    const reload = new Subject<Entity>();
    getById.mockReturnValue(reload);
    getOutstandingJobs.mockReturnValue(of({ jobs: [] }));
    vi.advanceTimersByTime(15_000);

    expect(getById).toHaveBeenCalledTimes(1);
    expect(cmp.loading()).toBe(false);
    expect(cmp.entity()?.photos?.map(p => p.url)).toEqual(['a']);

    reload.next(entityWith(['a', 'b']));
    expect(cmp.loading()).toBe(false);
    expect(cmp.entity()?.photos?.map(p => p.url)).toEqual(['a', 'b']);
    fixture.destroy();
  });

  it('drops a background reload that answers after the user moved to another entity', () => {
    const fixture = load();
    const cmp = fixture.componentInstance;

    const reload = new Subject<Entity>();
    getById.mockReturnValue(reload);
    getOutstandingJobs.mockReturnValue(of({ jobs: [] }));
    vi.advanceTimersByTime(15_000);

    getById.mockReturnValue(of(entityWith(['z'], 'e2')));
    fixture.componentRef.setInput('entityId', 'e2');
    TestBed.flushEffects();
    reload.next(entityWith(['a', 'b']));

    expect(cmp.entity()?.id).toBe('e2');
    fixture.destroy();
  });
});

describe('EntityDetailComponent photo folders', () => {
  let movePhotosToFolder: ReturnType<typeof vi.fn>;
  let updatePhotoFolder: ReturnType<typeof vi.fn>;
  let addPhoto: ReturnType<typeof vi.fn>;
  const showHiddenPhotos = signal(false);

  const entity = (): Entity => ({
    id: 'e1', name: 'Ada', type: 'PERSON', seriesId: 's1',
    photoFolders: [
      { id: 'trips', name: 'Trips' },
      { id: 'ys', name: 'Yellowstone', parentId: 'trips' },
    ],
    photos: [
      { url: 'top', thumbnailUrl: 'top' },
      { url: 'in-trips', thumbnailUrl: 'in-trips', folderId: 'trips' },
      { url: 'in-ys', thumbnailUrl: 'in-ys', folderId: 'ys' },
    ],
  });

  beforeEach(() => {
    movePhotosToFolder = vi.fn(() => EMPTY);
    updatePhotoFolder = vi.fn(() => EMPTY);
    addPhoto = vi.fn(() => EMPTY);
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: stubService<EntityService>({ updated$: new Subject(), movePhotosToFolder, updatePhotoFolder, addPhoto }) },
        { provide: TimelineEventService, useValue: stubService<TimelineEventService>() },
        { provide: EntityRelationshipService, useValue: stubService<EntityRelationshipService>() },
        { provide: MapService, useValue: stubService<MapService>({ saved: new Subject() }) },
        { provide: MatDialog, useValue: stubService<MatDialog>() },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        { provide: UserSettingsService, useValue: stubService<UserSettingsService>({ showHiddenPhotos }) },
      ],
    });
  });

  function create() {
    const fixture = TestBed.createComponent(EntityDetailComponent);
    fixture.componentRef.setInput('entityId', 'e1');
    const cmp = fixture.componentInstance;
    cmp.entity.set(entity());
    return cmp;
  }

  const dragEvent = () =>
    ({ preventDefault: vi.fn(), stopPropagation: vi.fn(), dataTransfer: { setData: vi.fn(), effectAllowed: '', dropEffect: '' } }) as unknown as DragEvent;

  it('shows only the browsed folder’s photos and subfolders, counting the whole library', () => {
    const cmp = create();
    expect(cmp.visiblePhotos().map(p => p.url)).toEqual(['top']);
    expect(cmp.visibleFolders().map(f => f.id)).toEqual(['trips']);
    expect(cmp.libraryPhotos()).toHaveLength(3);

    cmp.openFolder('trips');
    expect(cmp.visiblePhotos().map(p => p.url)).toEqual(['in-trips']);
    expect(cmp.visibleFolders().map(f => f.id)).toEqual(['ys']);
    expect(cmp.folderBreadcrumb().map(f => f.id)).toEqual(['trips']);
    expect(cmp.folderCounts().get('trips')).toBe(2);
  });

  it('falls back to the top level when the browsed folder disappears', () => {
    const cmp = create();
    cmp.openFolder('ys');
    cmp.entity.set({ ...entity(), photoFolders: [{ id: 'trips', name: 'Trips' }] });
    expect(cmp.activeFolderId()).toBeNull();
  });

  it('maps the lightbox photo back to its index in the full photos array', () => {
    const cmp = create();
    cmp.openFolder('ys');
    cmp.openLightbox(0);
    expect(cmp.lightboxActualIndex()).toBe(2);
  });

  it('dropping a photo on a folder files it there right away', () => {
    const cmp = create();
    cmp.onPhotoDragStart(dragEvent(), { url: 'top' });
    const over = dragEvent();
    cmp.onFolderDragOver(over, 'trips');
    expect(over.preventDefault).toHaveBeenCalled();
    cmp.onFolderDrop(dragEvent(), 'trips');

    expect(movePhotosToFolder).toHaveBeenCalledWith('e1', ['top'], 'trips');
    expect(cmp.visiblePhotos()).toEqual([]);
  });

  it('dragging a photo onto the "All photos" breadcrumb moves it back out', () => {
    const cmp = create();
    cmp.openFolder('trips');
    cmp.onPhotoDragStart(dragEvent(), { url: 'in-trips' });
    cmp.onFolderDrop(dragEvent(), cmp.ROOT_FOLDER_KEY);
    expect(movePhotosToFolder).toHaveBeenCalledWith('e1', ['in-trips'], null);
  });

  it('puts the photo back if the server refuses the move', () => {
    movePhotosToFolder.mockReturnValue(throwError(() => new Error('nope')));
    const cmp = create();
    cmp.onPhotoDragStart(dragEvent(), { url: 'top' });
    cmp.onFolderDrop(dragEvent(), 'trips');
    expect(cmp.visiblePhotos().map(p => p.url)).toEqual(['top']);
  });

  it('ignores a drop where the item already is, and a folder dropped inside itself', () => {
    const cmp = create();
    cmp.openFolder('trips');
    cmp.onPhotoDragStart(dragEvent(), { url: 'in-trips' });
    const over = dragEvent();
    cmp.onFolderDragOver(over, 'trips');
    expect(over.preventDefault).not.toHaveBeenCalled();

    cmp.onFolderDragStart(dragEvent(), { id: 'trips', name: 'Trips' });
    cmp.onFolderDrop(dragEvent(), 'ys');
    expect(updatePhotoFolder).not.toHaveBeenCalled();
  });

  it('dropping a folder onto another folder nests it', () => {
    const cmp = create();
    cmp.openFolder('trips');
    cmp.onFolderDragStart(dragEvent(), { id: 'ys', name: 'Yellowstone', parentId: 'trips' });
    cmp.onFolderDrop(dragEvent(), cmp.ROOT_FOLDER_KEY);
    expect(updatePhotoFolder).toHaveBeenCalledWith('e1', 'ys', { parentId: null });
  });

  describe('empty folders', () => {
    const withEmpty = (): Entity => ({
      ...entity(),
      photoFolders: [...entity().photoFolders!, { id: 'old', name: 'Old' }, { id: 'pool', name: 'Pool' }],
    });

    it('hides empty folders until Show all is on, and says how many', () => {
      const cmp = create();
      cmp.entity.set(withEmpty());
      expect(cmp.shownFolders().map(f => f.id)).toEqual(['trips']);
      expect(cmp.hiddenFolderCount()).toBe(2);
      expect(cmp.showAllLabel()).toBe('Show 2 empty folders');

      cmp.showAllPhotos.set(true);
      expect(cmp.shownFolders().map(f => f.id)).toEqual(['old', 'pool', 'trips']);
    });

    it('keeps a folder that only holds photos in a subfolder', () => {
      const cmp = create();
      cmp.entity.set({ ...withEmpty(), photos: [{ url: 'in-ys', thumbnailUrl: 'in-ys', folderId: 'ys' }] });
      expect(cmp.shownFolders().map(f => f.id)).toEqual(['trips']);
    });

    it('names both photos and folders when there are more photos than the preview', () => {
      const cmp = create();
      const photos = Array.from({ length: 7 }, (_, i) => ({ url: `p${i}`, thumbnailUrl: `p${i}` }));
      cmp.entity.set({ ...withEmpty(), photos });
      expect(cmp.showAllLabel()).toBe('Show all 7 photos and 3 empty folders');
      cmp.entity.set({ ...entity(), photos: [...photos, { url: 'x', thumbnailUrl: 'x', folderId: 'trips' }] });
      expect(cmp.showAllLabel()).toBe('Show all 7 photos');
    });

    it('shows a folder that was just created even though it is empty', () => {
      const created: Entity = { ...withEmpty(), photoFolders: [...withEmpty().photoFolders!, { id: 'new', name: 'New' }] };
      const createPhotoFolder = vi.fn(() => of(created));
      TestBed.overrideProvider(EntityService, {
        useValue: stubService<EntityService>({ updated$: new Subject(), movePhotosToFolder, updatePhotoFolder, addPhoto, createPhotoFolder }),
      });
      TestBed.overrideProvider(MatDialog, { useValue: { open: () => ({ afterClosed: () => of('New') }) } });
      const cmp = create();
      cmp.entity.set(withEmpty());
      cmp.createFolder();
      expect(createPhotoFolder).toHaveBeenCalledWith('e1', 'New', null);
      expect(cmp.shownFolders().map(f => f.id)).toEqual(['new', 'trips']);
      expect(cmp.hiddenFolderCount()).toBe(2);
    });
  });

  it('opening a timeline photo filed in a folder browses to that folder', () => {
    const cmp = create();
    cmp.openEventPhoto({ id: 't1', photo: { url: 'in-ys', thumbnailUrl: 'in-ys' } } as never);
    expect(cmp.activeFolderId()).toBe('ys');
    expect(cmp.lightboxOpen()).toBe(true);
    expect(cmp.currentLightboxPhoto()?.url).toBe('in-ys');
  });
});

describe('EntityDetailComponent lightbox crop', () => {
  let saveCroppedPhoto: ReturnType<typeof vi.fn>;
  let dialogOpen: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    saveCroppedPhoto = vi.fn();
    dialogOpen = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: stubService<EntityService>({ updated$: new Subject(), saveCroppedPhoto }) },
        { provide: TimelineEventService, useValue: stubService<TimelineEventService>() },
        { provide: EntityRelationshipService, useValue: stubService<EntityRelationshipService>() },
        { provide: MapService, useValue: stubService<MapService>({ saved: new Subject() }) },
        { provide: MatDialog, useValue: stubService<MatDialog>({ open: dialogOpen }) },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        { provide: UserSettingsService, useValue: stubService<UserSettingsService>({ showHiddenPhotos: signal(false) }) },
      ],
    });
  });

  function openOn(urls: string[], index: number) {
    const fixture = TestBed.createComponent(EntityDetailComponent);
    fixture.componentRef.setInput('entityId', 'e1');
    const cmp = fixture.componentInstance;
    cmp.entity.set(entityWith(urls));
    cmp.openLightbox(index);
    return cmp;
  }

  it('opens the cropper on the photo on show, through the image proxy', () => {
    const cmp = openOn(['https://blob/a.jpg', 'https://blob/b.jpg'], 1);
    cmp.lightboxCrop();
    expect(dialogOpen).toHaveBeenCalledTimes(1);
    expect(dialogOpen.mock.calls[0][1].data.src).toBe('/api/image/b.jpg');
  });

  it('does not offer cropping for a video', () => {
    const cmp = openOn(['https://blob/a.mp4'], 0);
    cmp.lightboxCrop();
    expect(dialogOpen).not.toHaveBeenCalled();
  });

  it('shows a saved copy in the lightbox', async () => {
    const cmp = openOn(['https://blob/a.jpg', 'https://blob/b.jpg'], 0);
    const photo = cmp.currentLightboxPhoto()!;
    saveCroppedPhoto.mockReturnValue(of({
      entity: entityWith(['https://blob/a.jpg', 'https://blob/b.jpg', 'https://blob/c.jpg']),
      url: 'https://blob/c.jpg',
    }));
    const blob = new Blob(['x']);
    await new Promise<void>(done => cmp.saveCrop('e1', photo, blob, 'copy').subscribe({ complete: done }));
    expect(saveCroppedPhoto).toHaveBeenCalledWith('e1', photo, blob, 'copy');
    expect(cmp.currentLightboxPhoto()?.url).toBe('https://blob/c.jpg');
  });

  it('swaps a replaced photo in place and repoints the timeline events that showed it', async () => {
    const cmp = openOn(['https://blob/a.jpg', 'https://blob/b.jpg'], 1);
    const photo = cmp.currentLightboxPhoto()!;
    cmp.timelineEvents.set([
      { id: 't1', photo: { url: 'https://blob/b.jpg', thumbnailUrl: 'old' } },
      { id: 't2', photo: { url: 'https://blob/a.jpg', thumbnailUrl: 'keep' } },
    ] as never);
    const updated = entityWith(['https://blob/a.jpg', 'https://blob/c.jpg']);
    updated.photos![1].thumbnailUrl = 'https://blob/c-t.jpg';
    saveCroppedPhoto.mockReturnValue(of({ entity: updated, url: 'https://blob/c.jpg' }));
    await new Promise<void>(done => cmp.saveCrop('e1', photo, new Blob(['x']), 'replace').subscribe({ complete: done }));
    expect(cmp.lightboxIndex()).toBe(1);
    expect(cmp.currentLightboxPhoto()?.url).toBe('https://blob/c.jpg');
    expect(cmp.timelineEvents().map(e => e.photo)).toEqual([
      { url: 'https://blob/c.jpg', thumbnailUrl: 'https://blob/c-t.jpg' },
      { url: 'https://blob/a.jpg', thumbnailUrl: 'keep' },
    ]);
  });
});
