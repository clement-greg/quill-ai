import {
  ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, computed, inject, signal, viewChild,
} from '@angular/core';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatTooltipModule } from '@angular/material/tooltip';
import { Observable, firstValueFrom } from 'rxjs';
import {
  HANDLES, Handle, Rect, Size, drawRect, fitRatio, initialRect, moveRect, resizeRect, toPixelRect,
} from './crop-geometry';

export type CropSaveMode = 'copy' | 'replace';

export interface PhotoCropperData {
  /** Same-origin URL of the image (the /api/image proxy), so the canvas isn't tainted. */
  src: string;
  /** Alt text for the image. */
  title: string;
  /** Stores the cropped image. The dialog stays open, showing progress, until it completes. */
  save: (blob: Blob, mode: CropSaveMode) => Observable<unknown>;
}

interface AspectOption { label: string; ratio: number | 'original' | null; }

export const ASPECT_OPTIONS: AspectOption[] = [
  { label: 'Free', ratio: null },
  { label: 'Original', ratio: 'original' },
  { label: 'Square', ratio: 1 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '3:4', ratio: 3 / 4 },
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
];

/** Smallest crop, in screen pixels — big enough to still grab on a phone. */
const MIN_CROP_PX = 40;
/** A drag outside the crop shorter than this (screen px) is a tap and keeps the crop. */
const TAP_SLOP_PX = 6;
/** iOS Safari refuses canvases much past 16.7 MP; scale the output down to stay under it. */
const MAX_CANVAS_PIXELS = 16_000_000;

type Gesture =
  | { kind: 'move' | 'draw'; pointerId: number; startX: number; startY: number; start: Rect; anchor: { x: number; y: number } }
  | { kind: 'resize'; pointerId: number; startX: number; startY: number; start: Rect; handle: Handle };

/** Opens the cropper full-screen. Closes with the mode that was saved, or undefined if cancelled. */
export function openPhotoCropper(
  dialog: MatDialog, data: PhotoCropperData,
): MatDialogRef<PhotoCropperDialog, CropSaveMode | undefined> {
  return dialog.open(PhotoCropperDialog, {
    data,
    panelClass: 'photo-cropper-panel',
    backdropClass: 'photo-lightbox-backdrop',
    width: '100vw',
    height: '100dvh',
    maxWidth: '100vw',
    maxHeight: '100dvh',
    autoFocus: 'dialog',
    ariaLabel: 'Crop photo',
  });
}

/**
 * Full-screen, touch-first crop editor. Drag inside the crop to move it, drag a
 * corner or edge handle to resize it, or drag on the photo outside it to draw a
 * new one. Built on pointer events, so mouse, pen and touch all behave the same.
 * The keyboard can do it too: arrows move the crop, Shift+arrows resize it.
 */
