import {
  ChangeDetectionStrategy, Component, DestroyRef, TemplateRef, ViewContainerRef,
  computed, effect, inject, input, signal, untracked, viewChild,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { concatMap, forkJoin, from } from 'rxjs';
import { ChapterPhoto } from '@shared/models/chapter.model';
import { proxyImageUrl } from '@app/core/utils/image-proxy';
import { prepareImageForUpload } from '@app/core/utils/prepare-upload';
import { EntityService } from '@app/features/entities/entity.service';
import { ConfirmDialogComponent, ConfirmDialogData } from '@app/shared/confirm-dialog/confirm-dialog';
import { ChapterService } from '../../chapter.service';
import { chapterPhotoFiles, isTextEntryTarget } from './chapter-photo-files';

/**
 * The chapter editor's photo tab: reference photos attached to the chapter.
 * Photos come in from the file picker, a drag-and-drop onto the panel, or a
 * paste from the clipboard; a thumbnail opens a lightbox that pages through
 * them all, the way the entity gallery does.
 */
@Component({
  selector: 'app-chapter-photos-panel',
  imports: [MatButtonModule, MatIconModule, MatTooltipModule, MatProgressSpinnerModule],
  templateUrl: './chapter-photos-panel.html',
  styleUrl: './chapter-photos-panel.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:paste)': 'onDocumentPaste($event)',
    '(document:keydown)': 'onLightboxKey($event)',
  },
})
export class ChapterPhotosPanelComponent {
  private chapterService = inject(ChapterService);
  private entityService = inject(EntityService);
  private snackBar = inject(MatSnackBar);
  private dialog = inject(MatDialog);
  private overlay = inject(Overlay);
  private viewContainerRef = inject(ViewContainerRef);

  readonly chapterId = input.required<string>();
  /** True while this tab is the one on show — a paste only lands here then. */
  readonly active = input(false);

  readonly photos = signal<ChapterPhoto[]>([]);
  readonly loading = signal(false);
  /** How many photos are on their way up. */
  readonly uploadingCount = signal(0);
  readonly dragOver = signal(false);
  /** One placeholder tile per photo still uploading. */
  readonly uploadingSlots = computed(() => Array.from({ length: this.uploadingCount() }, (_, i) => i));

  readonly lightboxIndex = signal(-1);
  readonly lightboxLoaded = signal(false);
  readonly slideDir = signal<'next' | 'prev'>('next');
  /** Bumped on every page so the slide-in animation replays. */
  readonly lightboxKey = signal(0);
  readonly deleting = signal(false);
  readonly lightboxOpen = computed(() => this.lightboxIndex() >= 0);
  readonly currentPhoto = computed(() => this.photos()[this.lightboxIndex()] ?? null);

  private lightboxTemplate = viewChild.required<TemplateRef<unknown>>('lightbox');
  private overlayRef: OverlayRef | null = null;

  constructor() {
    effect(() => {
      const id = this.chapterId();
      untracked(() => this.load(id));
    });
    inject(DestroyRef).onDestroy(() => this.detachLightbox());
  }

  proxyUrl(url: string | undefined): string {
    return proxyImageUrl(url) ?? '';
  }

  private load(chapterId: string): void {
    this.closeLightbox();
    this.photos.set([]);
    this.loading.set(true);
    this.chapterService.getPhotos(chapterId).subscribe({
      next: photos => {
        // A chapter switch while this was in flight wins.
        if (chapterId !== this.chapterId()) return;
        this.photos.set(photos);
        this.loading.set(false);
      },
      error: () => {
        if (chapterId === this.chapterId()) this.loading.set(false);
      },
    });
  }

