import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialog, MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { EntityPhoto, isVideoUrl } from '@shared/models/entity.model';
import { VideoPlayer } from '@app/shared/video-player/video-player';

export interface PhotoLightboxData {
  /** Shown in the footer and used as the alt text when a photo has no caption. */
  title: string;
  photos: Pick<EntityPhoto, 'url' | 'caption'>[];
  /** Which photo to open on. */
  index: number;
}

/**
 * A full-screen photo/video viewer that opens over whatever page is showing,
 * so the page underneath (e.g. the chapter editor) keeps its state.
 */
export function openPhotoLightbox(dialog: MatDialog, data: PhotoLightboxData): MatDialogRef<PhotoLightboxDialog> {
  return dialog.open(PhotoLightboxDialog, {
    data,
    panelClass: 'photo-lightbox-panel',
    backdropClass: 'photo-lightbox-backdrop',
    width: '100vw',
    height: '100dvh',
    maxWidth: '100vw',
    maxHeight: '100dvh',
    autoFocus: 'dialog',
    ariaLabel: `${data.title} photos`,
  });
}

@Component({
  selector: 'app-photo-lightbox-dialog',
  imports: [MatButtonModule, MatIconModule, MatTooltipModule, VideoPlayer],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(click)': 'close()',
    '(document:keydown)': 'onKey($event)',
    '(touchstart)': 'onTouchStart($event)',
    '(touchend)': 'onTouchEnd($event)',
  },
  template: `
    @if (current(); as photo) {
      <button mat-icon-button class="plb-close" (click)="close()" matTooltip="Close" aria-label="Close">
        <mat-icon>close</mat-icon>
      </button>

      @if (count() > 1) {
        <button mat-icon-button class="plb-nav plb-prev" (click)="$event.stopPropagation(); prev()" matTooltip="Previous" aria-label="Previous photo">
          <mat-icon>chevron_left</mat-icon>
        </button>
      }

      @for (_ of [key()]; track _) {
        <div class="plb-media" [class]="'plb-media slide-' + dir()" (click)="$event.stopPropagation()">
          @if (isVideo(photo.url)) {
            <app-video-player class="plb-image" [src]="proxyUrl(photo.url)"
                              [ariaLabel]="photo.caption || data.title"></app-video-player>
          } @else {
            <img class="plb-image" [src]="proxyUrl(photo.url)" [alt]="photo.caption || data.title" />
          }
        </div>
      }

      @if (count() > 1) {
        <button mat-icon-button class="plb-nav plb-next" (click)="$event.stopPropagation(); next()" matTooltip="Next" aria-label="Next photo">
          <mat-icon>chevron_right</mat-icon>
        </button>
      }

      <div class="plb-footer" (click)="$event.stopPropagation()">
        <span class="plb-title">{{ data.title }}</span>
        @if (photo.caption) {
          <span class="plb-caption">{{ photo.caption }}</span>
        }
        <span class="plb-counter" aria-live="polite">{{ index() + 1 }} / {{ count() }}</span>
      </div>
    }
  `,
  styles: `
    :host {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      color: #fff;
      outline: none;
    }
    .plb-media {
      width: 100%;
      max-height: 85vh;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .plb-media.slide-next { animation: plb-from-right 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94) both; }
    .plb-media.slide-prev { animation: plb-from-left 0.3s cubic-bezier(0.25, 0.46, 0.45, 0.94) both; }
    @keyframes plb-from-right { from { transform: translateX(60px); opacity: 0; } to { transform: none; opacity: 1; } }
    @keyframes plb-from-left { from { transform: translateX(-60px); opacity: 0; } to { transform: none; opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .plb-media { animation: none !important; } }
    .plb-image {
      max-width: 100%;
      max-height: 85vh;
      object-fit: contain;
      display: block;
    }
    app-video-player.plb-image { width: 100%; background: #000; }
    .plb-nav {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      color: #fff;
      background: rgba(0, 0, 0, 0.5);
      z-index: 1;
      &:hover { background: rgba(0, 0, 0, 0.75); }
    }
    .plb-prev { left: 8px; }
    .plb-next { right: 8px; }
    .plb-close {
      position: absolute;
      top: 8px;
      right: 8px;
      color: #fff;
      z-index: 1;
    }
    .plb-footer {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-top: 10px;
      font-size: 0.9rem;
      flex-wrap: wrap;
      justify-content: center;
    }
    .plb-title { font-weight: 600; }
    .plb-caption { color: rgba(255, 255, 255, 0.85); }
    .plb-counter { color: rgba(255, 255, 255, 0.8); font-size: 0.8rem; }
  `,
})
export class PhotoLightboxDialog {
  readonly data = inject<PhotoLightboxData>(MAT_DIALOG_DATA);
  private dialogRef = inject(MatDialogRef<PhotoLightboxDialog>);

  readonly count = computed(() => this.data.photos.length);
  readonly index = signal(Math.min(Math.max(this.data.index, 0), Math.max(this.data.photos.length - 1, 0)));
  readonly current = computed(() => this.data.photos[this.index()] ?? null);
  /** Bumped on every page so the media element re-renders and replays its slide-in. */
  readonly key = signal(0);
  readonly dir = signal<'next' | 'prev'>('next');
  private touchStartX = 0;
  private touchFromVideo = false;

  next(): void { this.page(1); }
  prev(): void { this.page(-1); }

  private page(step: 1 | -1): void {
    const n = this.count();
    if (n < 2) return;
    this.dir.set(step === 1 ? 'next' : 'prev');
    this.index.update(i => (i + step + n) % n);
    this.key.update(k => k + 1);
  }

  close(): void { this.dialogRef.close(); }

  onKey(event: KeyboardEvent): void {
    // Arrow keys seek inside a focused video player — don't also page.
    if (this.isFromVideoPlayer(event)) return;
    if (event.key === 'ArrowLeft') { this.prev(); event.preventDefault(); }
    else if (event.key === 'ArrowRight') { this.next(); event.preventDefault(); }
  }

  onTouchStart(event: TouchEvent): void {
    this.touchFromVideo = this.isFromVideoPlayer(event);
    this.touchStartX = event.changedTouches[0].clientX;
  }

  onTouchEnd(event: TouchEvent): void {
    if (this.touchFromVideo) return;
    const delta = event.changedTouches[0].clientX - this.touchStartX;
    if (Math.abs(delta) < 40) return;
    if (delta < 0) this.next(); else this.prev();
  }

  isVideo(url: string): boolean { return isVideoUrl(url); }

  proxyUrl(url: string): string | null {
    const filename = url.split('/').pop();
    return filename ? `/api/image/${filename}` : null;
  }

  private isFromVideoPlayer(event: Event): boolean {
    return (event.target as HTMLElement | null)?.closest('[data-vp-controls], [data-vp-scrub]') != null;
  }
}
