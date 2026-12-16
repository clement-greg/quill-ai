export interface MapPoint {
  x: number;
  y: number;
}

/** Fewest points a path (open) or region (closed) can keep and still be drawable. */
export function minPoints(closed: boolean): number {
  return closed ? 3 : 2;
}

/**
 * Midpoints of each segment, tagged with the index the new point would take
 * if inserted. Closed shapes also get the segment joining last to first.
 */
export function segmentMidpoints(points: MapPoint[], closed: boolean): { index: number; point: MapPoint }[] {
  const count = closed ? points.length : points.length - 1;
  const mids: { index: number; point: MapPoint }[] = [];
  for (let i = 0; i < count; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    mids.push({ index: i + 1, point: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } });
  }
  return mids;
}

/** Returns a copy of `points` with `point` inserted at `index`. */
export function insertPoint(points: MapPoint[], index: number, point: MapPoint): MapPoint[] {
  const next = points.slice();
  next.splice(index, 0, point);
  return next;
}

/** Returns a copy without the point at `index`, or the original if that would leave too few. */
export function removePoint(points: MapPoint[], index: number, closed: boolean): MapPoint[] {
  if (points.length <= minPoints(closed) || index < 0 || index >= points.length) return points;
  return points.filter((_, i) => i !== index);
}
