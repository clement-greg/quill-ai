import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { SeriesMap } from '@shared/models/map.model';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { MapService } from './map.service';
import { FIT_VIEW, MapView } from './map-panel/map-view';

const PREFS_KEY = 'quill-map-panel';
const MIN_WIDTH = 280;
const MIN_HEIGHT = 160;
/** Narrower windows show the panel along the bottom (breakpoint in map-panel.scss). */
export const SIDE_PANEL_MIN_WIDTH = 1100;

/** How the author left the panel; kept on this device between visits. */
interface MapPanelPrefs {
  open: boolean;
  /** Size when shown at the side, and when shown along the bottom. */
  width: number;
  height: number;
  /** Last map viewed in each series, by series id. */
  lastMap: Record<string, string>;
  /** Zoom and position of each map that isn't simply fitted, by map id. */
  views: Record<string, MapView>;
}

function loadPrefs(): MapPanelPrefs {
  const defaults: MapPanelPrefs = {
    open: false, width: 460, height: Math.round(window.innerHeight * 0.42), lastMap: {}, views: {},
  };
  try {
    return { ...defaults, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<MapPanelPrefs>) };
  } catch {
    return defaults;
  }
}

/**
 * State of the map panel that floats over whatever page is open, so a map can
 * be consulted while writing. It follows the series in view and comes back the
 * way it was left: open or closed, its size, and the map, zoom and position.
 */
@Injectable({ providedIn: 'root' })
export class MapPanelService {
  private readonly mapService = inject(MapService);
  private readonly seriesContext = inject(SeriesContextService);

  private readonly prefs = signal(loadPrefs());
  readonly isOpen = computed(() => this.prefs().open);
  readonly width = computed(() => this.prefs().width);
  readonly height = computed(() => this.prefs().height);

  readonly seriesId = signal<string | null>(null);
  readonly maps = signal<SeriesMap[]>([]);
  readonly loading = signal(false);
  readonly failed = signal(false);

  readonly selected = computed<SeriesMap | null>(() => {
    const lastId = this.prefs().lastMap[this.seriesId() ?? ''];
    return this.maps().find(m => m.id === lastId) ?? this.maps()[0] ?? null;
  });
  readonly view = computed<MapView>(() => this.prefs().views[this.selected()?.id ?? ''] ?? FIT_VIEW);

  /** The series in view when maps were last loaded; undefined while the panel is off screen. */
  private followed: string | null | undefined;
  private request?: Subscription;

  constructor() {
    effect(() => localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs())));
    // Keep the picture current when a map is edited elsewhere in the app.
    this.mapService.saved.subscribe(saved =>
      this.maps.update(list => list.map(m => (m.id === saved.id ? saved : m))),
    );
  }

  /** Opens on the last map viewed in the current series. */
  open(): void {
    this.patch({ open: true });
    this.followed = this.seriesContext.currentSeriesId();
    this.load(this.followed);
  }

  /** Opens on a particular map. */
  show(map: { id: string; seriesId: string }): void {
    this.patch({ open: true, lastMap: { ...this.prefs().lastMap, [map.seriesId]: map.id } });
    // Stay on this map, even one from another series, until the author changes series.
    this.followed = this.seriesContext.currentSeriesId();
    this.load(map.seriesId);
  }

  close(): void {
    this.patch({ open: false });
  }

  toggle(): void {
    if (this.isOpen()) this.close();
    else this.open();
  }

  /** Called by the panel, while on screen, with the series in view. */
  follow(seriesId: string | null): void {
    if (seriesId === this.followed) return;
    this.followed = seriesId;
    this.load(seriesId);
  }

  /** Called when the panel leaves the screen, so it loads afresh next time. */
  unfollow(): void {
    this.followed = undefined;
  }

  select(mapId: string): void {
    const seriesId = this.seriesId();
    if (seriesId) this.patch({ lastMap: { ...this.prefs().lastMap, [seriesId]: mapId } });
  }

  setView(view: MapView): void {
    const id = this.selected()?.id;
    if (!id) return;
    const { [id]: _, ...others } = this.prefs().views;
    this.patch({ views: view.scale === 1 ? others : { ...others, [id]: view } });
  }

  reload(): void {
    this.load(this.seriesId());
  }

  setWidth(px: number): void {
    this.patch({ width: Math.round(Math.max(MIN_WIDTH, px)) });
  }

  setHeight(px: number): void {
    this.patch({ height: Math.round(Math.max(MIN_HEIGHT, px)) });
  }

  private patch(changes: Partial<MapPanelPrefs>): void {
    this.prefs.update(p => ({ ...p, ...changes }));
  }

  private load(seriesId: string | null): void {
    this.request?.unsubscribe();
    // Reopening the same series keeps the old picture up while it refreshes.
    if (seriesId !== this.seriesId()) this.maps.set([]);
    this.seriesId.set(seriesId);
    this.failed.set(false);
    this.loading.set(!!seriesId);
    if (!seriesId) return;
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
}