  // ── Adding photos ──────────────────────────────────────────────────────

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const picked = Array.from(input.files ?? []);
    input.value = '';
    this.addFiles(picked);
  }

  onDragOver(event: DragEvent): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    this.dragOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    const related = event.relatedTarget as Node | null;
    if (!(event.currentTarget as HTMLElement).contains(related)) this.dragOver.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
    this.addFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  /**
   * A paste of an image while the photo tab is showing attaches it — unless
   * the paste is going into the chapter text or another field, which keeps it.
   */
  onDocumentPaste(event: ClipboardEvent): void {
    if (!this.active() || this.lightboxOpen()) return;
    if (isTextEntryTarget(event.target)) return;
    const files = chapterPhotoFiles(event.clipboardData?.files);
    if (!files.length) return;
    event.preventDefault();
    this.upload(files);
  }

  private addFiles(picked: File[]): void {
    const files = chapterPhotoFiles(picked);
    if (files.length) this.upload(files);
    else if (picked.length) this.snackBar.open('Only image files can be added', undefined, { duration: 3000 });
  }

  private upload(files: File[]): void {
    const chapterId = this.chapterId();
    this.uploadingCount.update(n => n + files.length);
    // Shrunk in the browser first — see prepareImageForUpload().
    from(Promise.all(files.map(f => prepareImageForUpload(f)))).pipe(
      concatMap(prepared => forkJoin(prepared.map(f => this.entityService.uploadThumbnail(f)))),
      concatMap(uploaded => this.chapterService.addPhotos(chapterId, uploaded)),
    ).subscribe({
      next: photos => {
        if (chapterId === this.chapterId()) this.photos.set(photos);
      },
      error: (err: HttpErrorResponse) => {
        this.uploadingCount.update(n => Math.max(0, n - files.length));
        const reason = typeof err?.error?.error === 'string' ? err.error.error : 'Upload failed';
        this.snackBar.open(reason, undefined, { duration: 4000 });
      },
      complete: () => this.uploadingCount.update(n => Math.max(0, n - files.length)),
    });
  }

  // ── Lightbox ───────────────────────────────────────────────────────────

  openLightbox(index: number): void {
    this.show(index, 'next');
    if (this.overlayRef) return;
    // Hosted in the CDK overlay container so it covers the whole window, not
    // just the sidebar (which is transformed on mobile and clips fixed children).
    this.overlayRef = this.overlay.create({
      positionStrategy: this.overlay.position().global(),
      width: '100vw',
      height: '100vh',
      scrollStrategy: this.overlay.scrollStrategies.block(),
    });
    this.overlayRef.attach(new TemplatePortal(this.lightboxTemplate(), this.viewContainerRef));
    setTimeout(() => this.overlayRef?.overlayElement.querySelector<HTMLElement>('.cp-lightbox-content')?.focus());
  }

  closeLightbox(): void {
    this.lightboxIndex.set(-1);
    this.detachLightbox();
  }

  private detachLightbox(): void {
    this.overlayRef?.dispose();
    this.overlayRef = null;
  }

  next(): void {
    const total = this.photos().length;
    if (total) this.show((this.lightboxIndex() + 1) % total, 'next');
  }

  prev(): void {
    const total = this.photos().length;
    if (total) this.show((this.lightboxIndex() - 1 + total) % total, 'prev');
  }

  private show(index: number, dir: 'next' | 'prev'): void {
    this.lightboxIndex.set(index);
    this.slideDir.set(dir);
    this.lightboxLoaded.set(false);
    this.lightboxKey.update(k => k + 1);
  }

  /** Arrow keys page and Escape closes, without the lightbox needing focus first. */
  onLightboxKey(event: KeyboardEvent): void {
    if (!this.lightboxOpen()) return;
    if (isTextEntryTarget(event.target)) return;
    // A dialog opened over the lightbox (the delete confirmation) keeps its keys.
    if ((event.target as HTMLElement | null)?.closest?.('mat-dialog-container')) return;
    if (event.key === 'ArrowRight') this.next();
    else if (event.key === 'ArrowLeft') this.prev();
    else if (event.key === 'Escape') this.closeLightbox();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  private swipeStartX = 0;
  private swipeStartY = 0;

  onTouchStart(event: TouchEvent): void {
    const t = event.touches[0];
    if (!t) return;
    this.swipeStartX = t.clientX;
    this.swipeStartY = t.clientY;
  }

  onTouchEnd(event: TouchEvent): void {
    if (this.photos().length < 2) return;
    const t = event.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - this.swipeStartX;
    const dy = t.clientY - this.swipeStartY;
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (dx < 0) this.next(); else this.prev();
  }

  deleteCurrent(): void {
    const photo = this.currentPhoto();
    if (!photo || this.deleting()) return;
    this.dialog.open<ConfirmDialogComponent, ConfirmDialogData, boolean>(ConfirmDialogComponent, {
      data: { title: 'Remove photo', message: 'Remove this photo from the chapter? This cannot be undone.', confirm: 'Remove' },
    }).afterClosed().subscribe(ok => {
      if (!ok) return;
      const chapterId = this.chapterId();
      const index = this.lightboxIndex();
      this.deleting.set(true);
      this.chapterService.removePhoto(chapterId, photo.url).subscribe({
        next: photos => {
          this.deleting.set(false);
          if (chapterId !== this.chapterId()) return;
          this.photos.set(photos);
          if (!photos.length) this.closeLightbox();
          else if (this.lightboxOpen()) this.show(Math.min(index, photos.length - 1), 'next');
        },
        error: () => {
          this.deleting.set(false);
          this.snackBar.open('Could not remove the photo', undefined, { duration: 4000 });
        },
      });
    });
  }
}
