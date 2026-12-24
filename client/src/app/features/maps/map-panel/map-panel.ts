import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatTooltipModule } from '@angular/material/tooltip';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { MapPanelService, SIDE_PANEL_MIN_WIDTH } from '../map-panel.service';
import { MapViewerComponent } from './map-viewer';

/**
 * Read-only map floating over the current page: at the right on wide windows,
 * along the bottom on narrow ones. There is no backdrop, so the rest of the
 * page stays usable.
 */
@Component({
  selector: 'app-map-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule, MatIconModule, MatMenuModule, MatProgressSpinnerModule, MatTooltipModule, MapViewerComponent],
  template: `
    <!-- Swallowing mousedown keeps the text cursor in the editor while the map is used. -->
    <aside class="map-panel" aria-label="Map" [class.resizing]="resizing()"
           [style.--map-width.px]="panel.width()" [style.--map-height.px]="panel.height()" (mousedown)="$event.preventDefault()">
      <div class="resize-handle" (pointerdown)="startResize($event)" aria-hidden="true"></div>

      <header>
        @if (panel.maps().length > 1) {
          <button mat-button type="button" class="title" [matMenuTriggerFor]="mapMenu" aria-label="Choose a map">
            <span class="title-text">{{ panel.selected()?.title }}</span>
            <mat-icon iconPositionEnd>arrow_drop_down</mat-icon>
          </button>
          <mat-menu #mapMenu="matMenu">
            @for (m of panel.maps(); track m.id) {
              <button mat-menu-item type="button" (click)="panel.select(m.id)">{{ m.title }}</button>
            }
          </mat-menu>
        } @else {
          <span class="title title-text title-static">{{ panel.selected()?.title ?? 'Map' }}</span>
        }
        <span class="spacer"></span>
        @if (panel.selected(); as map) {
          <button mat-icon-button type="button" (click)="edit(map.id)" aria-label="Edit map" matTooltip="Edit map">
            <mat-icon>edit</mat-icon>
          </button>
        }
        <button mat-icon-button type="button" (click)="panel.close()" aria-label="Close map" matTooltip="Close">
          <mat-icon>close</mat-icon>
        </button>
      </header>

      <div class="body">
        @if (panel.selected(); as map) {
          @if (imageUrl(); as src) {
            <app-map-viewer [src]="src" [alt]="map.title + ' map'"
                            [view]="panel.view()" (viewChange)="panel.setView($event)" />
          } @else {
            <div class="state">
              <p>This map has no picture yet. Open it in the map editor and save it to create one.</p>
              <button mat-stroked-button type="button" (click)="edit(map.id)">Open map editor</button>
            </div>
          }
        } @else if (panel.loading()) {
          <div class="state"><mat-spinner diameter="32" /></div>
        } @else if (panel.failed()) {
          <div class="state">
            <p>The maps couldn't be loaded.</p>
            <button mat-stroked-button type="button" (click)="panel.reload()">Try again</button>
          </div>
        } @else if (!panel.seriesId()) {
          <div class="state"><p>Open a series, book or chapter to see its maps here.</p></div>
        } @else {
          <div class="state">
            <p>This series has no maps yet.</p>
            <button mat-stroked-button type="button" (click)="openMapList()">Go to Maps</button>
          </div>
        }
      </div>
    </aside>
  `,
  styleUrl: './map-panel.scss',
})
export class MapPanelComponent {
  readonly panel = inject(MapPanelService);
  private readonly router = inject(Router);
  private readonly seriesContext = inject(SeriesContextService);

  readonly resizing = signal(false);

  constructor() {
    // Moving to another series brings up that series' maps.
    effect(() => {
      const seriesId = this.seriesContext.currentSeriesId();
      untracked(() => this.panel.follow(seriesId));
    });
    inject(DestroyRef).onDestroy(() => this.panel.unfollow());
  }

  /** The map's snapshot, through the same-origin image proxy. */
  readonly imageUrl = computed(() => {
    const filename = this.panel.selected()?.thumbnailUrl?.split('/').pop();
    return filename ? `/api/image/${filename}` : null;
  });

  edit(mapId: string): void {
    this.panel.close();
    void this.router.navigate(['/maps', mapId]);
  }

  openMapList(): void {
    this.panel.close();
    void this.router.navigate(['/series', this.panel.seriesId(), 'maps']);
  }

  /** Drags the panel's inner edge: its width at the side, its height along the bottom. */
  startResize(event: PointerEvent): void {
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    const { offsetWidth, offsetHeight } = handle.parentElement!;
    const atSide = window.innerWidth >= SIDE_PANEL_MIN_WIDTH;
    handle.setPointerCapture(event.pointerId);
    this.resizing.set(true);
    const move = (e: PointerEvent) => {
      if (atSide) this.panel.setWidth(offsetWidth + event.clientX - e.clientX);
      else this.panel.setHeight(offsetHeight + event.clientY - e.clientY);
    };
    const end = () => {
      this.resizing.set(false);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }
}
