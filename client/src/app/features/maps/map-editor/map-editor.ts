import {
  Component,
  ChangeDetectionStrategy,
  OnDestroy,
  inject,
  signal,
  computed,
  afterNextRender,
  viewChild,
  ElementRef,
  NgZone,
} from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { CdkDragDrop, DragDropModule, moveItemInArray } from '@angular/cdk/drag-drop';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatSelectModule } from '@angular/material/select';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatTooltipModule } from '@angular/material/tooltip';
import Konva from 'konva';
import { v4 as uuidv4 } from 'uuid';
import { catchError, filter, map, Observable, of, switchMap } from 'rxjs';
import {
  dedupeTrailing,
  dragHandle,
  flattenCurve,
  HandleKey,
  hasHandles,
  insertAtMidpoint,
  isSmooth,
  MapPoint,
  pointAtHalfLength,
  removePoint,
  sampleCurve,
  segmentMidpoints,
  setCorner,
  setSmooth,
  toBezierPoints,
  minPoints,
  translatePoints,
  Vec,
} from './map-points';
import {
  clampZoom,
  duplicateElement,
  elementCenter,
  fitSize,
  freeSpot,
  insertElement,
  moveElement,
  normalizeGridSize,
  stampNameFromPrompt,
  wheelZoomFactor,
  zoomAround,
} from './map-edit-ops';
import { SeriesMap, MapElement, ImageElement, PathElement, RegionElement } from '@shared/models/map.model';
import { MapAsset } from '@shared/models/map-asset.model';
import { Entity } from '@shared/models/entity.model';
import { MapService } from '../map.service';
import { MapAssetService } from '../map-asset.service';
import { MapElementRegistry } from '../map-element.registry';
import { EntityService } from '@app/features/entities/entity.service';
import { ConfirmDialogComponent, ConfirmDialogData } from '@app/shared/confirm-dialog/confirm-dialog';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { HeaderService } from '@app/core/services/header.service';
import {
  ImageGenDialogComponent,
  ImageGenResult,
  ImageGenSource,
} from '@app/features/entities/entity-edit/image-gen-dialog';

type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

/** Everything one undo step restores. */
interface HistoryState {
  elements: MapElement[];
  bgColor: string;
  bgImageUrl: string | null;
  gridSize: number;
}

/** Presentation order for the stamp palette, persisted per series in localStorage. */
interface PaletteLayout {
  /** Category names in display order (includes empty, user-created categories). */
  categories: string[];
  /** Drop-list id → ordered asset ids within that bucket. */
  itemOrder: Record<string, string[]>;
}

@Component({
  selector: 'app-map-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    DragDropModule,
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatMenuModule,
    MatFormFieldModule,
    MatInputModule,
    MatProgressSpinnerModule,
    MatSelectModule,
    MatSlideToggleModule,
    MatTooltipModule,
  ],
  templateUrl: './map-editor.html',
  styleUrl: './map-editor.scss',
})
export class MapEditorComponent implements OnDestroy {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private zone = inject(NgZone);
  private http = inject(HttpClient);
  private mapService = inject(MapService);
  private assetService = inject(MapAssetService);
  private registry = inject(MapElementRegistry);
  private entityService = inject(EntityService);
  private seriesContext = inject(SeriesContextService);
  private headerService = inject(HeaderService);
  private dialog = inject(MatDialog);
  private snackBar = inject(MatSnackBar);

  readonly stageContainer = viewChild<ElementRef<HTMLDivElement>>('stageContainer');

  // ----- UI state (read by the template) -----
  readonly loading = signal(true);
  readonly loadFailed = signal(false);
  /** Current canvas zoom (1 = 100%). */
  readonly zoom = signal(1);
  readonly zoomPercent = computed(() => Math.round(this.zoom() * 100));
  /** Anchors placed so far in the shape being drawn. */
  readonly draftCount = signal(0);
  readonly canFinish = computed(() => this.draftCount() >= minPoints(!!this.registry.regionPreset(this.mode())));
  readonly drawingName = computed(() =>
    (this.registry.pathPreset(this.mode()) ?? this.registry.regionPreset(this.mode()))?.name.toLowerCase() ?? '',
  );
  /** Search text for the stamp palette (ignored while editing stamps). */
  readonly stampFilter = signal('');
  private readonly stampQuery = computed(() => (this.editingStamps() ? '' : this.stampFilter().trim().toLowerCase()));
  readonly title = signal('');
  readonly assets = signal<MapAsset[]>([]);
  readonly elements = signal<MapElement[]>([]);
  readonly selectedId = signal<string | null>(null);
  readonly mode = signal<'select' | string>('select'); // 'select' or a path preset typeId
  readonly drawing = signal(false);
  readonly uploading = signal(false);
  readonly generatingStamp = signal(false);
  /** When on, the palette reveals the "New Stamp" button and per-stamp delete controls. */
  readonly editingStamps = signal(false);
  readonly newCategoryName = signal('');

  /**
   * Per-series palette layout (category order + item order within each bucket).
   * Category *membership* lives on each asset; this only governs presentation
   * order, mirroring how panel widths are kept in localStorage. Empty categories
   * persist here so they survive until populated.
   */
  readonly layout = signal<PaletteLayout>({ categories: [], itemOrder: {} });
  /** Names of categories collapsed in the viewer (non-edit mode only). */
  readonly collapsed = signal<ReadonlySet<string>>(new Set());

  /** Stable drop-list id for the uncategorized bucket. */
  readonly UNCAT_LIST = 'stamp-uncat';
  private listId(name: string): string { return 'stamp-cat:' + name; }

