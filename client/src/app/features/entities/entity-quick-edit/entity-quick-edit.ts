import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, untracked, viewChild } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatTooltipModule } from '@angular/material/tooltip';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { MapPanelService } from '@app/features/maps/map-panel.service';
import { FloatingPanelComponent, SIDE_PANEL_MIN_WIDTH } from '@app/shared/floating-panel/floating-panel';
import { EntityEditComponent } from '../entity-edit/entity-edit';
import { EntityPick, EntityPickerComponent } from '../entity-picker/entity-picker';
import { EntityQuickEditService } from './entity-quick-edit.service';

/** The entity form in a panel that floats over the current page. */
@Component({
  selector: 'app-entity-quick-edit',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(window:beforeunload)': 'onBeforeUnload($event)' },
  imports: [
    MatButtonModule, MatIconModule, MatProgressSpinnerModule, MatTooltipModule,
    FloatingPanelComponent, EntityEditComponent, EntityPickerComponent,
  ],
  template: `
    <app-floating-panel label="Entity" [offset]="besideMap()"
                        [width]="quickEdit.width()" (widthChange)="quickEdit.setWidth($event)"
                        [height]="quickEdit.height()" (heightChange)="quickEdit.setHeight($event)"
                        (closed)="quickEdit.requestClose()">
      <ng-container ngProjectAs="[panel-header]">
        @if (quickEdit.entity(); as entity) {
          <button mat-button type="button" class="title" [attr.aria-expanded]="quickEdit.choosing()"
                  matTooltip="Choose a different entity" (click)="quickEdit.choosing.set(!quickEdit.choosing())">
            <span class="title-text">{{ entity.isNarrator ? 'Narrator' : entity.name }}</span>
            <mat-icon iconPositionEnd>arrow_drop_down</mat-icon>
          </button>
          @if (quickEdit.dirty()) {
            <span class="unsaved">Unsaved</span>
          }
        } @else {
          <span class="title-text title-static">Edit an entity</span>
        }
      </ng-container>

      <div class="body">
        @if (quickEdit.loading()) {
          <div class="loading"><mat-spinner diameter="32" /></div>
        } @else {
          @if (quickEdit.choosing() || !quickEdit.entity()) {
            <app-entity-picker (selectedChange)="onPick($event)" />
          }
          @if (quickEdit.entity(); as entity) {
            <!-- Only hidden while choosing, so unsaved edits survive changing your mind. -->
            <app-entity-edit [hidden]="quickEdit.choosing()" [attr.inert]="quickEdit.saving() ? '' : null"
                             [entity]="entity"
                             (save)="quickEdit.save($event)"
                             (photoSaved)="quickEdit.photoSaved($event)"
                             (cancel)="quickEdit.close()"
                             (refresh)="quickEdit.refresh()"
                             (viewDetails)="quickEdit.openFullPage()"
                             (archive)="quickEdit.archive($event)"
                             (unarchive)="quickEdit.unarchive($event)" />
          }
        }
      </div>
    </app-floating-panel>
  `,
  styles: `
    .title { min-width: 0; }

    .title-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 600;
    }

    .title-static { padding: 0 8px; }

    .unsaved {
      margin-left: 4px;
      font-size: 0.8rem;
      font-style: italic;
      color: var(--mat-sys-on-surface-variant);
    }

    .body {
      height: 100%;
      box-sizing: border-box;
      overflow-y: auto;
      padding: 16px 20px 0;
    }

    .loading { display: flex; justify-content: center; padding: 48px 0; }

    [hidden] { display: none; }
  `,
})
export class EntityQuickEditComponent {
  readonly quickEdit = inject(EntityQuickEditService);
  private readonly mapPanel = inject(MapPanelService);
  private readonly seriesContext = inject(SeriesContextService);

  private readonly form = viewChild(EntityEditComponent);

  /** Sits to the left of an open map when the window has room for both. */
  readonly besideMap = computed(() => {
    const mapWidth = this.mapPanel.isOpen() ? this.mapPanel.width() : 0;
    const fits = window.innerWidth >= Math.max(SIDE_PANEL_MIN_WIDTH, mapWidth + this.quickEdit.width() + 120);
    return fits ? mapWidth : 0;
  });

  constructor() {
    effect(() => {
      const seriesId = this.seriesContext.currentSeriesId();
      untracked(() => this.quickEdit.follow(seriesId));
    });
    effect(() => this.quickEdit.dirty.set(this.form()?.dirty() ?? false));
    inject(DestroyRef).onDestroy(() => this.quickEdit.unfollow());
  }

  /** Has the browser ask before a reload or close drops unsaved edits. */
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.quickEdit.dirty()) event.preventDefault();
  }

  onPick(pick: EntityPick | null): void {
    if (pick) this.quickEdit.edit(pick.id);
  }
}
