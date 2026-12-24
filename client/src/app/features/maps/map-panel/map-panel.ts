import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MapPanelService } from '../map-panel.service';
import { MapViewerComponent } from './map-viewer';

/**
 * Read-only map docked beside the current page: at the right on wide windows,
 * along the bottom on narrow ones. The page makes room for it (see the
 * --map-dock-* variables in styles.css) and stays fully usable.
 */
@Component({
  selector: 'app-map-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule, MatIconModule, MatMenuModule, MatProgressSpinnerModule, MatTooltipModule, MapViewerComponent],
  template: `
    <!-- Swallowing mousedown keeps the text cursor in the editor while the map is used. -->
    <aside class="map-panel" aria-label="Map" [class.resizing]="resizing()" (mousedown)="$event.preventDefault()">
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
            <app-map-viewer [src]="src" [alt]="map.title + ' map'" />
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

  readonly resizing = signal(false);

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

  startResize(event: PointerEvent): void {
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = this.panel.width();
    handle.setPointerCapture(event.pointerId);
    this.resizing.set(true);
    const move = (e: PointerEvent) => this.panel.setWidth(startWidth + startX - e.clientX);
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
