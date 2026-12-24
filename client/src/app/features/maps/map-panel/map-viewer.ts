import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { FIT_VIEW, MapView, panBy, zoomAt } from './map-view';

/** A map snapshot the reader can drag, scroll or pinch to look around. */
@Component({
  selector: 'app-map-viewer',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule, MatIconModule],
  template: `
    <div class="viewport" tabindex="0" role="group"
         [attr.aria-label]="alt() + '. Use the arrow keys to move, plus and minus to zoom, 0 to fit.'"
         [class.zoomed]="view().scale > 1" [class.dragging]="dragging()"
         (wheel)="onWheel($event)"
         (dblclick)="onDoubleClick($event)"
         (pointerdown)="onPointerDown($event)"
         (pointermove)="onPointerMove($event)"
         (pointerup)="onPointerEnd($event)"
         (pointercancel)="onPointerEnd($event)"
         (keydown)="onKeydown($event)">
      <img [src]="src()" [alt]="alt()" draggable="false" [style.transform]="transform()" />
    </div>
    <div class="controls">
      <button mat-icon-button type="button" (click)="zoom(1.5)" aria-label="Zoom in"><mat-icon>add</mat-icon></button>
      <button mat-icon-button type="button" (click)="zoom(1 / 1.5)" [disabled]="view().scale === 1"
              aria-label="Zoom out"><mat-icon>remove</mat-icon></button>
      <button mat-icon-button type="button" (click)="reset()" [disabled]="view().scale === 1"
              aria-label="Fit map to panel"><mat-icon>fit_screen</mat-icon></button>
    </div>
  `,
  styles: `
    :host { display: block; position: relative; overflow: hidden; height: 100%; }

    .viewport {
      width: 100%;
      height: 100%;
      overflow: hidden;
      touch-action: none;
      user-select: none;

      &:focus-visible { outline: 2px solid var(--mat-sys-primary); outline-offset: -2px; }
      &.zoomed { cursor: grab; }
      &.zoomed.dragging { cursor: grabbing; }
    }

    img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
      transform-origin: 0 0;
      pointer-events: none;
    }

    .controls {
      position: absolute;
      right: 12px;
      bottom: 12px;
      display: flex;
      flex-direction: column;
      border-radius: 24px;
      background: var(--mat-sys-surface-container-high);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
    }
  `,
})
export class MapViewerComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly src = input.required<string>();
  readonly alt = input.required<string>();

  /** Goes back to the whole map whenever a different one is shown. */
  readonly view = linkedSignal<string, MapView>({ source: this.src, computation: () => FIT_VIEW });
  readonly dragging = signal(false);
  readonly transform = computed(() => {
    const { scale, x, y } = this.view();
    return `translate(${x * 100}%, ${y * 100}%) scale(${scale})`;
  });

  /** Fingers or mouse buttons currently down, as viewport fractions. */
  private readonly pointers = new Map<number, { x: number; y: number }>();

  zoom(factor: number, x?: number, y?: number): void {
    this.view.update(v => zoomAt(v, factor, x, y));
  }

  reset(): void {
    this.view.set(FIT_VIEW);
  }

  onWheel(event: WheelEvent): void {
    event.preventDefault();
    const pixels = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 16 : event.deltaY;
    // A trackpad pinch arrives as ctrl+wheel with much smaller steps.
    const { x, y } = this.locate(event);
    this.zoom(Math.exp(-pixels * (event.ctrlKey ? 0.01 : 0.002)), x, y);
  }

  onDoubleClick(event: MouseEvent): void {
    const { x, y } = this.locate(event);
    this.zoom(2, x, y);
  }

  onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, this.locate(event));
    this.dragging.set(true);
  }

  onPointerMove(event: PointerEvent): void {
    const from = this.pointers.get(event.pointerId);
    if (!from) return;
    const to = this.locate(event);
    const other = [...this.pointers].find(([id]) => id !== event.pointerId)?.[1];
    this.pointers.set(event.pointerId, to);
    if (!other) {
      this.view.update(v => panBy(v, to.x - from.x, to.y - from.y));
      return;
    }
    // Pinch: follow the midpoint, and scale by how far the fingers spread.
    const { width, height } = this.host.nativeElement.getBoundingClientRect();
    const spread = (p: { x: number; y: number }) => Math.hypot((p.x - other.x) * width, (p.y - other.y) * height);
    const factor = spread(to) / Math.max(1, spread(from));
    this.view.update(v => zoomAt(
      panBy(v, (to.x - from.x) / 2, (to.y - from.y) / 2),
      factor, (to.x + other.x) / 2, (to.y + other.y) / 2,
    ));
  }

  onPointerEnd(event: PointerEvent): void {
    this.pointers.delete(event.pointerId);
    this.dragging.set(this.pointers.size > 0);
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const step = 0.15;
    switch (event.key) {
      case '+': case '=': this.zoom(1.5); break;
      case '-': this.zoom(1 / 1.5); break;
      case '0': this.reset(); break;
      case 'ArrowLeft': this.view.update(v => panBy(v, step, 0)); break;
      case 'ArrowRight': this.view.update(v => panBy(v, -step, 0)); break;
      case 'ArrowUp': this.view.update(v => panBy(v, 0, step)); break;
      case 'ArrowDown': this.view.update(v => panBy(v, 0, -step)); break;
      default: return;
    }
    event.preventDefault();
  }

  private locate(event: MouseEvent): { x: number; y: number } {
    const rect = this.host.nativeElement.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  }
}