  /** Category names in display order: layout order first, then any newly-used ones. */
  readonly orderedCategories = computed<string[]>(() => {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const c of this.layout().categories) {
      if (!seen.has(c)) { result.push(c); seen.add(c); }
    }
    const extras = new Set<string>();
    for (const a of this.assets()) if (a.category && !seen.has(a.category)) extras.add(a.category);
    for (const c of [...extras].sort((a, b) => a.localeCompare(b))) result.push(c);
    return result;
  });

  /** Orders a bucket's assets by the saved item order; unknown assets sort to the end by name. */
  private orderAssets(listKey: string, list: MapAsset[]): MapAsset[] {
    const order = this.layout().itemOrder[listKey] ?? [];
    const pos = new Map(order.map((id, i) => [id, i] as const));
    const at = (id: string) => (pos.has(id) ? pos.get(id)! : Number.MAX_SAFE_INTEGER);
    return [...list].sort((a, b) => at(a.id) - at(b.id) || a.name.localeCompare(b.name));
  }

  /** Stamps matching the palette search by name or category. */
  private readonly visibleAssets = computed(() => {
    const q = this.stampQuery();
    if (!q) return this.assets();
    return this.assets().filter(a => a.name.toLowerCase().includes(q) || a.category?.toLowerCase().includes(q));
  });
  readonly noStampMatches = computed(() => !!this.stampQuery() && this.visibleAssets().length === 0);

  readonly uncategorizedAssets = computed(() =>
    this.orderAssets(this.UNCAT_LIST, this.visibleAssets().filter(a => !a.category)),
  );

  /** Named category groups in display order, each with its ordered assets and drop-list id. */
  readonly namedGroups = computed(() =>
    this.orderedCategories().map(name => ({
      name,
      listId: this.listId(name),
      assets: this.orderAssets(this.listId(name), this.visibleAssets().filter(a => a.category === name)),
    })).filter(g => !this.stampQuery() || g.assets.length > 0),
  );

  /** All item drop-list ids, so each list can accept stamps dragged from any other. */
  readonly itemListIds = computed(() => [this.UNCAT_LIST, ...this.orderedCategories().map(n => this.listId(n))]);
  readonly saveStatus = signal<SaveStatus>('idle');
  readonly bgColor = signal('#e8dcc0');
  readonly gridSize = signal(50);
  readonly bgImageUrl = signal<string | null>(null);
  readonly uploadingBg = signal(false);
  readonly placeEntities = signal<Entity[]>([]);
  readonly placeFilter = signal('');
  readonly filteredPlaces = computed(() => {
    const q = this.placeFilter().toLowerCase().trim();
    if (!q) return this.placeEntities();
    return this.placeEntities().filter(p => p.name.toLowerCase().includes(q));
  });

  readonly pathPresets = this.registry.pathPresets;
  readonly regionPresets = this.registry.regionPresets;

  // ----- Panel resize state -----
  private static readPanelWidth(key: string, fallback: number): number {
    const v = parseInt(localStorage.getItem(key) ?? '', 10);
    return isNaN(v) ? fallback : Math.max(56, Math.min(520, v));
  }

  readonly paletteWidth = signal(MapEditorComponent.readPanelWidth('map-palette-width', 240));
  readonly propsWidth   = signal(MapEditorComponent.readPanelWidth('map-props-width',   240));

  startResize(e: MouseEvent, panel: 'palette' | 'props'): void {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = panel === 'palette' ? this.paletteWidth() : this.propsWidth();
    const storageKey = panel === 'palette' ? 'map-palette-width' : 'map-props-width';

    const onMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX;
      const next = Math.max(56, Math.min(520,
        panel === 'palette' ? startWidth + delta : startWidth - delta
      ));
      this.zone.run(() => {
        if (panel === 'palette') this.paletteWidth.set(next);
        else this.propsWidth.set(next);
      });
    };

    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.classList.remove('resizing-col');
      localStorage.setItem(storageKey, String(
        panel === 'palette' ? this.paletteWidth() : this.propsWidth()
      ));
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.body.classList.add('resizing-col');
  }

  /** Arrow-key resizing for the focused panel divider. */
  resizeByKey(e: KeyboardEvent, panel: 'palette' | 'props'): void {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation(); // don't also nudge the selected element
    const width = panel === 'palette' ? this.paletteWidth : this.propsWidth;
    const grows = (e.key === 'ArrowRight') === (panel === 'palette');
    width.update(w => Math.max(56, Math.min(520, w + (grows ? 16 : -16))));
    localStorage.setItem(panel === 'palette' ? 'map-palette-width' : 'map-props-width', String(width()));
  }

  // Elements listed top-of-stack first for the accessible element list.
  readonly elementsByZ = computed(() =>
    [...this.elements()].sort((a, b) => b.z - a.z),
  );
  readonly selectedElement = computed(() =>
    this.elements().find(e => e.id === this.selectedId()) ?? null,
  );
  /** The picked vertex of the selected path/region, or null. */
  private readonly pickedPoint = computed(() => {
    const el = this.selectedElement();
    const i = this.selectedVertex();
    return el && el.kind !== 'image' && i >= 0 && i < el.points.length ? el.points[i] : null;
  });
  readonly vertexPicked = computed(() => this.pickedPoint() !== null);
  /** True when the picked vertex has curve handles (so the button offers "Corner"). */
  readonly vertexCurved = computed(() => {
    const p = this.pickedPoint();
    return !!p && !!(p.hIn || p.hOut);
  });

  // ----- Konva internals (live outside Angular's zone) -----
  private map?: SeriesMap;
  private stage?: Konva.Stage;
  private bgLayer?: Konva.Layer;
  private elementLayer?: Konva.Layer;
  /** Labels sit above every element so stamps never cover a name. */
  private labelLayer?: Konva.Layer;
  private overlayLayer?: Konva.Layer;
  /** Space is held: dragging pans the map, whatever is under the pointer. */
  private panning = false;
  private transformer?: Konva.Transformer;
  /** elementId -> { node, label } so we can move labels with their elements. */
  private nodes = new Map<string, { node: Konva.Node; label?: Konva.Text }>();
  private imageCache = new Map<string, HTMLImageElement>();
  private draftPoints: MapPoint[] = [];
  private draftPreview: { x: number; y: number } | null = null;
  private draftLine?: Konva.Line;
  /** Vertex / midpoint handles for the selected path or region. */
  private handleGroup?: Konva.Group;
  /** Bezier handles of the picked vertex. Kept apart from `handleGroup` so picking a vertex never rebuilds the node being pressed. */
  private controlGroup?: Konva.Group;
  /** Index of the vertex picked for deletion / curve editing, or -1. */
  private readonly selectedVertex = signal(-1);
  /** Pen drag in progress while drawing: the anchor being pulled out and where the press began. */
  private penDrag: { index: number; start: Vec } | null = null;
  private draftGuides?: Konva.Group;

  /** The whole map is in view and hasn't been panned or zoomed since; resizing keeps it fitted. */
  private fitted = false;
  private stageReady = false;
  private destroyed = false;
  private lastThumbnailMs = 0;
  private readonly THUMBNAIL_INTERVAL_MS = 30_000;

  constructor() {
    const id = this.route.snapshot.paramMap.get('id');
    if (id) {
      this.mapService.getById(id).subscribe({
        next: map => {
          this.map = map;
          this.title.set(map.title);
          this.elements.set(map.elements ?? []);
          this.bgColor.set(map.background.color);
          this.gridSize.set(map.background.gridSize ?? 0);
          this.bgImageUrl.set(map.background.imageUrl ?? null);
          this.historyBase = this.historySnapshot();
          this.loading.set(false);
          this.seriesContext.set(map.seriesId);
          this.headerService.set([
            { label: 'Maps', link: '/series/' + map.seriesId + '/maps' },
            { label: map.title },
          ]);
          this.loadLayout();
          this.loadAssets(map.seriesId);
          this.loadPlaces(map.seriesId);
          this.tryRender();
        },
        error: () => {
          this.loading.set(false);
          this.loadFailed.set(true);
        },
      });
    }

    afterNextRender(() => {
      this.zone.runOutsideAngular(() => this.buildStage());
      document.addEventListener('keydown', this.onKeyDown);
      document.addEventListener('keyup', this.onKeyUp);
      window.addEventListener('blur', this.onWindowBlur);
      window.addEventListener('beforeunload', this.onBeforeUnload);
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    document.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowBlur);
    this.resizeObserver?.disconnect();
    window.removeEventListener('beforeunload', this.onBeforeUnload);
    this.stage?.destroy();
    this.headerService.clearAll();
  }

  // ===================== Stage setup =====================

  private buildStage(): void {
    const el = this.stageContainer()?.nativeElement;
    if (!el || this.stage) return;

    this.stage = new Konva.Stage({
      container: el,
      width: el.clientWidth,
      height: el.clientHeight,
      draggable: true,
    });
    this.bgLayer = new Konva.Layer();
    this.elementLayer = new Konva.Layer();
    this.labelLayer = new Konva.Layer({ listening: false });
    this.overlayLayer = new Konva.Layer();
    this.stage.add(this.bgLayer, this.elementLayer, this.labelLayer, this.overlayLayer);

    this.transformer = new Konva.Transformer({
      rotateEnabled: true,
      ignoreStroke: true,
      boundBoxFunc: (oldBox, newBox) =>
        newBox.width < 16 || newBox.height < 16 ? oldBox : newBox,
    });
    this.overlayLayer.add(this.transformer);
    this.handleGroup = new Konva.Group();
    this.overlayLayer.add(this.handleGroup);
    this.controlGroup = new Konva.Group();
    this.overlayLayer.add(this.controlGroup);
    this.draftGuides = new Konva.Group({ listening: false });
    this.overlayLayer.add(this.draftGuides);

    // Click empty space: deselect (select mode).
    this.stage.on('click tap', e => {
      if (this.mode() === 'select' && e.target === this.stage) this.select(null);
    });
    // Pen tool (draw mode): press to place an anchor, drag before releasing to pull out its curve handles.
    this.stage.on('mousedown touchstart', () => {
      // Take focus from inputs and buttons so keyboard shortcuts reach the map.
      this.focusCanvas();
      if (this.mode() !== 'select' && !this.panning) this.beginPenPoint();
    });
    this.stage.on('mousemove touchmove', () => {
      if (this.mode() === 'select' || this.panning) return;
      if (this.penDrag) {
        this.dragPenHandle();
      } else {
        this.draftPreview = this.pointerPos();
      }
      this.renderDraft();
    });
    this.stage.on('mouseup touchend mouseleave', () => {
      this.penDrag = null;
    });
    this.stage.on('dblclick dbltap', () => {
      if (this.mode() === 'select' || this.panning) return;
      // Konva calls any two quick clicks a double-click, even far apart; those are just two points.
      if (this.trimmedDraft().length < this.draftPoints.length) this.finishPath();
    });
    this.stage.on('dragstart', e => {
      if (e.target === this.stage) this.fitted = false;
    });
    this.stage.on('wheel', e => this.onWheel(e));

    // HTML5 drop from the asset palette.
    el.addEventListener('dragover', ev => ev.preventDefault());
    el.addEventListener('drop', ev => this.onDrop(ev));

    // Keep the stage sized to its container.
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.stage) return;
      this.stage.width(el.clientWidth);
      this.stage.height(el.clientHeight);
      if (this.fitted) this.fitView();
    });
    this.resizeObserver.observe(el);

    this.stageReady = true;
    this.tryRender();
  }
  private resizeObserver?: ResizeObserver;

  /** Focuses the canvas after a pointer action, without the keyboard focus ring. */
  private focusCanvas(): void {
    const el = this.stageContainer()?.nativeElement;
    if (!el || document.activeElement === el) return;
    el.classList.add('stage--pointer-focus');
    el.addEventListener('blur', () => el.classList.remove('stage--pointer-focus'), { once: true });
    el.focus({ preventScroll: true });
  }

  /** Renders once both the map data and the Konva stage are ready. */
  private tryRender(): void {
    if (!this.stageReady || !this.map) return;
    this.renderBackground();
    this.renderElements();
    this.fitView();
  }

  // ===================== Rendering =====================

  /** Bumped per background render so a slow image load can't land on a newer one. */
  private bgRender = 0;

  private renderBackground(): void {
    if (!this.bgLayer || !this.map) return;
    this.bgLayer.destroyChildren();
    const render = ++this.bgRender;
    const { width, height } = this.map;

    // Base fill (always drawn so the canvas has a colour even while the image loads).
    this.bgLayer.add(new Konva.Rect({ x: 0, y: 0, width, height, fill: this.bgColor(), listening: false }));

    const imageUrl = this.bgImageUrl();
    if (imageUrl) {
      void this.loadImage(this.proxyUrl(imageUrl)).then(img => {
        if (!this.bgLayer || !this.map || render !== this.bgRender || this.destroyed) return;
        const bgImage = new Konva.Image({
          image: img,
          x: 0, y: 0,
          width, height,
          listening: false,
        });
        // Insert behind grid lines (index 1, after the colour rect).
        this.bgLayer.add(bgImage);
        bgImage.zIndex(1);
        this.bgLayer.batchDraw();
      }).catch(() => { /* the colour fill stays visible */ });
    }

    const grid = this.gridSize();
    if (grid > 0) {
      const color = this.map.background.gridColor ?? 'rgba(0,0,0,0.06)';
      for (let x = 0; x <= width; x += grid) {
        this.bgLayer.add(new Konva.Line({ points: [x, 0, x, height], stroke: color, strokeWidth: 1, listening: false }));
      }
      for (let y = 0; y <= height; y += grid) {
        this.bgLayer.add(new Konva.Line({ points: [0, y, width, y], stroke: color, strokeWidth: 1, listening: false }));
      }
    }
    // Border so the canvas edge is visible against the page.
    this.bgLayer.add(new Konva.Rect({ x: 0, y: 0, width, height, stroke: 'rgba(0,0,0,0.25)', strokeWidth: 2, listening: false }));
    this.bgLayer.batchDraw();
  }

  /** Full rebuild of the element layer from the model. Called on structural
   *  changes (load, add, delete, z-order, label) — not on every drag. */
  private renderElements(): void {
    if (!this.elementLayer) return;
    this.transformer?.nodes([]);
    this.elementLayer.destroyChildren();
    this.labelLayer?.destroyChildren();
    this.nodes.clear();

    const ordered = [...this.elements()].sort((a, b) => a.z - b.z);
    for (const element of ordered) {
      if (element.kind === 'image') this.addImageNode(element);
      else if (element.kind === 'region') this.addRegionNode(element);
      else this.addPathNode(element);
    }
    for (const element of ordered) {
      const node = this.nodes.get(element.id)?.node;
      if (!node) continue;
      // Locked elements let clicks and drags through to whatever is beneath.
      node.listening(!element.locked);
      this.setHandleCursor(node, 'pointer');
    }
    this.elementLayer.batchDraw();
    this.labelLayer?.batchDraw();
    this.reattachTransformer();
  }

  private addImageNode(element: ImageElement): void {
    const node = new Konva.Image({
      image: undefined as unknown as HTMLImageElement,
      x: element.x,
      y: element.y,
      width: element.width,
      height: element.height,
      offsetX: element.width / 2,
      offsetY: element.height / 2,
      rotation: element.rotation,
      draggable: true,
      name: element.id,
    });
    void this.loadImage(this.proxyUrl(element.imageUrl)).then(img => {
      node.image(img);
      node.getLayer()?.batchDraw();
    }).catch(() => { /* the label still marks the spot */ });

    node.on('click tap', () => this.zone.run(() => this.select(element.id)));
    node.on('dragmove', () => this.positionLabel(element.id));
    node.on('dragend', () => {
      this.updateElementModel(element.id, { x: node.x(), y: node.y() });
    });
    node.on('transform', () => this.positionLabel(element.id));
    node.on('transformend', () => {
      const w = Math.max(16, node.width() * node.scaleX());
      const h = Math.max(16, node.height() * node.scaleY());
      node.scaleX(1);
      node.scaleY(1);
      node.width(w);
      node.height(h);
      node.offsetX(w / 2);
      node.offsetY(h / 2);
      this.positionLabel(element.id);
      this.updateElementModel(element.id, { width: w, height: h, rotation: node.rotation() });
    });

    this.elementLayer!.add(node);
    const label = this.makeLabel(element);
    if (label) this.labelLayer!.add(label);
    this.nodes.set(element.id, { node, label });
    this.positionLabel(element.id);
  }

  /** A shape's points as they are now; the element a node was drawn from goes stale once it's dragged. */
  private currentPoints(element: PathElement | RegionElement): MapPoint[] {
    const current = this.elements().find(e => e.id === element.id);
    return current && current.kind !== 'image' ? current.points : element.points;
  }

  /** Konva line geometry for a path/region: sampled beziers once handles exist, else the tension spline. */
  private lineGeometry(points: MapPoint[], closed: boolean, tension: number | undefined): { points: number[]; tension: number } {
    if (hasHandles(points)) return { points: flattenCurve(points, closed), tension: 0 };
    return { points: points.flatMap(p => [p.x, p.y]), tension: tension ?? 0 };
  }

  private addPathNode(element: PathElement): void {
    const preset = this.registry.pathPreset(element.typeId);
    if (preset?.varyWidth && element.points.length >= 2) {
      this.addVariableWidthPathNode(element);
      return;
    }

    const geometry = this.lineGeometry(element.points, false, element.tension);
    const line = new Konva.Line({
      points: geometry.points,
      stroke: element.stroke,
      strokeWidth: element.strokeWidth,
      tension: geometry.tension,
      ...(element.dash ? { dash: element.dash } : {}),
      lineCap: 'round',
      lineJoin: 'round',
      hitStrokeWidth: Math.max(16, element.strokeWidth + 12),
      draggable: true,
      name: element.id,
    });
    line.on('click tap', () => this.zone.run(() => this.select(element.id)));
    line.on('dragmove', () => {
      this.positionLabel(element.id);
      this.followHandles(line);
    });
    line.on('dragend', () => {
      const dx = line.x();
      const dy = line.y();
      line.position({ x: 0, y: 0 });
      const moved = translatePoints(this.currentPoints(element), dx, dy);
      line.points(this.lineGeometry(moved, false, element.tension).points);
      this.updateElementModel(element.id, { points: moved });
      this.positionLabel(element.id);
      this.refreshHandles();
    });

    this.elementLayer!.add(line);
    const label = this.makeLabel(element);
    if (label) this.labelLayer!.add(label);
    this.nodes.set(element.id, { node: line, label });
    this.positionLabel(element.id);
  }

  /**
   * Renders a region as a closed, filled, smooth curve through its points.
   * The interior uses the fill colour at a low opacity while the border uses
   * it at a high opacity, so the area reads as a translucent wash with a
   * defined edge.
   */
  private addRegionNode(element: RegionElement): void {
    const geometry = this.lineGeometry(element.points, true, element.tension);
    const line = new Konva.Line({
      points: geometry.points,
      closed: true,
      tension: geometry.tension,
      fill: this.rgba(element.fill, element.fillOpacity),
      stroke: this.rgba(element.stroke, element.strokeOpacity),
      strokeWidth: element.strokeWidth,
      lineCap: 'round',
      lineJoin: 'round',
      draggable: true,
      name: element.id,
    });
    line.setAttr('isRegion', true);
    line.on('click tap', () => this.zone.run(() => this.select(element.id)));
    line.on('dragmove', () => {
      this.positionLabel(element.id);
      this.followHandles(line);
    });
    line.on('dragend', () => {
      const dx = line.x();
      const dy = line.y();
      line.position({ x: 0, y: 0 });
      const moved = translatePoints(this.currentPoints(element), dx, dy);
      line.points(this.lineGeometry(moved, true, element.tension).points);
      this.updateElementModel(element.id, { points: moved });
      this.positionLabel(element.id);
      this.refreshHandles();
    });

    this.elementLayer!.add(line);
    const label = this.makeLabel(element);
    if (label) this.labelLayer!.add(label);
    this.nodes.set(element.id, { node: line, label });
    this.positionLabel(element.id);
  }

  /** Converts a hex colour + 0–1 alpha into an `rgba()` string. */
  private rgba(hex: string, alpha: number): string {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    const a = Math.max(0, Math.min(1, alpha));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  /**
   * Renders a river as a filled polygon whose width varies organically at each
   * point. Each side of the river is a smooth quadratic-bezier curve drawn
   * through perpendicular offset points; the widths are determined by a stable
   * deterministic function of the point coordinates so the shape never changes
   * on re-render.
   */
  private addVariableWidthPathNode(element: PathElement): void {
    const anchors = element.points;
    const baseHalf = element.strokeWidth / 2;

    // Stable pseudo-random half-width per anchor, range 0.35×–1.65× base.
    const anchorHalf = anchors.map((p, i) =>
      baseHalf * (0.35 + (Math.sin(i * 2.399 + p.x * 0.017 + p.y * 0.023) * 0.5 + 0.5) * 1.3),
    );
    // Bezier rivers are drawn through samples of the curve, with the width
    // interpolated between anchors; otherwise the anchors are the samples.
    const samples = hasHandles(anchors)
      ? sampleCurve(anchors, false, 12)
      : anchors.map((p, i) => ({ x: p.x, y: p.y, u: i }));
    const pts = samples;
    const halfWidths = samples.map(s => {
      const i0 = Math.min(Math.floor(s.u), anchors.length - 1);
      const i1 = Math.min(i0 + 1, anchors.length - 1);
      const f = s.u - i0;
      return anchorHalf[i0] * (1 - f) + anchorHalf[i1] * f;
    });

    // Perpendicular unit normal at each point (averaged over neighbouring segments).
    const normals = pts.map((_, i) => {
      const prev = pts[i - 1] ?? pts[i];
      const next = pts[i + 1] ?? pts[i];
      const dx = next.x - prev.x;
      const dy = next.y - prev.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      return { nx: -dy / len, ny: dx / len };
    });

    const left  = pts.map((p, i) => ({ x: p.x + normals[i].nx * halfWidths[i], y: p.y + normals[i].ny * halfWidths[i] }));
    const right = pts.map((p, i) => ({ x: p.x - normals[i].nx * halfWidths[i], y: p.y - normals[i].ny * halfWidths[i] }));

    /** Draw a smooth open curve through a set of points using quadratic beziers. */
    const curveThroughPoints = (ctx: CanvasRenderingContext2D, curve: Vec[]) => {
      ctx.moveTo(curve[0].x, curve[0].y);
      for (let i = 0; i < curve.length - 1; i++) {
        const mx = (curve[i].x + curve[i + 1].x) / 2;
        const my = (curve[i].y + curve[i + 1].y) / 2;
        ctx.quadraticCurveTo(curve[i].x, curve[i].y, mx, my);
      }
      ctx.lineTo(curve[curve.length - 1].x, curve[curve.length - 1].y);
    };

    /** Traces the river's outline: down the left bank, back up the right. */
    const traceOutline = (ctx: CanvasRenderingContext2D) => {
      ctx.beginPath();
      curveThroughPoints(ctx, left);
      const rightReversed = [...right].reverse();
      for (let i = 0; i < rightReversed.length - 1; i++) {
        const mx = (rightReversed[i].x + rightReversed[i + 1].x) / 2;
        const my = (rightReversed[i].y + rightReversed[i + 1].y) / 2;
        ctx.quadraticCurveTo(rightReversed[i].x, rightReversed[i].y, mx, my);
      }
      ctx.lineTo(right[0].x, right[0].y);
      ctx.closePath();
    };

    const shape: Konva.Shape = new Konva.Shape({
      sceneFunc: (ctx) => {
        const raw = ctx as unknown as CanvasRenderingContext2D;
        traceOutline(raw);
        raw.fillStyle = element.stroke;
        raw.fill();
      },
      hitFunc: (ctx) => {
        // Paint with this shape's own hit colour: Konva maps that colour back
        // to the shape, and an unset fillStyle would carry over whichever
        // shape was hit-drawn before (selecting it instead).
        const raw = ctx as unknown as CanvasRenderingContext2D;
        raw.fillStyle = shape.colorKey;
        raw.strokeStyle = shape.colorKey;
        traceOutline(raw);
        raw.fill();
        // A thin river stays easy to grab: also stroke its centre line wide.
        raw.beginPath();
        curveThroughPoints(raw, pts);
        raw.lineWidth = Math.max(16, element.strokeWidth + 12);
        raw.lineCap = 'round';
        raw.lineJoin = 'round';
        raw.stroke();
      },
      draggable: true,
      name: element.id,
    });

    // Rivers aren't Lines, so give positionLabel the spot to use: the middle
    // of the river, lifted clear of its bank.
    const middle = pointAtHalfLength(pts);
    const maxHalf = Math.max(...halfWidths);
    shape.setAttr('labelAnchor', { x: middle.x, y: middle.y - maxHalf - 6 });

    shape.on('click tap', () => this.zone.run(() => this.select(element.id)));
    shape.on('dragmove', () => {
      this.positionLabel(element.id);
      this.followHandles(shape);
    });
    shape.on('dragend', () => {
      const dx = shape.x();
      const dy = shape.y();
      shape.position({ x: 0, y: 0 });
      const moved = translatePoints(this.currentPoints(element), dx, dy);
      this.updateElementModel(element.id, { points: moved });
      this.positionLabel(element.id);
      // Re-render so the offset polygons reflect the new coords.
      this.renderElements();
    });

    this.elementLayer!.add(shape);
    const label = this.makeLabel(element);
    if (label) this.labelLayer!.add(label);
    this.nodes.set(element.id, { node: shape, label });
    this.positionLabel(element.id);
  }

  private makeLabel(element: MapElement): Konva.Text | undefined {
    if (!element.label || element.labelVisible === false) return undefined;
    const text = new Konva.Text({
      text: element.label,
      fontSize: 16,
      fontStyle: '600',
      fill: '#2b2b2b',
      stroke: '#ffffff',
      strokeWidth: 3,
      fillAfterStrokeEnabled: true,
      align: 'center',
      listening: false,
    });
    // Long names wrap instead of running across their neighbours.
    if (text.width() > 200) text.width(200);
    return text;
  }

  private positionLabel(id: string): void {
    const entry = this.nodes.get(id);
    if (!entry?.label) return;
    const { node, label } = entry;
    label.offsetX(label.width() / 2);
    if (node instanceof Konva.Image) {
      const below = node.y() + node.height() / 2 + 6;
      // At the bottom edge the name would be cut off, so it goes above the stamp.
      const overflows = !!this.map && node.y() <= this.map.height && below + label.height() > this.map.height;
      label.position({ x: node.x(), y: overflows ? node.y() - node.height() / 2 - 6 - label.height() : below });
    } else if (node instanceof Konva.Line && node.getAttr('isRegion')) {
      // Centre the label on the polygon's centroid.
      const pts = node.points();
      let cx = 0;
      let cy = 0;
      const n = pts.length / 2;
      for (let i = 0; i < pts.length; i += 2) {
        cx += pts[i];
        cy += pts[i + 1];
      }
      label.offsetY(label.height() / 2);
      label.position({ x: node.x() + cx / n, y: node.y() + cy / n });
    } else if (node instanceof Konva.Line) {
      const pts = node.points();
      const vecs: Vec[] = [];
      for (let i = 0; i < pts.length; i += 2) vecs.push({ x: pts[i], y: pts[i + 1] });
      const middle = pointAtHalfLength(vecs);
      label.offsetY(label.height());
      label.position({ x: node.x() + middle.x, y: node.y() + middle.y - node.strokeWidth() / 2 - 6 });
    } else {
      const anchor = node.getAttr('labelAnchor') as Vec | undefined;
      if (anchor) {
        label.offsetY(label.height());
        label.position({ x: node.x() + anchor.x, y: node.y() + anchor.y });
      }
    }
    label.getLayer()?.batchDraw();
  }

  private reattachTransformer(): void {
    const id = this.selectedId();
    const entry = id ? this.nodes.get(id) : undefined;
    // Only image elements get resize/rotate handles.
    if (entry && entry.node instanceof Konva.Image) {
      const locked = !!this.selectedElement()?.locked;
      this.transformer?.setAttrs({ resizeEnabled: !locked, rotateEnabled: !locked, listening: !locked });
      this.transformer?.nodes([entry.node]);
    } else {
      this.transformer?.nodes([]);
    }
    this.refreshHandles();
    this.overlayLayer?.batchDraw();
  }

  // ===================== Vertex handles =====================

  /** The selected path/region node and its points, or null when nothing is editable. */
  private editableTarget(): { id: string; node: Konva.Node; points: MapPoint[]; closed: boolean } | null {
    const el = this.selectedElement();
    if (!el || el.kind === 'image' || el.locked || this.mode() !== 'select') return null;
    const entry = this.nodes.get(el.id);
    if (!entry) return null;
    return { id: el.id, node: entry.node, points: el.points, closed: el.kind === 'region' };
  }

  /** Rebuilds the draggable vertex handles (and add-point midpoints) for the selection. */
  private refreshHandles(): void {
    const group = this.handleGroup;
    if (!group) return;
    group.destroyChildren();
    group.position({ x: 0, y: 0 });
    const target = this.editableTarget();
    if (!target) {
      this.refreshControls();
      return;
    }
    const { id, points, closed } = target;
    // Keep handles a constant on-screen size regardless of zoom.
    const inv = 1 / (this.stage?.scaleX() || 1);
    // Copy edited live while a vertex is dragged; handles ride along unchanged.
    const working = points.map(p => ({ ...p }));

    segmentMidpoints(points, closed).forEach(mid => {
      const add = new Konva.Circle({
        x: mid.point.x,
        y: mid.point.y,
        radius: 5 * inv,
        fill: '#ffffff',
        opacity: 0.7,
        stroke: '#1976d2',
        strokeWidth: 1.5 * inv,
        hitStrokeWidth: 12 * inv,
        name: 'handle-add',
      });
      add.on('click tap', () => {
        const current = this.selectedElement();
        if (!current || current.kind === 'image' || current.id !== id) return;
        this.commitPoints(id, insertAtMidpoint(current.points, mid.index - 1));
      });
      this.setHandleCursor(add, 'copy');
      group.add(add);
    });

    points.forEach((p, i) => {
      const vertex = new Konva.Circle({
        x: p.x,
        y: p.y,
        radius: 7 * inv,
        fill: i === this.selectedVertex() ? '#e53935' : '#1976d2',
        stroke: '#ffffff',
        strokeWidth: 2 * inv,
        hitStrokeWidth: 12 * inv,
        draggable: true,
        name: 'handle-vertex',
      });
      vertex.on('mousedown touchstart', () => this.pickVertex(i));
      vertex.on('click tap', e => {
        // Alt-click toggles smooth / corner, like Illustrator's convert-anchor tool.
        if ((e.evt as MouseEvent).altKey) this.zone.run(() => this.toggleVertexSmooth(i));
      });
      vertex.on('dragmove', () => {
        working[i] = { ...working[i], x: vertex.x(), y: vertex.y() };
        this.previewPoints(id, working);
        // The picked vertex's curve handles travel with it.
        if (i === this.selectedVertex() && this.controlGroup) {
          this.controlGroup.position({ x: vertex.x() - p.x, y: vertex.y() - p.y });
        }
      });
      vertex.on('dragend', () => {
        this.updateElementModel(id, { points: working });
        // Rebuild after Konva finishes with the dragged node. This also
        // re-renders variable-width rivers, which cannot be previewed live.
        setTimeout(() => {
          if (!this.destroyed) this.zone.runOutsideAngular(() => this.renderElements());
        });
      });
      vertex.on('dblclick dbltap', () => {
        const current = this.selectedElement();
        if (!current || current.kind === 'image' || current.id !== id) return;
        this.commitPoints(id, removePoint(current.points, i, closed));
      });
      this.setHandleCursor(vertex, 'move');
      group.add(vertex);
    });
    this.refreshControls();
  }

  /** Shows the bezier handles of the picked vertex; dragging one reshapes the curve through it. */
  private refreshControls(): void {
    const group = this.controlGroup;
    if (!group) return;
    group.destroyChildren();
    group.position(this.handleGroup?.position() ?? { x: 0, y: 0 });
    const target = this.editableTarget();
    const i = this.selectedVertex();
    if (!target || i < 0 || i >= target.points.length) {
      this.overlayLayer?.batchDraw();
      return;
    }
    const { id, points } = target;
    const anchor = points[i];
    const inv = 1 / (this.stage?.scaleX() || 1);
    const wasSmooth = isSmooth(anchor);
    const working = points.map(p => ({ ...p }));
    const keys: HandleKey[] = ['hIn', 'hOut'];
    const lines = new Map<HandleKey, Konva.Line>();
    const dots = new Map<HandleKey, Konva.Circle>();

    const sync = () => {
      for (const key of keys) {
        const h = working[i][key];
        lines.get(key)?.points([anchor.x, anchor.y, anchor.x + (h?.x ?? 0), anchor.y + (h?.y ?? 0)]);
        dots.get(key)?.position({ x: anchor.x + (h?.x ?? 0), y: anchor.y + (h?.y ?? 0) });
      }
    };

    for (const key of keys) {
      if (!anchor[key]) continue;
      const line = new Konva.Line({ stroke: '#1976d2', strokeWidth: 1 * inv, listening: false });
      const dot = new Konva.Circle({
        radius: 5 * inv,
        fill: '#ffffff',
        stroke: '#1976d2',
        strokeWidth: 2 * inv,
        hitStrokeWidth: 12 * inv,
        draggable: true,
        name: 'handle-control',
      });
      lines.set(key, line);
      dots.set(key, dot);
      dot.on('dragmove', e => {
        const independent = !!(e.evt as MouseEvent).altKey;
        working[i] = dragHandle(working[i], key, { x: dot.x() - anchor.x, y: dot.y() - anchor.y }, independent, wasSmooth);
        sync();
        this.previewPoints(id, working);
      });
      dot.on('dragend', () => {
        this.updateElementModel(id, { points: working });
        setTimeout(() => {
          if (!this.destroyed) this.zone.runOutsideAngular(() => this.renderElements());
        });
      });
      this.setHandleCursor(dot, 'move');
      group.add(line, dot);
    }
    sync();
    this.overlayLayer?.batchDraw();
  }

  /** Marks a vertex as the target of Delete / curve editing and recolours the handles in place. */
  private pickVertex(index: number): void {
    this.zone.run(() => this.selectedVertex.set(index));
    this.handleGroup?.find('.handle-vertex').forEach((v, i) =>
      (v as Konva.Circle).fill(i === index ? '#e53935' : '#1976d2'),
    );
    this.refreshControls();
  }

  /** Switches the picked vertex between a sharp corner and a smooth curve. */
  toggleVertexSmooth(index = this.selectedVertex()): void {
    const el = this.selectedElement();
    if (!el || el.kind === 'image' || el.locked || index < 0 || index >= el.points.length) return;
    const closed = el.kind === 'region';
    // A tension-smoothed outline becomes explicit handles first so it keeps its look.
    const base = toBezierPoints(el.points, closed, el.tension ?? 0);
    const p = base[index];
    const next = p.hIn || p.hOut ? setCorner(base, index) : setSmooth(base, index, closed);
    this.commitPoints(el.id, next, index);
  }

  private setHandleCursor(handle: Konva.Node, cursor: string): void {
    handle.on('mouseenter', () => {
      if (this.stage && !this.panning) this.stage.container().style.cursor = cursor;
    });
    handle.on('mouseleave', () => {
      if (this.stage && !this.panning) this.stage.container().style.cursor = '';
    });
  }

  /** Live-updates a line/region while a vertex or handle is dragged (rivers refresh on drop). */
  private previewPoints(id: string, points: MapPoint[]): void {
    const node = this.nodes.get(id)?.node;
    const el = this.elements().find(e => e.id === id);
    if (node instanceof Konva.Line && el && el.kind !== 'image') {
      const geometry = this.lineGeometry(points, el.kind === 'region', el.tension);
      node.points(geometry.points);
      node.tension(geometry.tension);
      this.positionLabel(id);
      node.getLayer()?.batchDraw();
    }
  }

  /** Applies a structural point change (add/remove/convert) and redraws everything. */
  private commitPoints(id: string, points: MapPoint[], keepVertex = -1): void {
    this.zone.run(() => this.selectedVertex.set(keepVertex));
    this.updateElementModel(id, { points });
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  /** Moves the handles with an element that is mid-drag. */
  private followHandles(node: Konva.Node): void {
    if (!this.handleGroup || this.editableTarget()?.node !== node) return;
    this.handleGroup.position({ x: node.x(), y: node.y() });
    this.controlGroup?.position({ x: node.x(), y: node.y() });
    this.overlayLayer?.batchDraw();
  }

  // ===================== Selection & mutation =====================

  select(id: string | null): void {
    if (id !== this.selectedId()) this.selectedVertex.set(-1);
    this.selectedId.set(id);
    this.zone.runOutsideAngular(() => {
      this.reattachTransformer();
      // Once the panel has laid out, bring the row into view in the elements list.
      if (id) setTimeout(() => document.getElementById('map-element-' + id)?.scrollIntoView({ block: 'nearest' }));
    });
  }

  /** Selects from the elements list, panning the canvas when the element is off screen. */
  selectFromList(el: MapElement): void {
    this.select(el.id);
    if (!this.stage) return;
    const scale = this.stage.scaleX();
    const c = elementCenter(el);
    const x = c.x * scale + this.stage.x();
    const y = c.y * scale + this.stage.y();
    if (x >= 0 && y >= 0 && x <= this.stage.width() && y <= this.stage.height()) return;
    this.fitted = false;
    this.stage.position({ x: this.stage.width() / 2 - c.x * scale, y: this.stage.height() / 2 - c.y * scale });
    this.stage.batchDraw();
  }

  toggleLocked(id: string): void {
    this.selectedVertex.set(-1);
    this.elements.update(els => els.map(e => (e.id === id ? { ...e, locked: !e.locked } : e)));
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  /** Sets a line's colour and/or thickness. */
  setPathStyle(id: string, patch: { stroke?: string; strokeWidth?: number }): void {
    this.updateElementModel(id, patch);
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  duplicateSelected(): void {
    const el = this.selectedElement();
    if (el) this.addElement(duplicateElement(el, uuidv4()));
  }

  /** Puts a new element on the map at its natural depth and selects it. */
  private addElement(element: MapElement): void {
    this.zone.run(() => {
      this.elements.update(els => insertElement(els, element));
      this.markDirty();
      this.select(element.id);
    });
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  /** Geometry write-back: updates the model + autosave without a full redraw. */
  private updateElementModel(id: string, patch: Partial<ImageElement> & Partial<PathElement> & Partial<RegionElement>): void {
    this.zone.run(() => {
      this.elements.update(els => els.map(e => (e.id === id ? ({ ...e, ...patch } as MapElement) : e)));
      this.markDirty();
    });
  }

  setLabel(id: string, label: string): void {
    this.elements.update(els => els.map(e => (e.id === id ? { ...e, label } : e)));
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  toggleLabelVisible(id: string, visible: boolean): void {
    this.elements.update(els => els.map(e => (e.id === id ? { ...e, labelVisible: visible } : e)));
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  /** Sets a region's colour (interior + border share the same hue). */
  setRegionColor(id: string, color: string): void {
    this.patchRegion(id, { fill: color, stroke: color });
  }

  /** Sets a region's interior opacity (0–1). */
  setRegionFillOpacity(id: string, opacity: number): void {
    this.patchRegion(id, { fillOpacity: Math.max(0, Math.min(1, opacity)) });
  }

  /** Sets a region's border opacity (0–1). */
  setRegionStrokeOpacity(id: string, opacity: number): void {
    this.patchRegion(id, { strokeOpacity: Math.max(0, Math.min(1, opacity)) });
  }

  private patchRegion(id: string, patch: Partial<RegionElement>): void {
    this.elements.update(els =>
      els.map(e => (e.id === id && e.kind === 'region' ? { ...e, ...patch } : e)),
    );
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  /**
   * Reorders the z-stack from a drag-and-drop in the elements panel. The list
   * is rendered top-of-stack first (highest z), so after moving the dragged
   * item we reassign z descending from the top of the list.
   */
  reorderElements(event: CdkDragDrop<MapElement[]>): void {
    if (event.previousIndex === event.currentIndex) return;
    const ordered = [...this.elementsByZ()];
    moveItemInArray(ordered, event.previousIndex, event.currentIndex);
    const top = ordered.length - 1;
    const updated = ordered.map((e, i) => ({ ...e, z: top - i } as MapElement));
    this.elements.set(updated);
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  bringForward(id: string): void {
    this.restack(id, +1);
  }

  sendBackward(id: string): void {
    this.restack(id, -1);
  }

  private restack(id: string, dir: number): void {
    const ordered = [...this.elements()].sort((a, b) => a.z - b.z);
    const idx = ordered.findIndex(e => e.id === id);
    const swap = idx + dir;
    if (idx < 0 || swap < 0 || swap >= ordered.length) return;
    [ordered[idx], ordered[swap]] = [ordered[swap], ordered[idx]];
    this.elements.set(ordered.map((e, i) => ({ ...e, z: i } as MapElement)));
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  /** Removes the picked vertex from the selected path/region (keeps the minimum point count). */
  private deleteSelectedVertex(): void {
    const el = this.selectedElement();
    if (!el || el.kind === 'image') return;
    const next = removePoint(el.points, this.selectedVertex(), el.kind === 'region');
    if (next === el.points) return;
    this.commitPoints(el.id, next);
  }

  deleteSelected(): void {
    const el = this.selectedElement();
    if (!el || el.locked) return;
    this.delete(el.id);
  }

  delete(id: string): void {
    this.elements.update(els => els.filter(e => e.id !== id));
    if (this.selectedId() === id) this.selectedId.set(null);
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  /** Nudge the selected element with the arrow keys (accessible movement). */
  nudgeSelected(dx: number, dy: number): void {
    const el = this.selectedElement();
    if (!el || el.locked) return;
    this.elements.update(els => els.map(e => (e.id === el.id ? moveElement(e, dx, dy) : e)));
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  // ===================== Path drawing =====================

  selectTool(typeId: string): void {
    if (this.mode() === typeId) {
      this.cancelPath();
      return;
    }
    this.select(null);
    this.mode.set(typeId);
    this.drawing.set(true);
    this.draftPoints = [];
    this.draftPreview = null;
    this.syncDraftCount();
    this.zone.runOutsideAngular(() => {
      this.stage?.draggable(false);
      // Existing elements must not swallow clicks while drawing over them.
      this.elementLayer?.listening(false);
      // Enter / Escape / Space should reach the map, not the tool button.
      this.focusCanvas();
    });
  }

  private syncDraftCount(): void {
    this.zone.run(() => this.draftCount.set(this.draftPoints.length));
  }

  private beginPenPoint(): void {
    const pos = this.pointerPos();
    if (!pos) return;
    this.draftPoints.push({ x: pos.x, y: pos.y });
    this.syncDraftCount();
    this.penDrag = { index: this.draftPoints.length - 1, start: pos };
    this.draftPreview = null;
    this.renderDraft();
  }

  /** While the pointer is held, pulls symmetric handles out of the anchor just placed. */
  private dragPenHandle(): void {
    const drag = this.penDrag;
    const pos = this.pointerPos();
    const anchor = drag && this.draftPoints[drag.index];
    if (!drag || !pos || !anchor) return;
    const v = { x: pos.x - drag.start.x, y: pos.y - drag.start.y };
    // A press that barely moves stays a corner point.
    if (Math.hypot(v.x, v.y) * (this.stage?.scaleX() || 1) < 4) return;
    anchor.hOut = v;
    anchor.hIn = { x: -v.x, y: -v.y };
  }

  /** The draft without the extra anchor a double-click leaves on the same spot. */
  private trimmedDraft(): MapPoint[] {
    return dedupeTrailing(this.draftPoints, 4 / (this.stage?.scaleX() || 1));
  }

  finishPath(): void {
    const pathPreset = this.registry.pathPreset(this.mode());
    const regionPreset = this.registry.regionPreset(this.mode());
    let element: MapElement | null = null;
    const drawn = this.trimmedDraft();
    if (pathPreset && drawn.length >= 2) {
      const path = this.registry.createPathElement(uuidv4(), pathPreset);
      path.points = drawn;
      element = path;
    } else if (regionPreset && drawn.length >= 3) {
      const region = this.registry.createRegionElement(uuidv4(), regionPreset);
      region.points = drawn;
      element = region;
    }
    if (!element) {
      // Too few points: keep drawing rather than throwing the draft away.
      this.draftPoints = drawn;
      this.syncDraftCount();
      this.zone.runOutsideAngular(() => this.renderDraft());
      return;
    }
    this.zone.run(() => this.cancelPath());
    this.addElement(element);
  }

  cancelPath(): void {
    this.mode.set('select');
    this.drawing.set(false);
    this.draftPoints = [];
    this.draftPreview = null;
    this.syncDraftCount();
    this.penDrag = null;
    this.draftLine?.destroy();
    this.draftLine = undefined;
    this.draftGuides?.destroyChildren();
    this.zone.runOutsideAngular(() => {
      this.stage?.draggable(true);
      this.elementLayer?.listening(true);
      this.overlayLayer?.batchDraw();
    });
  }

  private renderDraft(): void {
    if (!this.overlayLayer) return;
    const pathPreset = this.registry.pathPreset(this.mode());
    const regionPreset = this.registry.regionPreset(this.mode());
    if (!pathPreset && !regionPreset) return;
    const pts: MapPoint[] = [...this.draftPoints];
    if (this.draftPreview) pts.push(this.draftPreview);
    const curved = hasHandles(pts);
    const flat = curved ? flattenCurve(pts, !!regionPreset) : pts.flatMap(p => [p.x, p.y]);
    if (!this.draftLine) {
      this.draftLine = new Konva.Line(
        regionPreset
          ? {
              stroke: this.rgba(regionPreset.fill, regionPreset.strokeOpacity),
              strokeWidth: regionPreset.strokeWidth,
              tension: regionPreset.tension,
              dash: [10, 6],
              closed: true,
              fill: this.rgba(regionPreset.fill, regionPreset.fillOpacity),
              lineCap: 'round',
              lineJoin: 'round',
              listening: false,
            }
          : {
              stroke: pathPreset!.stroke,
              strokeWidth: pathPreset!.strokeWidth,
              tension: pathPreset!.tension,
              dash: pathPreset!.dash ?? [10, 6],
              lineCap: 'round',
              lineJoin: 'round',
              listening: false,
            },
      );
      this.overlayLayer.add(this.draftLine);
    }
    this.draftLine.points(flat);
    this.draftLine.tension(curved ? 0 : (regionPreset ?? pathPreset)!.tension);
    this.renderDraftGuides();
    this.overlayLayer.batchDraw();
  }

  /** Draws the handles of the anchor being pulled out, as the pen tool does. */
  private renderDraftGuides(): void {
    const guides = this.draftGuides;
    if (!guides) return;
    guides.destroyChildren();
    const drag = this.penDrag;
    const anchor = drag && this.draftPoints[drag.index];
    if (!anchor?.hOut || !anchor.hIn) return;
    const inv = 1 / (this.stage?.scaleX() || 1);
    guides.add(new Konva.Line({
      points: [anchor.x + anchor.hIn.x, anchor.y + anchor.hIn.y, anchor.x + anchor.hOut.x, anchor.y + anchor.hOut.y],
      stroke: '#1976d2',
      strokeWidth: 1 * inv,
    }));
    for (const h of [anchor.hIn, anchor.hOut]) {
      guides.add(new Konva.Circle({
        x: anchor.x + h.x,
        y: anchor.y + h.y,
        radius: 4 * inv,
        fill: '#ffffff',
        stroke: '#1976d2',
        strokeWidth: 1.5 * inv,
      }));
    }
  }

  // ===================== Asset palette =====================

  private loadAssets(seriesId: string): void {
    this.assetService.getBySeries(seriesId).subscribe(assets => {
      this.assets.set(assets);
      this.reconcileLayout();
    });
  }

  private loadPlaces(seriesId: string): void {
    this.entityService.getBySeries(seriesId).subscribe(entities =>
      this.placeEntities.set(entities.filter(e => e.type === 'PLACE').sort((a, b) => a.name.localeCompare(b.name)))
    );
  }

  linkEntity(elementId: string, entityId: string | null): void {
    const place = this.placeEntities().find(p => p.id === entityId);
    this.elements.update(els => els.map(el => {
      if (el.id !== elementId || el.kind !== 'image') return el;
      // A stamp still carrying its default name takes the place's name.
      const unnamed = !el.label || el.label === this.assets().find(a => a.id === el.typeId)?.name;
      return { ...el, entityId: entityId ?? undefined, ...(place && unnamed ? { label: place.name } : {}) };
    }));
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  onAssetDragStart(ev: DragEvent, asset: MapAsset): void {
    ev.dataTransfer?.setData('text/plain', asset.id);
  }

  private onDrop(ev: DragEvent): void {
    ev.preventDefault();
    const assetId = ev.dataTransfer?.getData('text/plain');
    const asset = this.assets().find(a => a.id === assetId);
    if (!asset || !this.stage) return;
    this.stage.setPointersPositions(ev);
    const pos = this.stage.getRelativePointerPosition();
    if (!pos) return;
    void this.placeStamp(asset, pos);
  }

  /** Adds a stamp in the middle of the visible canvas (click or keyboard instead of dragging). */
  addStampToView(asset: MapAsset): void {
    if (!this.stage || !this.map || this.editingStamps()) return;
    if (this.mode() !== 'select') this.cancelPath();
    const scale = this.stage.scaleX();
    const center = {
      x: Math.max(0, Math.min(this.map.width, (this.stage.width() / 2 - this.stage.x()) / scale)),
      y: Math.max(0, Math.min(this.map.height, (this.stage.height() / 2 - this.stage.y()) / scale)),
    };
    void this.placeStamp(asset, freeSpot(this.elements(), center));
  }

  private async placeStamp(asset: MapAsset, pos: Vec): Promise<void> {
    const element = this.registry.createImageElement(uuidv4(), asset.id, asset.imageUrl, pos.x, pos.y, asset.name);
    try {
      const img = await this.loadImage(this.proxyUrl(asset.imageUrl));
      Object.assign(element, fitSize(img.naturalWidth, img.naturalHeight, this.registry.defaultImageSize));
    } catch { /* keep the default square footprint */ }
    if (!this.destroyed) this.addElement(element);
  }

  /** Deletes a stamp after confirming; its image file goes too, so placed copies are called out. */
  deleteAsset(asset: MapAsset): void {
    if (!this.map) return;
    const mapId = this.map.id;
    this.mapService.getBySeries(this.map.seriesId).pipe(
      map(maps => maps.filter(m => m.id !== mapId).flatMap(m => m.elements ?? [])),
      map(others => [...others, ...this.elements()].filter(e => e.kind === 'image' && e.imageUrl === asset.imageUrl).length),
      catchError(() => of(null)),
      switchMap(uses => {
        const warning =
          uses === null ? ' Any copies already placed on maps will lose their picture.'
          : uses > 0 ? ` It is placed ${uses === 1 ? 'once' : uses + ' times'} on maps in this series, and ${uses === 1 ? 'that copy' : 'those copies'} will lose ${uses === 1 ? 'its' : 'their'} picture.`
          : '';
        const data: ConfirmDialogData = {
          title: 'Delete stamp?',
          message: `"${asset.name}" will be permanently deleted.${warning}`,
          confirm: 'Delete',
        };
        return this.dialog.open(ConfirmDialogComponent, { data, width: '420px' }).afterClosed();
      }),
      filter(Boolean),
      switchMap(() => this.assetService.delete(asset.id)),
    ).subscribe({
      next: () => this.assets.update(list => list.filter(a => a.id !== asset.id)),
      error: () => this.snackBar.open('The stamp could not be deleted.', 'Dismiss', { duration: 5000 }),
    });
  }

  // ----- Categories & ordering -----

  private layoutKey(): string | null {
    return this.map ? `map-palette-layout:${this.map.seriesId}` : null;
  }

  private loadLayout(): void {
    const key = this.layoutKey();
    if (!key) return;
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PaletteLayout> & { collapsed?: string[] };
        this.layout.set({ categories: parsed.categories ?? [], itemOrder: parsed.itemOrder ?? {} });
        this.collapsed.set(new Set(parsed.collapsed ?? []));
      }
    } catch { /* ignore malformed layout */ }
  }

  /** Writes the current order + collapsed state to localStorage for this series. */
  private persistLayout(): void {
    const key = this.layoutKey();
    if (!key) return;
    const l = this.layout();
    localStorage.setItem(key, JSON.stringify({
      categories: l.categories,
      itemOrder: l.itemOrder,
      collapsed: [...this.collapsed()],
    }));
  }

  private patchLayout(partial: Partial<PaletteLayout>): void {
    this.layout.update(l => ({
      categories: partial.categories ?? l.categories,
      itemOrder: partial.itemOrder ? { ...l.itemOrder, ...partial.itemOrder } : l.itemOrder,
    }));
    this.persistLayout();
  }

  /** Folds any categories used by stamps into the saved order (called after assets load). */
  private reconcileLayout(): void {
    const cats = [...this.layout().categories];
    let changed = false;
    for (const a of this.assets()) {
      if (a.category && !cats.includes(a.category)) { cats.push(a.category); changed = true; }
    }
    if (changed) this.patchLayout({ categories: cats });
  }

  /** Adds a new, empty category as a drop target (deduped, case-insensitive). */
  addCategory(): void {
    const name = this.newCategoryName().trim();
    if (!name) return;
    if (!this.orderedCategories().some(c => c.toLowerCase() === name.toLowerCase())) {
      this.patchLayout({ categories: [...this.layout().categories, name] });
    }
    this.newCategoryName.set('');
  }

  /** Removes an empty category from the saved order. */
  removeCategory(name: string): void {
    this.patchLayout({
      categories: this.layout().categories.filter(c => c !== name),
      itemOrder: { [this.listId(name)]: [] },
    });
  }

  isCollapsed(name: string): boolean {
    // A search shows its matches even inside collapsed categories.
    return !this.stampQuery() && this.collapsed().has(name);
  }

  toggleCollapse(name: string): void {
    this.collapsed.update(set => {
      const next = new Set(set);
      next.has(name) ? next.delete(name) : next.add(name);
      return next;
    });
    this.persistLayout();
  }

  /** Reorders a category among its siblings. */
  onCategoryDrop(event: CdkDragDrop<string[]>): void {
    if (event.previousIndex === event.currentIndex) return;
    const names = [...this.orderedCategories()];
    moveItemInArray(names, event.previousIndex, event.currentIndex);
    this.patchLayout({ categories: names });
  }

  /**
   * Handles a stamp dropped onto a bucket: reorders within the bucket, or moves
   * it to another category (updating both buckets' order and the asset's category).
   */
  onItemDrop(event: CdkDragDrop<MapAsset[]>, targetListId: string, targetCategory: string): void {
    const targetIds = event.container.data.map(a => a.id);
    if (event.previousContainer === event.container) {
      if (event.previousIndex === event.currentIndex) return;
      moveItemInArray(targetIds, event.previousIndex, event.currentIndex);
      this.patchLayout({ itemOrder: { [targetListId]: targetIds } });
      return;
    }
    const asset = event.item.data;
    const srcListId = event.previousContainer.id;
    const srcIds = event.previousContainer.data.map(a => a.id).filter(id => id !== asset.id);
    targetIds.splice(event.currentIndex, 0, asset.id);
    this.patchLayout({ itemOrder: { [srcListId]: srcIds, [targetListId]: targetIds } });
    if ((asset.category ?? '') !== targetCategory) {
      const next = targetCategory || undefined;
      this.assets.update(list => list.map(a => (a.id === asset.id ? { ...a, category: next } : a)));
      this.assetService.update(asset.id, { category: targetCategory }).subscribe({
        error: () => this.loadAssets(this.map!.seriesId),
      });
    }
  }

  /** Renames a stamp from the inline edit-mode input. */
  renameAsset(asset: MapAsset, name: string): void {
    const trimmed = name.trim();
    if (!trimmed || trimmed === asset.name) return;
    this.assets.update(list => list.map(a => (a.id === asset.id ? { ...a, name: trimmed } : a)));
    this.assetService.update(asset.id, { name: trimmed }).subscribe({
      error: () => this.loadAssets(this.map!.seriesId),
    });
  }

  onUploadFile(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || !this.map) return;
    const name = file.name.replace(/\.[^.]+$/, '');
    this.uploading.set(true);
    this.assetService.upload(this.map.seriesId, file, name).subscribe({
      next: asset => {
        this.assets.update(list => [...list, asset]);
        this.uploading.set(false);
        input.value = '';
      },
      error: () => {
        this.uploading.set(false);
        input.value = '';
        this.snackBar.open('The stamp could not be uploaded.', 'Dismiss', { duration: 5000 });
      },
    });
  }

  /**
   * Opens the AI image generation dialog, offering existing stamps as optional
   * style references, and registers the generated image as a new palette stamp.
   */
  openGenerateStampDialog(): void {
    if (!this.map) return;
    const seriesId = this.map.seriesId;
    const sources: ImageGenSource[] = this.assets().map(a => ({
      url: a.imageUrl,
      thumbnailUrl: a.thumbnailUrl,
      label: a.name,
    }));

    const dialogRef = this.dialog.open(ImageGenDialogComponent, {
      width: '500px',
      data: {
        title: 'Generate Stamp',
        sources,
        sourceLabel: 'Style reference',
        sourceHint: 'Optionally match the look of an existing stamp.',
        categories: this.orderedCategories(),
      },
    });

    dialogRef.afterClosed().subscribe((result: ImageGenResult | undefined) => {
      if (!result) return;
      const name = stampNameFromPrompt(result.prompt);
      // Stamps sit on top of the map, so always ask for a cut-out with no backdrop.
      const prompt = `${result.prompt.trim()}. The image must have a transparent background with no scenery or backdrop behind the subject.`;
      this.generatingStamp.set(true);
      this.assetService
        .generateStamp(seriesId, prompt, name, result.referenceImageUrl, result.category)
        .subscribe({
          next: asset => {
            this.assets.update(list => [...list, asset]);
            this.generatingStamp.set(false);
          },
          error: () => {
            this.generatingStamp.set(false);
            this.snackBar.open('The stamp could not be generated.', 'Dismiss', { duration: 5000 });
          },
        });
    });
  }

  // ===================== Background controls =====================

  onBgColor(color: string): void {
    this.bgColor.set(color);
    if (this.map) this.map.background.color = color;
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderBackground());
  }

  onGridSize(input: HTMLInputElement): void {
    const n = normalizeGridSize(input.value) ?? this.gridSize();
    input.value = String(n);
    if (n === this.gridSize()) return;
    this.gridSize.set(n);
    if (this.map) this.map.background.gridSize = n;
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderBackground());
  }

  onTitle(title: string): void {
    this.title.set(title);
    this.markDirty();
  }

  onBgImageFile(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || !this.map) return;
    this.uploadingBg.set(true);
    const formData = new FormData();
    formData.append('file', file);
    this.http.post<{ url: string; thumbnailUrl: string }>('/api/upload', formData).subscribe({
      next: ({ url }) => {
        this.bgImageUrl.set(url);
        if (this.map) this.map.background.imageUrl = url;
        this.uploadingBg.set(false);
        this.markDirty();
        this.zone.runOutsideAngular(() => this.renderBackground());
        input.value = '';
      },
      error: () => {
        this.uploadingBg.set(false);
        input.value = '';
        this.snackBar.open('The background could not be uploaded.', 'Dismiss', { duration: 5000 });
      },
    });
  }

  clearBgImage(): void {
    this.bgImageUrl.set(null);
    if (this.map) this.map.background.imageUrl = undefined;
    this.markDirty();
    this.zone.runOutsideAngular(() => this.renderBackground());
  }

  // ===================== View transforms =====================

  private onWheel(e: Konva.KonvaEventObject<WheelEvent>): void {
    e.evt.preventDefault();
    if (!this.stage) return;
    const pointer = this.stage.getPointerPosition();
    if (pointer) this.zoomTo(this.stage.scaleX() * wheelZoomFactor(e.evt), pointer);
  }

  /** Zooms about a point on the canvas (the middle by default). */
  private zoomTo(scale: number, anchor?: Vec): void {
    if (!this.stage) return;
    this.fitted = false;
    const from = this.stage.scaleX();
    const to = clampZoom(scale);
    const at = anchor ?? { x: this.stage.width() / 2, y: this.stage.height() / 2 };
    this.stage.position(zoomAround(at, this.stage.position(), from, to));
    this.stage.scale({ x: to, y: to });
    this.viewChanged();
  }

  private viewChanged(): void {
    if (!this.stage) return;
    const scale = this.stage.scaleX();
    if (scale !== this.zoom()) this.zone.run(() => this.zoom.set(scale));
    this.refreshHandles();
    this.stage.batchDraw();
  }

  zoomBy(factor: number): void {
    this.zone.runOutsideAngular(() => this.zoomTo((this.stage?.scaleX() ?? 1) * factor));
  }

  zoomActual(): void {
    this.zone.runOutsideAngular(() => this.zoomTo(1));
  }

  /** Fits the whole map into the viewport on first render. */
  private fitView(): void {
    if (!this.stage || !this.map) return;
    const sw = this.stage.width();
    const sh = this.stage.height();
    if (!sw || !sh) return;
    const scale = Math.min(sw / this.map.width, sh / this.map.height) * 0.95;
    this.stage.scale({ x: scale, y: scale });
    this.stage.position({ x: (sw - this.map.width * scale) / 2, y: (sh - this.map.height * scale) / 2 });
    this.fitted = true;
    this.viewChanged();
  }

  resetView(): void {
    this.zone.runOutsideAngular(() => this.fitView());
  }

  private pointerPos(): { x: number; y: number } | null {
    return this.stage?.getRelativePointerPosition() ?? null;
  }

  private loadImage(url: string): Promise<HTMLImageElement> {
    const cached = this.imageCache.get(url);
    if (cached?.complete) return Promise.resolve(cached);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        this.imageCache.set(url, img);
        resolve(img);
      };
      img.onerror = reject;
      img.src = url;
    });
  }

  // ===================== Persistence =====================

  // ===================== Undo / redo =====================

  private static readonly HISTORY_LIMIT = 100;
  /** Edits closer together than this (slider drags, typing) share one undo step. */
  private static readonly HISTORY_MERGE_MS = 400;
  /** JSON of the editable state as of the last recorded change. */
  private historyBase = '';
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private lastHistoryMs = 0;
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);

  private historySnapshot(): string {
    const state: HistoryState = {
      elements: this.elements(),
      bgColor: this.bgColor(),
      bgImageUrl: this.bgImageUrl(),
      gridSize: this.gridSize(),
    };
    return JSON.stringify(state);
  }

  /** Records the state before the change that just happened. Call from markDirty. */
  private recordHistory(): void {
    const current = this.historySnapshot();
    if (current === this.historyBase) return;
    const now = Date.now();
    if (now - this.lastHistoryMs > MapEditorComponent.HISTORY_MERGE_MS || !this.undoStack.length) {
      this.undoStack.push(this.historyBase);
      if (this.undoStack.length > MapEditorComponent.HISTORY_LIMIT) this.undoStack.shift();
    }
    this.lastHistoryMs = now;
    this.historyBase = current;
    this.redoStack = [];
    this.canUndo.set(true);
    this.canRedo.set(false);
  }

  undo(): void {
    // Mid-draw: step back one draft point instead.
    if (this.mode() !== 'select') {
      if (this.draftPoints.length) {
        this.draftPoints.pop();
        this.syncDraftCount();
        this.zone.runOutsideAngular(() => this.renderDraft());
      }
      return;
    }
    const prev = this.undoStack.pop();
    if (prev === undefined) return;
    this.redoStack.push(this.historyBase);
    this.restoreHistory(prev);
  }

  redo(): void {
    if (this.mode() !== 'select') return;
    const next = this.redoStack.pop();
    if (next === undefined) return;
    this.undoStack.push(this.historyBase);
    this.restoreHistory(next);
  }

  private restoreHistory(json: string): void {
    this.historyBase = json;
    this.lastHistoryMs = 0;
    this.selectedVertex.set(-1);
    const state = JSON.parse(json) as HistoryState;
    const restored = state.elements;
    this.elements.set(restored);
    const bgChanged =
      state.bgColor !== this.bgColor() || state.bgImageUrl !== this.bgImageUrl() || state.gridSize !== this.gridSize();
    if (bgChanged) {
      this.bgColor.set(state.bgColor);
      this.bgImageUrl.set(state.bgImageUrl);
      this.gridSize.set(state.gridSize);
      this.zone.runOutsideAngular(() => this.renderBackground());
    }
    if (this.selectedId() && !restored.some(e => e.id === this.selectedId())) this.selectedId.set(null);
    this.canUndo.set(this.undoStack.length > 0);
    this.canRedo.set(this.redoStack.length > 0);
    this.unsaved = true;
    this.editVersion++;
    this.saveStatus.set('dirty');
    this.zone.runOutsideAngular(() => this.renderElements());
  }

  private markDirty(): void {
    this.recordHistory();
    this.unsaved = true;
    this.editVersion++;
    this.saveStatus.set('dirty');
  }

  private unsaved = false;
  private editVersion = 0;

  /** True when there are edits that haven't been saved. */
  hasUnsavedChanges(): boolean {
    return this.unsaved;
  }

  /** Route guard hook: confirms before leaving with unsaved edits. */
  confirmLeave(): boolean {
    return !this.hasUnsavedChanges() || confirm('You have unsaved changes to this map. Leave without saving?');
  }

  private onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (this.hasUnsavedChanges()) e.preventDefault();
  };

  save(): void {
    if (!this.map || this.destroyed || this.saveStatus() === 'saving') return;
    this.saveStatus.set('saving');
    const savedAt = this.editVersion;
    const base = this.map;
    // Capture synchronously so the preview matches exactly what is being saved.
    const snapshot = this.zone.runOutsideAngular(() => this.capturePreview());

    this.uploadPreview(snapshot).pipe(
      switchMap(thumbnailUrl => {
        const updated: SeriesMap = {
          ...base,
          ...(thumbnailUrl ? { thumbnailUrl } : {}),
          title: this.title().trim() || 'Untitled Map',
          elements: this.elements(),
          background: {
            ...base.background,
            kind: this.bgImageUrl() ? 'image' : 'color',
            color: this.bgColor(),
            gridSize: this.gridSize(),
            imageUrl: this.bgImageUrl() ?? undefined,
          },
        };
        return this.mapService.update(updated);
      }),
    ).subscribe({
      next: saved => {
        this.map = saved;
        this.headerService.set([
          { label: 'Maps', link: '/series/' + saved.seriesId + '/maps' },
          { label: saved.title },
        ]);
        // Edits made while the request was in flight stay unsaved.
        if (savedAt === this.editVersion) {
          this.unsaved = false;
          this.saveStatus.set('saved');
        } else {
          this.saveStatus.set('dirty');
        }
      },
      error: () => this.saveStatus.set('error'),
    });
  }

  /** Renders a clean (no handles/overlay) image of the whole map, or null if unavailable. */
  private capturePreview(): string | null {
    this.transformer?.hide();
    this.overlayLayer?.hide();
    this.elementLayer?.batchDraw();
    try {
      return this.captureSnapshot(0.8);
    } finally {
      this.transformer?.show();
      this.overlayLayer?.show();
      this.elementLayer?.batchDraw();
    }
  }

  /** Uploads the preview and emits its thumbnail URL; emits undefined (so the save still goes through) if there is none or it fails. */
  private uploadPreview(dataUrl: string | null): Observable<string | undefined> {
    if (!dataUrl) return of(undefined);
    const file = new File([this.dataUrlToBlob(dataUrl)], 'map-snapshot.png', { type: 'image/png' });
    const formData = new FormData();
    formData.append('file', file);
    return this.http.post<{ url: string; thumbnailUrl: string }>('/api/upload?thumbSize=1600', formData).pipe(
      map(res => res.thumbnailUrl as string | undefined),
      catchError(() => of(undefined)),
    );
  }

  /** Renders the full logical map to a data URL at the given pixel ratio,
   *  temporarily overriding the stage's current pan/zoom. */
  private captureSnapshot(pixelRatio: number): string | null {
    if (!this.stage || !this.map) return null;
    const { width, height } = this.map;
    const prevScale = this.stage.scaleX();
    const prevPos = this.stage.position();
    const prevW = this.stage.width();
    const prevH = this.stage.height();
    try {
      this.stage.scale({ x: 1, y: 1 });
      this.stage.position({ x: 0, y: 0 });
      this.stage.width(width);
      this.stage.height(height);
      return this.stage.toDataURL({ pixelRatio });
    } catch {
      return null;
    } finally {
      this.stage.width(prevW);
      this.stage.height(prevH);
      this.stage.scale({ x: prevScale, y: prevScale });
      this.stage.position(prevPos);
      this.stage.batchDraw();
    }
  }

  private dataUrlToBlob(dataUrl: string): Blob {
    const [header, data] = dataUrl.split(',');
    const mime = header.match(/:(.*?);/)![1];
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  // ===================== Keyboard =====================

  /** Space-drag pans from anywhere, even over a territory or while drawing. */
  private setPanning(on: boolean): void {
    if (this.panning === on || !this.stage) return;
    this.panning = on;
    const drawing = this.mode() !== 'select';
    this.stage.draggable(on || !drawing);
    this.elementLayer?.listening(!on && !drawing);
    this.overlayLayer?.listening(!on);
    this.stage.container().style.cursor = on ? 'grab' : '';
  }

  private onKeyUp = (e: KeyboardEvent) => {
    if (e.key === ' ') this.setPanning(false);
  };

  private onWindowBlur = () => this.setPanning(false);

  private onKeyDown = (e: KeyboardEvent) => {
    // Open dialogs, menus and selects own the keyboard.
    if (document.querySelector('.cdk-overlay-container :is(mat-dialog-container, .mat-mdc-menu-panel, .mat-mdc-select-panel)')) return;
    const mod = e.metaKey || e.ctrlKey;
    // Saving works from anywhere, including while typing a name.
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (this.hasUnsavedChanges()) this.zone.run(() => this.save());
      return;
    }
    if (e.key === 'Escape' && this.mode() !== 'select') {
      this.zone.run(() => this.cancelPath());
      return;
    }
    // Don't hijack typing in inputs.
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable || target?.getAttribute('role') === 'combobox') return;
    const onButton = !!target?.closest('button, a, [role="button"]');
    if (e.key === ' ' && !onButton) {
      e.preventDefault();
      this.setPanning(true);
      return;
    }
    if (e.key === 'Enter' && this.mode() !== 'select' && !onButton) {
      e.preventDefault();
      this.zone.run(() => this.finishPath());
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      this.zone.run(() => (e.shiftKey ? this.redo() : this.undo()));
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      this.zone.run(() => this.redo());
      return;
    }
    if (mod && e.key.toLowerCase() === 'd' && this.selectedId()) {
      e.preventDefault();
      this.zone.run(() => this.duplicateSelected());
      return;
    }
    if (mod) return;
    if (e.key === '+' || e.key === '=') return this.zoomBy(1.25);
    if (e.key === '-') return this.zoomBy(0.8);
    if (e.key === '0') return this.resetView();
    if (!this.selectedId()) return;
    if (e.key === 'Escape') {
      this.zone.run(() => this.select(null));
      return;
    }
    const step = e.shiftKey ? 10 : 1;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (this.selectedVertex() >= 0) {
        this.zone.run(() => this.deleteSelectedVertex());
      } else {
        this.zone.run(() => this.deleteSelected());
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.zone.run(() => this.nudgeSelected(0, -step));
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.zone.run(() => this.nudgeSelected(0, step));
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.zone.run(() => this.nudgeSelected(-step, 0));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      this.zone.run(() => this.nudgeSelected(step, 0));
    }
  };

  back(): void {
    const seriesId = this.map?.seriesId;
    this.router.navigate(seriesId ? ['/series', seriesId, 'maps'] : ['/maps']);
  }

  proxyUrl(url: string): string {
    const filename = url.split('/').pop();
    return filename ? `/api/image/${filename}` : url;
  }
}
