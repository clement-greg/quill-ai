import { ChangeDetectionStrategy, Component, booleanAttribute, input, output, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';

/** Narrower windows show floating panels along the bottom (breakpoint in floating-panel.scss). */
export const SIDE_PANEL_MIN_WIDTH = 1100;

/**
 * The shell of a panel that floats over the current page: at the right on wide
 * windows, along the bottom on narrow ones. There is no backdrop, so the rest
 * of the page stays usable. The host keeps the size it reports.
 */
@Component({
  selector: 'app-floating-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButtonModule, MatIconModule, MatTooltipModule],
  template: `
    <aside class="floating-panel" [attr.aria-label]="label()" [class.resizing]="resizing()"
           [style.--panel-width.px]="width()" [style.--panel-height.px]="height()" [style.--panel-offset.px]="offset()"
           (mousedown)="onMouseDown($event)">
      <div class="resize-handle" (pointerdown)="startResize($event)" aria-hidden="true"></div>
      <header>
        <div class="header-content"><ng-content select="[panel-header]" /></div>
        <button mat-icon-button type="button" (click)="closed.emit()"
                [attr.aria-label]="'Close ' + label().toLowerCase()" matTooltip="Close">
          <mat-icon>close</mat-icon>
        </button>
      </header>
      <div class="body"><ng-content /></div>
    </aside>
  `,
  styleUrl: './floating-panel.scss',
})
export class FloatingPanelComponent {
  readonly label = input.required<string>();
  /** Width when shown at the side, and height when shown along the bottom. */
  readonly width = input.required<number>();
  readonly height = input.required<number>();
  /** Distance from the right edge, for sitting beside another panel. */
  readonly offset = input(0);
  /** Keeps the text cursor in the editor while the panel is clicked. */
  readonly keepEditorFocus = input(false, { transform: booleanAttribute });

  readonly widthChange = output<number>();
  readonly heightChange = output<number>();
  readonly closed = output<void>();

  readonly resizing = signal(false);

  onMouseDown(event: MouseEvent): void {
    if (this.keepEditorFocus()) event.preventDefault();
  }

  /** Drags the panel's inner edge. */
  startResize(event: PointerEvent): void {
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    const { offsetWidth, offsetHeight } = handle.parentElement!;
    const atSide = window.innerWidth >= SIDE_PANEL_MIN_WIDTH;
    handle.setPointerCapture(event.pointerId);
    this.resizing.set(true);
    const move = (e: PointerEvent) => {
      if (atSide) this.widthChange.emit(offsetWidth + event.clientX - e.clientX);
      else this.heightChange.emit(offsetHeight + event.clientY - e.clientY);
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
