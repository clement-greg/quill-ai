/**
 * Pure geometry for the photo cropper. Every rect is in the image's natural
 * pixel space, so the crop survives the view resizing (rotating a phone, etc.)
 * and can be drawn straight onto a canvas when saving.
 */

export interface Rect { x: number; y: number; w: number; h: number; }
export interface Size { w: number; h: number; }
export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** Moves a rect by (dx, dy), keeping it inside the image. */
export function moveRect(start: Rect, dx: number, dy: number, bounds: Size): Rect {
  return {
    ...start,
    x: clamp(start.x + dx, 0, bounds.w - start.w),
    y: clamp(start.y + dy, 0, bounds.h - start.h),
  };
}

/**
 * Drags one handle of `start` by (dx, dy). The opposite edge or corner stays
 * put; an edge handle under a locked `ratio` grows the other side evenly about
 * the centre. The result never leaves the image and is never smaller than
 * `min` on either side (unless the image itself is).
 */
export function resizeRect(
  start: Rect, handle: Handle, dx: number, dy: number, bounds: Size, ratio: number | null, min: number,
): Rect {
  const hx = handle.includes('e') ? 1 : handle.includes('w') ? -1 : 0;
  const hy = handle.includes('s') ? 1 : handle.includes('n') ? -1 : 0;

  if (!ratio) {
    let x1 = start.x, y1 = start.y, x2 = start.x + start.w, y2 = start.y + start.h;
    const minW = Math.min(min, bounds.w), minH = Math.min(min, bounds.h);
    if (hx === 1) x2 = clamp(x2 + dx, x1 + minW, bounds.w);
    if (hx === -1) x1 = clamp(x1 + dx, 0, x2 - minW);
    if (hy === 1) y2 = clamp(y2 + dy, y1 + minH, bounds.h);
    if (hy === -1) y1 = clamp(y1 + dy, 0, y2 - minH);
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }

  // The fixed point: the opposite edge, or the centre on an axis not dragged.
  const ax = hx === 1 ? start.x : hx === -1 ? start.x + start.w : start.x + start.w / 2;
  const ay = hy === 1 ? start.y : hy === -1 ? start.y + start.h : start.y + start.h / 2;

  const wantW = start.w + hx * dx;
  const wantH = start.h + hy * dy;
  let w = hx && hy ? Math.max(wantW, wantH * ratio) : hx ? wantW : wantH * ratio;

  const roomX = hx === 1 ? bounds.w - ax : hx === -1 ? ax : 2 * Math.min(ax, bounds.w - ax);
  const roomY = hy === 1 ? bounds.h - ay : hy === -1 ? ay : 2 * Math.min(ay, bounds.h - ay);
  const maxW = Math.min(roomX, roomY * ratio);
  const minW = Math.min(Math.max(min, min * ratio), maxW);
  w = clamp(w, minW, maxW);
  const h = w / ratio;

  return {
    x: hx === 1 ? ax : hx === -1 ? ax - w : ax - w / 2,
    y: hy === 1 ? ay : hy === -1 ? ay - h : ay - h / 2,
    w, h,
  };
}

/** A rect drawn by dragging from `anchor` by (dx, dy), as if pulling a corner out of a point. */
export function drawRect(
  anchor: { x: number; y: number }, dx: number, dy: number, bounds: Size, ratio: number | null, min: number,
): Rect {
  const handle = `${dy < 0 ? 'n' : 's'}${dx < 0 ? 'w' : 'e'}` as Handle;
  const seed: Rect = { x: anchor.x, y: anchor.y, w: 0, h: 0 };
  return resizeRect(seed, handle, dx, dy, bounds, ratio, min);
}

/**
 * Reshapes `current` to `ratio`, keeping roughly its area and its centre, then
 * shrinks and shifts it to fit the image. A null ratio leaves it alone.
 */
export function fitRatio(current: Rect, ratio: number | null, bounds: Size): Rect {
  if (!ratio) return current;
  const area = Math.max(current.w * current.h, 1);
  let w = Math.sqrt(area * ratio);
  let h = w / ratio;
  const shrink = Math.min(1, bounds.w / w, bounds.h / h);
  w *= shrink;
  h *= shrink;
  const cx = current.x + current.w / 2;
  const cy = current.y + current.h / 2;
  return {
    x: clamp(cx - w / 2, 0, bounds.w - w),
    y: clamp(cy - h / 2, 0, bounds.h - h),
    w, h,
  };
}

/** The starting crop: 80% of the image, centred, in `ratio` if one is set. */
export function initialRect(bounds: Size, ratio: number | null): Rect {
  const full = { x: 0, y: 0, w: bounds.w, h: bounds.h };
  const fitted = ratio ? fitRatio(full, ratio, bounds) : full;
  const w = fitted.w * 0.8, h = fitted.h * 0.8;
  return { x: (bounds.w - w) / 2, y: (bounds.h - h) / 2, w, h };
}

/** Whole-pixel crop for the canvas, kept inside the image and at least 1×1. */
export function toPixelRect(r: Rect, bounds: Size): Rect {
  const x = clamp(Math.round(r.x), 0, bounds.w - 1);
  const y = clamp(Math.round(r.y), 0, bounds.h - 1);
  return {
    x, y,
    w: clamp(Math.round(r.w), 1, bounds.w - x),
    h: clamp(Math.round(r.h), 1, bounds.h - y),
  };
}
