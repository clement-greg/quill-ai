import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { of, throwError } from 'rxjs';
import { PhotoCropperData, PhotoCropperDialog, cropFileName, outputType } from './photo-cropper-dialog';

describe('PhotoCropperDialog', () => {
  let close: ReturnType<typeof vi.fn>;
  let save: ReturnType<typeof vi.fn>;
  let dialogRef: { close: ReturnType<typeof vi.fn>; disableClose: boolean };

  /** Creates the dialog with a 1000×800 photo shown in a 500×400 stage (scale 0.5). */
  function create(data: Partial<PhotoCropperData> = {}) {
    close = vi.fn();
    save = vi.fn(() => of(undefined));
    dialogRef = { close, disableClose: false };
    TestBed.configureTestingModule({
      providers: [
        { provide: MAT_DIALOG_DATA, useValue: { src: '/api/image/a.png', title: 'Ada', save, ...data } },
        { provide: MatDialogRef, useValue: dialogRef },
      ],
    });
    const fixture = TestBed.createComponent(PhotoCropperDialog);
    fixture.detectChanges();
    const cmp = fixture.componentInstance;
    const img = (fixture.nativeElement as HTMLElement).querySelector('img')!;
    Object.defineProperty(img, 'naturalWidth', { value: 1000 });
    Object.defineProperty(img, 'naturalHeight', { value: 800 });
    cmp.onImageLoad();
    cmp['stageSize'].set({ w: 500, h: 400 });
    fixture.detectChanges();
    return { fixture, cmp, frame: (fixture.nativeElement as HTMLElement).querySelector('.pc-frame') as HTMLElement };
  }

  function pointer(target: Element, currentTarget: Element, clientX: number, clientY: number, pointerId = 1): PointerEvent {
    return {
      target, currentTarget, clientX, clientY, pointerId, pointerType: 'touch', button: 0, preventDefault: vi.fn(),
    } as unknown as PointerEvent;
  }

  it('starts with a centred crop of 80% of the photo, scaled to the stage', () => {
    const { cmp } = create();
    expect(cmp.crop()).toEqual({ x: 100, y: 80, w: 800, h: 640 });
    expect(cmp.scale()).toBe(0.5);
    expect(cmp.cropDisplay()).toEqual({ x: 50, y: 40, w: 400, h: 320 });
    expect(cmp.pixelSize()).toEqual({ x: 100, y: 80, w: 800, h: 640 });
  });

  it('moves the crop when dragged from inside, converting screen pixels to image pixels', () => {
    const { cmp, frame } = create();
    const box = frame.querySelector('.pc-box')!;
    cmp.onPointerDown(pointer(box, frame, 200, 200));
    expect(cmp.dragging()).toBe(true);
    cmp.onPointerMove(pointer(box, frame, 220, 190));
    expect(cmp.crop()).toEqual({ x: 140, y: 60, w: 800, h: 640 });
    cmp.onPointerUp(pointer(box, frame, 220, 190));
    expect(cmp.dragging()).toBe(false);
  });

  it('resizes from a handle', () => {
    const { cmp, frame } = create();
    const se = frame.querySelector('[data-handle="se"]')!;
    cmp.onPointerDown(pointer(se, frame, 450, 360));
    cmp.onPointerMove(pointer(se, frame, 400, 300));
    expect(cmp.crop()).toEqual({ x: 100, y: 80, w: 700, h: 520 });
  });

  it('ignores a second finger while one gesture is under way', () => {
    const { cmp, frame } = create();
    const box = frame.querySelector('.pc-box')!;
    cmp.onPointerDown(pointer(box, frame, 200, 200, 1));
    cmp.onPointerDown(pointer(box, frame, 300, 300, 2));
    cmp.onPointerMove(pointer(box, frame, 400, 400, 2));
    expect(cmp.crop()).toEqual({ x: 100, y: 80, w: 800, h: 640 });
  });

  it('draws a new crop when dragged outside it, but a tap keeps the current one', () => {
    const { cmp, frame } = create();
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0 } as DOMRect);
    cmp.onPointerDown(pointer(frame, frame, 10, 10));
    cmp.onPointerMove(pointer(frame, frame, 12, 12));
    cmp.onPointerUp(pointer(frame, frame, 12, 12));
    expect(cmp.crop()).toEqual({ x: 100, y: 80, w: 800, h: 640 });

    cmp.onPointerDown(pointer(frame, frame, 10, 10));
    cmp.onPointerMove(pointer(frame, frame, 110, 60));
    expect(cmp.crop()).toEqual({ x: 20, y: 20, w: 200, h: 100 });
  });

  it('locks to a chosen aspect ratio and resets back to free', () => {
    const { cmp } = create();
    cmp.setAspect(cmp.aspectOptions.find(o => o.label === 'Square')!);
    expect(cmp.crop().w).toBeCloseTo(cmp.crop().h);
    cmp.setAspect(cmp.aspectOptions.find(o => o.label === 'Original')!);
    expect(cmp.ratio()).toBeCloseTo(1.25);
    cmp.reset();
    expect(cmp.aspect().label).toBe('Free');
    expect(cmp.crop()).toEqual({ x: 100, y: 80, w: 800, h: 640 });
  });

  it('moves with arrow keys and resizes with Shift+arrows', () => {
    const { cmp } = create();
    const key = (k: string, shiftKey = false) =>
      ({ key: k, shiftKey, preventDefault: vi.fn() }) as unknown as KeyboardEvent;
    cmp.onBoxKey(key('ArrowRight'));
    expect(cmp.crop().x).toBe(110);
    cmp.onBoxKey(key('ArrowDown', true));
    expect(cmp.crop().h).toBe(650);
    const other = key('a');
    cmp.onBoxKey(other);
    expect(other.preventDefault).not.toHaveBeenCalled();
  });

  it('saves the rendered crop and closes with the mode', async () => {
    const { cmp } = create();
    const blob = new Blob(['x'], { type: 'image/png' });
    vi.spyOn(cmp as unknown as { renderCrop: () => Promise<Blob> }, 'renderCrop').mockResolvedValue(blob);
    await cmp.save('replace');
    expect(save).toHaveBeenCalledWith(blob, 'replace');
    expect(close).toHaveBeenCalledWith('replace');
    expect(cmp.saving()).toBeNull();
  });

  it('stays open with an error when saving fails, and can be cancelled afterwards', async () => {
    const { cmp } = create({ save: vi.fn(() => throwError(() => new Error('nope'))) });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(cmp as unknown as { renderCrop: () => Promise<Blob> }, 'renderCrop').mockResolvedValue(new Blob());
    await cmp.save('copy');
    expect(close).not.toHaveBeenCalled();
    expect(cmp.saveError()).toContain('Couldn’t save');
    expect(dialogRef.disableClose).toBe(false);
    cmp.cancel();
    expect(close).toHaveBeenCalledWith();
  });

  it('shows a message when the photo cannot load', () => {
    const { fixture, cmp } = create();
    cmp.onImageError();
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[role="alert"]')?.textContent).toContain('couldn’t be loaded');
  });
});

describe('crop output helpers', () => {
  it('keeps PNG and WebP, and uses JPEG for anything else', () => {
    expect(outputType('/api/image/a.PNG')).toBe('image/png');
    expect(outputType('/api/image/a.webp#t=1')).toBe('image/webp');
    expect(outputType('/api/image/a.jpeg')).toBe('image/jpeg');
    expect(outputType('/api/image/a.heic')).toBe('image/jpeg');
  });

  it('names the upload after the encoded type', () => {
    expect(cropFileName(new Blob([], { type: 'image/webp' }))).toMatch(/^cropped-\d+\.webp$/);
    expect(cropFileName(new Blob([], { type: 'image/png' }))).toMatch(/\.png$/);
    expect(cropFileName(new Blob([], { type: 'image/jpeg' }))).toMatch(/\.jpg$/);
  });
});
