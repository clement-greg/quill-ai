import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Subscription } from 'rxjs';
import { SeriesMap } from '@shared/models/map.model';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { MapService } from './map.service';

const LAST_MAP_KEY = 'quill-map-panel-last-map';
const WIDTH_KEY = 'quill-map-panel-width';
const DEFAULT_WIDTH = 460;
const MIN_WIDTH = 280;
/** Narrower windows dock the panel along the bottom (breakpoint in styles.css and map-panel.scss). */
export const SIDE_DOCK_MIN_WIDTH = 1100;

/**
 * State of the map panel that docks beside whatever page is open, so a map can
 * be consulted while writing. It follows the series in view and remembers which
 * map was last looked at in each series.
 */
@Injectable({ providedIn: 'root' })
export class MapPanelService {
  private readonly mapService = inject(MapService);
  private readonly seriesContext = inject(SeriesContextService);

  readonly isOpen = signal(false);
  readonly seriesId = signal<string | null>(null);
  readonly maps = signal<SeriesMap[]>([]);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly width = signal(this.clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || DEFAULT_WIDTH));

  /** Width the open panel takes from the page; 0 while closed or docked along the bottom. */
  readonly dockWidth = computed(() => (this.isOpen() && window.innerWidth >= SIDE_DOCK_MIN_WIDTH ? this.width() : 0));

  private readonly selectedId = signal<string | null>(null);
  readonly selected = computed<SeriesMap | null>(() => this.maps().find(m => m.id === this.selectedId()) ?? this.maps()[0] ?? null);

  private request?: Subscription;

  constructor() {
    // Moving to another series while the panel is open brings up that series' maps.
    effect(() => {
      const id = this.seriesContext.currentSeriesId();
      untracked(() => {
        if (this.isOpen() && id && id !== this.seriesId()) this.load(id);
      });
    });
    // Keep the picture current when a map is edited elsewhere in the app.
    this.mapService.saved.subscribe(saved =>
      this.maps.update(list => list.map(m => (m.id === saved.id ? saved : m))),
    );
  }

  /** Opens on the last map viewed in the current series. */
  open(): void {
    this.isOpen.set(true);
    this.load(this.seriesContext.currentSeriesId());
  }

  /** Opens on a particular map. */
  show(map: { id: string; seriesId: string }): void {
    this.isOpen.set(true);
    this.remember(map.seriesId, map.id);
    this.load(map.seriesId);
  }

  close(): void {
    this.isOpen.set(false);
  }

  toggle(): void {
    if (this.isOpen()) this.close();
    else this.open();
  }

  select(mapId: string): void {
    this.selectedId.set(mapId);
    const seriesId = this.seriesId();
    if (seriesId) this.remember(seriesId, mapId);
  }

  reload(): void {
    this.load(this.seriesId());
  }

  setWidth(px: number): void {
    this.width.set(this.clampWidth(px));
    localStorage.setItem(WIDTH_KEY, String(this.width()));
  }

  private load(seriesId: string | null): void {
    this.request?.unsubscribe();
    // Reopening the same series keeps the old picture up while it refreshes.
    if (seriesId !== this.seriesId()) this.maps.set([]);
    this.seriesId.set(seriesId);
    this.failed.set(false);
    this.loading.set(!!seriesId);
    if (!seriesId) return;
    this.selectedId.set(this.lastMaps()[seriesId] ?? null);
    this.request = this.mapService.getBySeries(seriesId).subscribe({
      next: maps => {
        this.maps.set([...maps].sort((a, b) => a.title.localeCompare(b.title)));
        this.loading.set(false);
      },
      error: () => {
        this.failed.set(true);
        this.loading.set(false);
      },
    });
  }

  private lastMaps(): Record<string, string> {
    try {
      return JSON.parse(localStorage.getItem(LAST_MAP_KEY) ?? '{}') as Record<string, string>;
    } catch {
      return {};
    }
  }

  private remember(seriesId: string, mapId: string): void {
    localStorage.setItem(LAST_MAP_KEY, JSON.stringify({ ...this.lastMaps(), [seriesId]: mapId }));
  }

  /** Always leaves at least half the window for the page being edited. */
  private clampWidth(px: number): number {
    return Math.round(Math.max(MIN_WIDTH, Math.min(px, window.innerWidth / 2)));
  }
}
