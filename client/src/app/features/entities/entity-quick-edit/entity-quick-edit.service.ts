import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Observable, Subject, Subscription, map, of } from 'rxjs';
import { Entity } from '@shared/models/entity.model';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { ConfirmDialogComponent } from '@app/shared/confirm-dialog/confirm-dialog';
import { EntityService } from '../entity.service';

const PREFS_KEY = 'quill-entity-panel';
const MIN_WIDTH = 340;
const MIN_HEIGHT = 200;

/** How the author left the panel; kept on this device between visits. */
interface EntityPanelPrefs {
  open: boolean;
  /** Size when shown at the side, and when shown along the bottom. */
  width: number;
  height: number;
  /** Last entity edited in each series, by series id. */
  lastEntity: Record<string, string>;
}

function loadPrefs(): EntityPanelPrefs {
  const defaults: EntityPanelPrefs = {
    open: false, width: 460, height: Math.round(window.innerHeight * 0.6), lastEntity: {},
  };
  try {
    return { ...defaults, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<EntityPanelPrefs>) };
  } catch {
    return defaults;
  }
}

/**
 * State of the panel for editing an entity over whatever page is open. It comes
 * back the way it was left, and never drops unsaved edits without asking.
 */
@Injectable({ providedIn: 'root' })
export class EntityQuickEditService {
  private readonly entityService = inject(EntityService);
  private readonly seriesContext = inject(SeriesContextService);
  private readonly dialog = inject(MatDialog);
  private readonly snackBar = inject(MatSnackBar);
  private readonly router = inject(Router);

  private readonly prefs = signal(loadPrefs());
  readonly isOpen = computed(() => this.prefs().open);
  readonly width = computed(() => this.prefs().width);
  readonly height = computed(() => this.prefs().height);

  /** The stored entity being edited; the form keeps the unsaved copy. */
  readonly entity = signal<Entity | null>(null);
  readonly loading = signal(false);
  readonly saving = signal(false);
  /** The author is choosing a different entity; any unsaved edits stay in the form meanwhile. */
  readonly choosing = signal(false);
  /** Set by the panel while the form has unsaved edits. */
  readonly dirty = signal(false);

  private readonly archivedSubject = new Subject<string>();
  /** Id of each entity archived from the panel. */
  readonly archived$ = this.archivedSubject.asObservable();
  private readonly photoSavedSubject = new Subject<Entity>();
  /** Each entity whose photo was changed from the panel. */
  readonly photoSaved$ = this.photoSavedSubject.asObservable();

  /** The series in view when the panel last chose an entity; undefined while off screen. */
  private followed: string | null | undefined;
  private request?: Subscription;

