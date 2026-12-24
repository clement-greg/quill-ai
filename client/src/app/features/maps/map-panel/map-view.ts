/**
 * Pan/zoom state for the map viewer. The offset is a fraction of the viewport's
 * size rather than pixels, so a view stays put when the panel is resized.
 */
export interface MapView {
  scale: number;
  x: number;
  y: number;
}

export const FIT_VIEW: MapView = { scale: 1, x: 0, y: 0 };
export const MAX_MAP_SCALE = 8;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Keeps the scaled map covering the viewport, so it can't be dragged out of sight. */
function bounded(scale: number, x: number, y: number): MapView {
  return { scale, x: clamp(x, 1 - scale, 0), y: clamp(y, 1 - scale, 0) };
}

/** Zooms by `factor`, keeping the point at (px, py) — viewport fractions — under the cursor. */
export function zoomAt(view: MapView, factor: number, px = 0.5, py = 0.5): MapView {
  const scale = clamp(view.scale * factor, 1, MAX_MAP_SCALE);
  const k = scale / view.scale;
  return bounded(scale, px - (px - view.x) * k, py - (py - view.y) * k);
}

/** Moves the map by a fraction of the viewport. */
export function panBy(view: MapView, dx: number, dy: number): MapView {
  return bounded(view.scale, view.x + dx, view.y + dy);
}
