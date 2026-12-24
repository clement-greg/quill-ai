import {
  Component,
  inject,
  signal,
  computed,
  effect,
  afterEveryRender,
  afterNextRender,
  ChangeDetectionStrategy,
  ElementRef,
  Injector,
  OnInit,
  OnDestroy,
  ViewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { map } from 'rxjs/operators';
import { forkJoin, from } from 'rxjs';
import { concatMap, switchMap } from 'rxjs/operators';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatSelectModule } from '@angular/material/select';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { CdkDrag, CdkDragDrop, CdkDragHandle, CdkDropList } from '@angular/cdk/drag-drop';
import { v4 as uuidv4 } from 'uuid';
import { Entity } from '@shared/models/entity.model';
import { EntityPanelService } from '../entity-panel.service';
import { EntityService } from '../entity.service';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { HeaderService } from '@app/core/services/header.service';
import { MapPanelService } from '@app/features/maps/map-panel.service';
import { galleryMediaFrom } from '@app/core/utils/gallery-media';
import { EntityDetailComponent } from '../entity-detail/entity-detail';
import { EntityEditComponent } from '../entity-edit/entity-edit';
import { EntityCollageComponent } from './entity-collage';

@Component({
  selector: 'app-entity-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatSelectModule,
    MatTooltipModule,
    MatProgressSpinnerModule,
    CdkDrag,
    CdkDragHandle,
    CdkDropList,
    EntityDetailComponent,
    EntityEditComponent,
    EntityCollageComponent,
  ],
  templateUrl: './entity-page.html',
  styleUrl: './entity-page.scss',
  host: {
    '(document:keydown)': 'onDocumentKeyDown($event)',
  },
})
export class EntityPageComponent implements OnInit, OnDestroy {
  protected panel = inject(EntityPanelService);
  private entityService = inject(EntityService);
  private seriesContext = inject(SeriesContextService);
  private headerService = inject(HeaderService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private dialog = inject(MatDialog);
  protected mapPanel = inject(MapPanelService);
  private injector = inject(Injector);
  @ViewChild('searchInput') private searchInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild('entityListPanel') private entityListPanelRef?: ElementRef<HTMLElement>;
  private lastScrolledEntityId = '';

  selectedEntityId = toSignal(
    this.route.paramMap.pipe(map(p => p.get('id')))
  );

  showPanel = signal(false);
  isCollapsed = computed(() => !!this.selectedEntityId());
  // Browsing = nothing selected and not editing; on mobile the content panel
  // is hidden in this state so the entity list gets the full viewport.
  isBrowsing = computed(() =>
    !this.selectedEntityId() && !(this.isEditMode() && this.editingEntity())
  );
  isEditMode = signal(false);
  editingEntity = signal<Entity | null>(null);
  isNewEntity = signal(false);
  uploadingEntityId = signal<string | null>(null);
  dragOverEntityId = signal<string | null>(null);
  detailRefreshTrigger = signal(0);

  mentionCounts = signal<Record<string, number>>({});
  private mentionCountsSeriesId: string | null = null;

  collageEntities = computed(() => {
    const narrator = this.panel.narrator();
    const list = this.panel.entityList();
    return narrator ? [narrator, ...list] : list;
  });

  // ── Type-to-search ──
  // The box has no button: it appears when the user starts typing while browsing.
  searchOpen = signal(false);
  searchQuery = signal('');
  private searchTerm = computed(() =>
    this.isBrowsing() && this.searchOpen() ? this.searchQuery().trim().toLowerCase() : ''
  );
  isSearching = computed(() => this.searchTerm().length > 0);

  visibleNarrator = computed(() => {
    const narrator = this.panel.narrator();
    return narrator && this.matchesSearch(narrator) ? narrator : null;
  });
  visibleEntities = computed(() => this.panel.entityList().filter(e => this.matchesSearch(e)));
  visibleGroups = computed(() =>
    this.panel.entityGroups()
      .map(g => ({ ...g, entities: g.entities.filter(e => this.matchesSearch(e)) }))
      .filter(g => g.entities.length > 0)
  );
  visibleCollageEntities = computed(() => this.collageEntities().filter(e => this.matchesSearch(e)));
  /** Everything the search currently matches in the view being browsed. */
  searchResults = computed(() =>
    this.panel.showingArchived() ? this.visibleEntities() : this.visibleCollageEntities()
  );

  constructor() {
    effect(() => {
      const seriesId = this.panel.seriesId();
      if (!seriesId || seriesId === this.mentionCountsSeriesId) return;
      this.mentionCountsSeriesId = seriesId;
      this.entityService.getMentionCounts(seriesId).subscribe({
        next: ({ counts }) => this.mentionCounts.set(counts),
        error: () => this.mentionCounts.set({}),
      });
    });

    afterEveryRender(() => {
      const id = this.selectedEntityId() ?? '';
      if (!id || id === this.lastScrolledEntityId) return;
      const panel = this.entityListPanelRef?.nativeElement;
      const selected = panel?.querySelector<HTMLElement>('.avatar-btn--selected');
      if (!panel || !selected) return;
      this.lastScrolledEntityId = id;
      const panelRect = panel.getBoundingClientRect();
      const btnRect = selected.getBoundingClientRect();
      const targetLeft = panel.scrollLeft + btnRect.left - panelRect.left - panel.clientWidth / 2 + btnRect.width / 2;
      panel.scrollTo({ left: targetLeft, behavior: 'smooth' });
    });
  }

  ngOnInit(): void {
    this.headerService.setPage('Entities');
    // /entities and /entities/:id are separate routes, so selecting an entity
    // recreates this component. The routed entity's own series always wins:
    // the panel must show the series the visible entity belongs to, not
    // whatever series was last in context elsewhere in the app.
    const entityId = this.route.snapshot.paramMap.get('id');
    if (!entityId) {
      this.applySeries(this.panel.seriesId() ?? this.seriesContext.currentSeriesId());
      return;
    }
    const loaded = [this.panel.narrator(), ...this.panel.entityList()]
      .find(e => e?.id === entityId);
    if (loaded) {
      this.applySeries(loaded.seriesId);
      return;
    }
    // Arriving directly at /entities/:id: fetch the entity to derive its series.
    this.entityService.getById(entityId).subscribe({
      next: (entity) => this.applySeries(entity.seriesId),
      error: () => this.applySeries(this.panel.seriesId() ?? this.seriesContext.currentSeriesId()),
    });
  }

  /** Seeds the panel and the app-wide series context with the given series. */
  private applySeries(seriesId: string | null): void {
    if (seriesId) {
      this.seriesContext.set(seriesId);
    }
    if (this.panel.allSeries().length === 0) {
      this.panel.loadAllSeries(seriesId);
    } else if (seriesId) {
      this.panel.selectSeries(seriesId);
    }
  }

  onDocumentKeyDown(event: KeyboardEvent): void {
    if (!this.isBrowsing() || event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // Leave typing alone when it belongs to a field, a dropdown or a dialog.
    if (this.dialog.openDialogs.length > 0) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="listbox"], [role="menu"]')) return;

    if (event.key === 'Escape') {
      if (this.searchOpen()) this.closeSearch();
      return;
    }
    // Printable characters only. A leading space scrolls or presses a button.
    if (event.key.length !== 1 || (event.key === ' ' && !this.searchOpen())) return;

    event.preventDefault();
    this.searchQuery.update(q => q + event.key);
    this.searchOpen.set(true);
    afterNextRender(() => this.searchInputRef?.nativeElement.focus(), { injector: this.injector });
  }

  /** Enter opens the entity once the search has narrowed to exactly one. */
  onSearchEnter(): void {
    const results = this.searchResults();
    if (this.isSearching() && results.length === 1) this.selectEntity(results[0].id);
  }

  onSearchBlur(): void {
    if (!this.searchQuery().trim()) this.closeSearch();
  }

  closeSearch(): void {
    this.searchOpen.set(false);
    this.searchQuery.set('');
    // Let go of the keyboard now rather than when the box is removed on the next
    // render, so anything typed in between starts a new search.
    this.searchInputRef?.nativeElement.blur();
  }

  private matchesSearch(entity: Entity): boolean {
    const term = this.searchTerm();
    if (!term) return true;
    const names = [entity.isNarrator ? 'Narrator' : entity.name, entity.nickname, ...(entity.aliases ?? [])];
    return names.some(n => n?.toLowerCase().includes(term));
  }

  changeSeries(seriesId: string): void {
    this.closeSearch();
    this.panel.selectSeries(seriesId);
    this.seriesContext.set(seriesId);
  }

  ngOnDestroy(): void {
    this.headerService.clear();
  }

  selectEntity(entityId: string): void {
    if (this.selectedEntityId() === entityId) {
      this.router.navigate(['/entities']);
    } else {
      this.router.navigate(['/entities', entityId]);
    }
  }

  addEntity(): void {
    const seriesId = this.panel.seriesId();
    if (!seriesId) return;
    const entity: Entity = { id: uuidv4(), name: '', type: 'PERSON', seriesId };
    this.closeSearch();
    this.isNewEntity.set(true);
    this.editingEntity.set(entity);
    this.isEditMode.set(true);
    // Navigate to /entities (no selection) so full list shows while creating
    this.router.navigate(['/entities']);
  }

  onEditRequested(): void {
    const id = this.selectedEntityId();
    if (!id) return;
    const fromList =
      this.panel.entityList().find(e => e.id === id) ??
      (this.panel.narrator()?.id === id ? this.panel.narrator() : null);
    if (fromList) {
      this.isNewEntity.set(false);
      this.editingEntity.set({ ...fromList });
      this.isEditMode.set(true);
    } else {
      this.entityService.getById(id).subscribe(entity => {
        this.isNewEntity.set(false);
        this.editingEntity.set({ ...entity });
        this.isEditMode.set(true);
      });
    }
  }

  onSave(entity: Entity): void {
    if (this.isNewEntity()) {
      this.entityService.create(entity).subscribe({
        next: (created) => {
          this.panel.entityList.update(list => [...list, created]);
          this.isNewEntity.set(false);
          this.isEditMode.set(false);
          this.editingEntity.set(null);
          this.router.navigate(['/entities', created.id]);
        },
      });
    } else {
      this.entityService.update(entity).subscribe({
        next: (updated) => {
          if (updated.isNarrator) {
            this.panel.narrator.set(updated);
          } else {
            this.panel.entityList.update(list =>
              list.map(e => e.id === updated.id ? updated : e)
            );
          }
          this.isEditMode.set(false);
          this.editingEntity.set(null);
          this.detailRefreshTrigger.update(n => n + 1);
        },
      });
    }
  }

  /**
   * A photo change was saved while editing. Refresh the list so it shows the
   * new photo, but leave editingEntity alone — resetting it would wipe the
   * author's other unsaved edits in the form.
   */
  onPhotoSaved(saved: Entity): void {
    if (saved.isNarrator) {
      this.panel.narrator.set(saved);
    } else {
      this.panel.entityList.update(list => list.map(e => e.id === saved.id ? saved : e));
    }
  }

  onCancel(): void {
    this.isEditMode.set(false);
    this.editingEntity.set(null);
    this.isNewEntity.set(false);
  }

  onViewDetails(): void {
    this.isEditMode.set(false);
    this.editingEntity.set(null);
    this.isNewEntity.set(false);
  }

  onArchive(id: string): void {
    this.entityService.archive(id).subscribe({
      next: () => {
        this.panel.entityList.update(list => list.filter(e => e.id !== id));
        this.isEditMode.set(false);
        this.editingEntity.set(null);
        this.isNewEntity.set(false);
        this.router.navigate(['/entities']);
      },
    });
  }

  onUnarchive(id: string): void {
    this.entityService.unarchive(id).subscribe({
      next: () => {
        this.panel.entityList.update(list => list.filter(e => e.id !== id));
        this.isEditMode.set(false);
        this.editingEntity.set(null);
        this.isNewEntity.set(false);
        this.router.navigate(['/entities']);
      },
    });
  }

  onRefresh(): void {
    const entity = this.editingEntity();
    if (!entity?.id) return;
    this.entityService.getById(entity.id).subscribe({
      next: (fresh) => {
        this.editingEntity.set({ ...fresh });
        if (fresh.isNarrator) {
          this.panel.narrator.set(fresh);
        } else {
          this.panel.entityList.update(list =>
            list.map(e => e.id === fresh.id ? fresh : e)
          );
        }
      },
    });
  }

  onGroupDrop(type: string, event: CdkDragDrop<unknown>): void {
    this.panel.reorderWithinGroup(type, event.previousIndex, event.currentIndex);
  }

  onListDragOver(event: DragEvent): void {
    if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    const item = (event.target as HTMLElement).closest<HTMLElement>('[data-entity-id]');
    const id = item?.dataset['entityId'] ?? null;
    if (id !== this.dragOverEntityId()) this.dragOverEntityId.set(id);
  }

  onListDragLeave(event: DragEvent): void {
    const related = event.relatedTarget as Node | null;
    if (!(event.currentTarget as HTMLElement).contains(related)) {
      this.dragOverEntityId.set(null);
    }
  }

  onListDrop(event: DragEvent): void {
    event.preventDefault();
    const entityId = this.dragOverEntityId();
    this.dragOverEntityId.set(null);
    if (!entityId) return;
    const files = galleryMediaFrom(event.dataTransfer);
    if (files.length === 0) return;
    this.uploadFilesToEntity(entityId, files);
  }

  onCollageDrop(event: { entityId: string; files: File[] }): void {
    this.uploadFilesToEntity(event.entityId, event.files);
  }

  private uploadFilesToEntity(entityId: string, files: File[]): void {
    this.uploadingEntityId.set(entityId);
    forkJoin(files.map(f => this.entityService.uploadThumbnail(f))).pipe(
      switchMap(results =>
        from(results).pipe(
          concatMap(({ url, thumbnailUrl }) =>
            this.entityService.addPhoto(entityId, url, thumbnailUrl, true)
          )
        )
      )
    ).subscribe({
      next: (updated) => {
        this.panel.entityList.update(list => list.map(e => e.id === entityId ? updated : e));
        if (this.panel.narrator()?.id === entityId) this.panel.narrator.set(updated);
      },
      error: () => this.uploadingEntityId.set(null),
      complete: () => this.uploadingEntityId.set(null),
    });
  }

  togglePanel(): void {
    this.showPanel.update(v => !v);
  }

  groupLabel(type: string): string {
    return type.charAt(0) + type.slice(1).toLowerCase() + 's';
  }

  groupIcon(type: string): string {
    return type === 'PERSON' ? 'people' : type === 'PLACE' ? 'place' : 'category';
  }
}
