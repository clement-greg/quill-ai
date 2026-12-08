import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef } from '@angular/material/dialog';
import { PhotoLightboxData, PhotoLightboxDialog, openPhotoLightbox } from './photo-lightbox-dialog';

const photos = [
  { url: 'https://blob/a.webp', caption: 'First' },
  { url: 'https://blob/b.webp' },
  { url: 'https://blob/c.mp4' },
];

describe('PhotoLightboxDialog', () => {
  let close: ReturnType<typeof vi.fn>;

  function create(data: Partial<PhotoLightboxData> = {}) {
    close = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        { provide: MAT_DIALOG_DATA, useValue: { title: 'Ada', photos, index: 0, ...data } },
        { provide: MatDialogRef, useValue: { close } },
      ],
    });
    const fixture = TestBed.createComponent(PhotoLightboxDialog);
    fixture.detectChanges();
    return fixture;
  }

  function key(k: string, target?: HTMLElement): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key: k, cancelable: true });
    if (target) Object.defineProperty(event, 'target', { value: target });
    return event;
  }

  it('opens on the requested photo and shows its counter and caption', () => {
    const fixture = create({ index: 0 });
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('img')?.getAttribute('src')).toBe('/api/image/a.webp');
    expect(el.querySelector('.plb-caption')?.textContent).toBe('First');
    expect(el.querySelector('.plb-counter')?.textContent?.trim()).toBe('1 / 3');
  });

  it('clamps an out-of-range start index', () => {
    expect(create({ index: 9 }).componentInstance.index()).toBe(2);
    TestBed.resetTestingModule();
    expect(create({ index: -3 }).componentInstance.index()).toBe(0);
  });

  it('pages with wraparound and arrow keys', () => {
    const cmp = create({ index: 0 }).componentInstance;
    cmp.prev();
    expect(cmp.index()).toBe(2);
    expect(cmp.dir()).toBe('prev');
    const right = key('ArrowRight');
    cmp.onKey(right);
    expect(cmp.index()).toBe(0);
    expect(right.defaultPrevented).toBe(true);
    cmp.onKey(key('ArrowLeft'));
    expect(cmp.index()).toBe(2);
  });

  it('pages on arrow keys pressed anywhere in the document', () => {
    // Focus sits on the dialog container, outside the component, so a host-only listener would miss these.
    const cmp = create({ index: 0 }).componentInstance;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(cmp.index()).toBe(1);
  });

  it('leaves arrow keys to the video player controls', () => {
    const cmp = create({ index: 2 }).componentInstance;
    const controls = document.createElement('div');
    controls.setAttribute('data-vp-controls', '');
    const inner = document.createElement('button');
    controls.appendChild(inner);
    cmp.onKey(key('ArrowRight', inner));
    expect(cmp.index()).toBe(2);
  });

  it('renders a video player for videos', () => {
    const el = create({ index: 2 }).nativeElement as HTMLElement;
    expect(el.querySelector('app-video-player')).not.toBeNull();
    expect(el.querySelector('img')).toBeNull();
  });

  it('hides paging buttons and ignores paging with a single photo', () => {
    const fixture = create({ photos: [photos[0]], index: 0 });
    expect((fixture.nativeElement as HTMLElement).querySelector('.plb-nav')).toBeNull();
    fixture.componentInstance.next();
    expect(fixture.componentInstance.key()).toBe(0);
  });

  it('pages on a horizontal swipe but not on a tap', () => {
    const cmp = create({ index: 0 }).componentInstance;
    const touch = (x: number) => ({ changedTouches: [{ clientX: x }], target: null }) as unknown as TouchEvent;
    cmp.onTouchStart(touch(200));
    cmp.onTouchEnd(touch(190));
    expect(cmp.index()).toBe(0);
    cmp.onTouchStart(touch(200));
    cmp.onTouchEnd(touch(100));
    expect(cmp.index()).toBe(1);
  });

  it('closes on a backdrop-area click but not on a click on the photo', () => {
    const fixture = create();
    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.plb-media') as HTMLElement).click();
    expect(close).not.toHaveBeenCalled();
    el.click();
    expect(close).toHaveBeenCalled();
  });
});

describe('openPhotoLightbox', () => {
  it('opens the dialog full screen with the data', () => {
    const open = vi.fn();
    const data = { title: 'Ada', photos, index: 1 };
    openPhotoLightbox({ open } as unknown as MatDialog, data);
    expect(open).toHaveBeenCalledWith(PhotoLightboxDialog, expect.objectContaining({
      data, panelClass: 'photo-lightbox-panel', maxWidth: '100vw', ariaLabel: 'Ada photos',
    }));
  });
});