@Component({
  selector: 'app-photo-cropper-dialog',
  imports: [MatButtonModule, MatIconModule, MatProgressSpinnerModule, MatTooltipModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './photo-cropper-dialog.html',
  styleUrl: './photo-cropper-dialog.scss',
})
export class PhotoCropperDialog {
  readonly data = inject<PhotoCropperData>(MAT_DIALOG_DATA);
  private dialogRef = inject<MatDialogRef<PhotoCropperDialog, CropSaveMode | undefined>>(MatDialogRef);
  private destroyRef = inject(DestroyRef);

  private stage = viewChild.required<ElementRef<HTMLElement>>('stage');
  private img = viewChild.required<ElementRef<HTMLImageElement>>('img');

  readonly handles = HANDLES;
  readonly aspectOptions = ASPECT_OPTIONS;

  /** Natural size of the image; null until it has loaded. */
  readonly natural = signal<Size | null>(null);
  readonly loadError = signal(false);
  private stageSize = signal<Size>({ w: 0, h: 0 });
  readonly crop = signal<Rect>({ x: 0, y: 0, w: 0, h: 0 });
  readonly aspect = signal<AspectOption>(ASPECT_OPTIONS[0]);
  readonly dragging = signal(false);
  readonly saving = signal<CropSaveMode | null>(null);
  readonly saveError = signal<string | null>(null);
  private gesture: Gesture | null = null;

  /** Locked width/height ratio, or null for free cropping. */
  readonly ratio = computed<number | null>(() => {
    const r = this.aspect().ratio;
    const n = this.natural();
    if (r === 'original') return n ? n.w / n.h : null;
    return r;
  });

  /** Screen pixels per image pixel, fitting the whole photo in the stage. */
  readonly scale = computed(() => {
    const n = this.natural();
    const s = this.stageSize();
    if (!n || s.w <= 0 || s.h <= 0) return 0;
    return Math.min(s.w / n.w, s.h / n.h);
  });

  readonly display = computed(() => {
    const n = this.natural();
    const k = this.scale();
    return n ? { w: n.w * k, h: n.h * k } : { w: 0, h: 0 };
  });

  readonly cropDisplay = computed(() => {
    const r = this.crop();
    const k = this.scale();
    return { x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k };
  });

  readonly pixelSize = computed(() => {
    const n = this.natural();
    return n ? toPixelRect(this.crop(), n) : null;
  });

  constructor() {
    afterNextRender(() => {
      const el = this.stage().nativeElement;
      const measure = () => this.stageSize.set({ w: el.clientWidth, h: el.clientHeight });
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      this.destroyRef.onDestroy(() => observer.disconnect());
    });
  }

  onImageLoad(): void {
    const el = this.img().nativeElement;
    const n = { w: el.naturalWidth, h: el.naturalHeight };
    this.natural.set(n);
    this.crop.set(initialRect(n, this.ratio()));
  }

  onImageError(): void {
    this.loadError.set(true);
  }

  setAspect(option: AspectOption): void {
    this.aspect.set(option);
    const n = this.natural();
    if (n) this.crop.set(fitRatio(this.crop(), this.ratio(), n));
  }

  reset(): void {
    this.aspect.set(ASPECT_OPTIONS[0]);
    const n = this.natural();
    if (n) this.crop.set(initialRect(n, null));
  }

  private minCrop(): number {
    const k = this.scale();
    return k > 0 ? MIN_CROP_PX / k : 1;
  }

  // ── Pointer gestures ──────────────────────────────────────────────────────

  onPointerDown(event: PointerEvent): void {
    const n = this.natural();
    const k = this.scale();
    if (!n || k <= 0 || this.saving() || this.gesture) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    const target = event.target as HTMLElement;
    const frame = event.currentTarget as HTMLElement;
    const handle = target.closest<HTMLElement>('[data-handle]')?.dataset['handle'] as Handle | undefined;
    const common = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, start: this.crop() };

    if (handle) {
      this.gesture = { ...common, kind: 'resize', handle };
    } else {
      const rect = frame.getBoundingClientRect();
      const anchor = {
        x: Math.min(Math.max((event.clientX - rect.left) / k, 0), n.w),
        y: Math.min(Math.max((event.clientY - rect.top) / k, 0), n.h),
      };
      this.gesture = { ...common, kind: target.closest('.pc-box') ? 'move' : 'draw', anchor };
    }
    frame.setPointerCapture?.(event.pointerId);
    this.dragging.set(true);
    event.preventDefault();
  }

  onPointerMove(event: PointerEvent): void {
    const g = this.gesture;
    const n = this.natural();
    if (!g || !n || event.pointerId !== g.pointerId) return;
    const k = this.scale();
    const dx = (event.clientX - g.startX) / k;
    const dy = (event.clientY - g.startY) / k;

    if (g.kind === 'move') {
      this.crop.set(moveRect(g.start, dx, dy, n));
    } else if (g.kind === 'resize') {
      this.crop.set(resizeRect(g.start, g.handle, dx, dy, n, this.ratio(), this.minCrop()));
    } else if (Math.hypot(event.clientX - g.startX, event.clientY - g.startY) >= TAP_SLOP_PX) {
      this.crop.set(drawRect(g.anchor, dx, dy, n, this.ratio(), this.minCrop()));
    }
    event.preventDefault();
  }

  onPointerUp(event: PointerEvent): void {
    if (!this.gesture || event.pointerId !== this.gesture.pointerId) return;
    this.gesture = null;
    this.dragging.set(false);
  }

  // ── Keyboard ──────────────────────────────────────────────────────────────

  onBoxKey(event: KeyboardEvent): void {
    const n = this.natural();
    if (!n || this.saving()) return;
    const step = Math.max(1, Math.round(Math.max(n.w, n.h) / 100));
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step],
    };
    const delta = moves[event.key];
    if (!delta) return;
    const [dx, dy] = delta;
    this.crop.update(r => event.shiftKey
      ? resizeRect(r, 'se', dx, dy, n, this.ratio(), this.minCrop())
      : moveRect(r, dx, dy, n));
    event.preventDefault();
  }

  // ── Saving ────────────────────────────────────────────────────────────────

  cancel(): void {
    if (!this.saving()) this.dialogRef.close();
  }

  async save(mode: CropSaveMode): Promise<void> {
    const n = this.natural();
    if (!n || this.saving()) return;
    this.saving.set(mode);
    this.saveError.set(null);
    this.dialogRef.disableClose = true;
    try {
      const blob = await this.renderCrop(toPixelRect(this.crop(), n));
      await firstValueFrom(this.data.save(blob, mode));
      this.dialogRef.close(mode);
    } catch (err) {
      console.error('Crop save failed:', err);
      this.saveError.set('Couldn’t save the cropped photo. Please try again.');
    } finally {
      this.saving.set(null);
      this.dialogRef.disableClose = false;
    }
  }

  private renderCrop(r: Rect): Promise<Blob> {
    const down = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / (r.w * r.h)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(r.w * down));
    canvas.height = Math.max(1, Math.round(r.h * down));
    const ctx = canvas.getContext('2d');
    if (!ctx) return Promise.reject(new Error('Canvas 2D context unavailable'));
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.img().nativeElement, r.x, r.y, r.w, r.h, 0, 0, canvas.width, canvas.height);
    const type = outputType(this.data.src);
    return new Promise((resolve, reject) =>
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Could not encode the crop'))), type, 0.92));
  }
}

/** Keep PNG and WebP sources in their format (and transparency); everything else saves as JPEG. */
export function outputType(src: string): string {
  const ext = src.split(/[?#]/)[0].split('.').pop()?.toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

/** A filename for the upload whose extension matches what the browser actually encoded. */
export function cropFileName(blob: Blob): string {
  const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
  return `cropped-${Date.now()}.${ext}`;
}