  constructor() {
    effect(() => localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs())));
    // The same entity may be saved from another screen.
    this.entityService.updated$.subscribe(saved => {
      if (saved.id === this.entity()?.id && !this.dirty()) this.entity.set(saved);
    });
  }

  /** Opens on the last entity edited in the current series, or a list to choose from. */
  open(): void {
    this.patch({ open: true });
    const seriesId = this.seriesContext.currentSeriesId();
    this.followed = seriesId;
    this.loadLast(seriesId);
  }

  /** Opens on a particular entity, asking first if that would drop unsaved edits. */
  edit(entityId: string): void {
    // The entities page has the full editor; two forms for one entity would fight.
    if (this.router.url.startsWith('/entities')) {
      void this.router.navigate(['/entities', entityId]);
      return;
    }
    if (this.isOpen() && this.dirty() && this.entity()?.id === entityId) {
      this.choosing.set(false);
      return;
    }
    this.confirmDiscard().subscribe(ok => {
      if (!ok) return;
      this.followed = this.seriesContext.currentSeriesId();
      this.patch({ open: true });
      this.load(entityId);
    });
  }

  toggle(): void {
    if (this.isOpen()) this.requestClose();
    else this.open();
  }

  requestClose(): void {
    this.confirmDiscard().subscribe(ok => {
      if (ok) this.close();
    });
  }

  /** Closes and drops any unsaved edits. */
  close(): void {
    this.request?.unsubscribe();
    this.patch({ open: false });
    this.clear();
  }

  /** Called by the panel, while on screen, with the series in view. */
  follow(seriesId: string | null): void {
    if (seriesId === this.followed) return;
    this.followed = seriesId;
    // Unsaved edits outrank keeping up with the page.
    if (this.dirty() || (seriesId && this.entity()?.seriesId === seriesId)) return;
    this.loadLast(seriesId);
  }

  /** Called when the panel leaves the screen, so it loads afresh next time. */
  unfollow(): void {
    this.followed = undefined;
    this.clear();
  }

  save(draft: Entity): void {
    if (this.saving()) return;
    this.saving.set(true);
    this.entityService.update(draft).subscribe({
      next: saved => {
        this.saving.set(false);
        if (this.entity()?.id === saved.id) this.entity.set(saved);
        this.snackBar.open(`Saved ${saved.name}`, undefined, { duration: 2000 });
      },
      error: () => {
        this.saving.set(false);
        this.snackBar.open('The changes could not be saved. Please try again.', 'OK', { duration: 5000 });
      },
    });
  }

  archive(id: string): void {
    this.entityService.archive(id).subscribe({
      next: () => {
        this.archivedSubject.next(id);
        this.clear();
      },
      error: () => this.snackBar.open('The entity could not be archived.', 'OK', { duration: 5000 }),
    });
  }

  unarchive(id: string): void {
    this.entityService.unarchive(id).subscribe({
      next: () => this.load(id),
      error: () => this.snackBar.open('The entity could not be restored.', 'OK', { duration: 5000 }),
    });
  }

  photoSaved(saved: Entity): void {
    this.photoSavedSubject.next(saved);
  }

  /** Fetches the stored entity again. */
  refresh(): void {
    const id = this.entity()?.id;
    if (!id) return;
    this.confirmDiscard().subscribe(ok => {
      if (ok) this.load(id);
    });
  }

  openFullPage(): void {
    const id = this.entity()?.id;
    if (!id) return;
    this.confirmDiscard().subscribe(ok => {
      if (!ok) return;
      this.close();
      void this.router.navigate(['/entities', id]);
    });
  }

  setWidth(px: number): void {
    this.patch({ width: Math.round(Math.max(MIN_WIDTH, px)) });
  }

  setHeight(px: number): void {
    this.patch({ height: Math.round(Math.max(MIN_HEIGHT, px)) });
  }

  private patch(changes: Partial<EntityPanelPrefs>): void {
    this.prefs.update(p => ({ ...p, ...changes }));
  }

  private clear(): void {
    this.entity.set(null);
    this.dirty.set(false);
    this.choosing.set(false);
    this.loading.set(false);
  }

  private confirmDiscard(): Observable<boolean> {
    if (!this.dirty()) return of(true);
    return this.dialog.open(ConfirmDialogComponent, {
      data: {
        title: 'Discard changes?',
        message: `Your changes to ${this.entity()?.name || 'this entity'} haven't been saved.`,
        confirm: 'Discard',
      },
      width: '360px',
    }).afterClosed().pipe(map(ok => !!ok));
  }

  private loadLast(seriesId: string | null): void {
    const lastId = this.prefs().lastEntity[seriesId ?? ''];
    if (lastId) this.load(lastId);
    else this.clear();
  }

  private load(id: string): void {
    this.request?.unsubscribe();
    this.clear();
    this.loading.set(true);
    this.request = this.entityService.getById(id).subscribe({
      next: entity => {
        this.loading.set(false);
        this.entity.set(entity);
        this.patch({ lastEntity: { ...this.prefs().lastEntity, [entity.seriesId]: entity.id } });
      },
      // Deleted or out of reach: offer the list instead.
      error: () => this.loading.set(false),
    });
  }
}
