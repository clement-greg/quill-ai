import { MapElement } from '@shared/models/map.model';
import { translatePoints, Vec } from './map-points';

/** Pure helpers behind the map editor's view and element operations. */

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;

export function clampZoom(scale: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

/**
 * Zoom multiplier for a wheel event, proportional to how far it scrolled so
 * trackpads (many tiny events) and mouse wheels (few big ones) feel alike.
 * Browsers report a trackpad pinch as a ctrl+wheel with very small deltas.
 */
export function wheelZoomFactor(e: { deltaY: number; deltaMode: number; ctrlKey: boolean }): number {
  const px = e.deltaMode === 0 ? e.deltaY : e.deltaY * 16;
  const delta = Math.max(-50, Math.min(50, px));
  return Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.002));
}

/** Stage position that keeps the content under `anchor` still while the scale changes. */
export function zoomAround(anchor: Vec, position: Vec, from: number, to: number): Vec {
  return {
    x: anchor.x - ((anchor.x - position.x) / from) * to,
    y: anchor.y - ((anchor.y - position.y) / from) * to,
  };
}

/** Scales natural image dimensions so the longer side is `size`; unknown dimensions give a square. */
export function fitSize(width: number, height: number, size: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: size, height: size };
  const scale = size / Math.max(width, height);
  return { width: width * scale, height: height * scale };
}

/** The element's centre: an image's own position, or the middle of a shape's bounding box. */
export function elementCenter(el: MapElement): Vec {
  if (el.kind === 'image') return { x: el.x, y: el.y };
  const xs = el.points.map(p => p.x);
  const ys = el.points.map(p => p.y);
  if (!xs.length) return { x: 0, y: 0 };
  return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
}

/** Moves an element by an offset. */
export function moveElement(el: MapElement, dx: number, dy: number): MapElement {
  return el.kind === 'image'
    ? { ...el, x: el.x + dx, y: el.y + dy }
    : { ...el, points: translatePoints(el.points, dx, dy) };
}

/** An unlocked copy with a new id, offset so it doesn't hide the original. */
export function duplicateElement(el: MapElement, id: string, offset = 24): MapElement {
  return { ...moveElement(structuredClone(el), offset, offset), id, locked: false };
}

/**
 * Adds an element at its natural depth and renumbers `z`. Regions go beneath
 * every stamp and line, so a new territory doesn't tint or block what is
 * already on the map; everything else goes on top.
 */
export function insertElement(elements: MapElement[], el: MapElement): MapElement[] {
  const ordered = [...elements].sort((a, b) => a.z - b.z);
  const firstOther = el.kind === 'region' ? ordered.findIndex(e => e.kind !== 'region') : -1;
  ordered.splice(firstOther < 0 ? ordered.length : firstOther, 0, el);
  return ordered.map((e, z) => ({ ...e, z }));
}

/** First spot at or diagonally below `start` that no image is centred on, so repeated adds cascade. */
export function freeSpot(elements: MapElement[], start: Vec, step = 24): Vec {
  const spot = { ...start };
  const taken = () =>
    elements.some(e => e.kind === 'image' && Math.abs(e.x - spot.x) < step / 2 && Math.abs(e.y - spot.y) < step / 2);
  while (taken()) {
    spot.x += step;
    spot.y += step;
  }
  return spot;
}

/** A grid spacing the canvas can draw: 0 hides it, otherwise 10–500. Null when the input isn't a number. */
export function normalizeGridSize(raw: string): number | null {
  const n = Math.round(parseFloat(raw));
  if (!Number.isFinite(n)) return null;
  return n <= 0 ? 0 : Math.min(500, Math.max(10, n));
}

/** Turns an AI prompt into a short stamp name, cutting between words rather than inside one. */
export function stampNameFromPrompt(prompt: string, max = 40): string {
  const text = prompt.trim().replace(/\s+/g, ' ');
  if (!text) return 'Generated stamp';
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return (space > 0 ? cut.slice(0, space) : text.slice(0, max)).replace(/[\s,.;:–-]+$/, '');
}
