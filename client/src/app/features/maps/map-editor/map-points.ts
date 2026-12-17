import { MapPathPoint } from '@shared/models/map.model';

export type MapPoint = MapPathPoint;
export interface Vec {
  x: number;
  y: number;
}
export type HandleKey = 'hIn' | 'hOut';

/** Fewest points a path (open) or region (closed) can keep and still be drawable. */
export function minPoints(closed: boolean): number {
  return closed ? 3 : 2;
}

/** True when any anchor carries a bezier handle, i.e. the outline is drawn as cubic curves. */
export function hasHandles(points: MapPoint[]): boolean {
  return points.some(p => p.hIn || p.hOut);
}

const mid = (a: Vec, b: Vec): Vec => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const len = (v: Vec): number => Math.hypot(v.x, v.y);

/** The four cubic control points of the segment from `a` to `b`. */
function segmentControls(a: MapPoint, b: MapPoint): [Vec, Vec, Vec, Vec] {
  return [
    { x: a.x, y: a.y },
    { x: a.x + (a.hOut?.x ?? 0), y: a.y + (a.hOut?.y ?? 0) },
    { x: b.x + (b.hIn?.x ?? 0), y: b.y + (b.hIn?.y ?? 0) },
    { x: b.x, y: b.y },
  ];
}

/** Point on the segment `a`→`b` at parameter `t` (a straight line when neither has a handle). */
export function bezierAt(a: MapPoint, b: MapPoint, t: number): Vec {
  const [p0, p1, p2, p3] = segmentControls(a, b);
  const u = 1 - t;
  const w0 = u * u * u;
  const w1 = 3 * u * u * t;
  const w2 = 3 * u * t * t;
  const w3 = t * t * t;
  return {
    x: w0 * p0.x + w1 * p1.x + w2 * p2.x + w3 * p3.x,
    y: w0 * p0.y + w1 * p1.y + w2 * p2.y + w3 * p3.y,
  };
}

/**
 * Midpoints of each segment (on the curve when handles are present), tagged
 * with the index the new point would take if inserted. Closed shapes also get
 * the segment joining last to first.
 */
export function segmentMidpoints(points: MapPoint[], closed: boolean): { index: number; point: Vec }[] {
  const count = closed ? points.length : points.length - 1;
  const mids: { index: number; point: Vec }[] = [];
  for (let i = 0; i < count; i++) {
    mids.push({ index: i + 1, point: bezierAt(points[i], points[(i + 1) % points.length], 0.5) });
  }
  return mids;
}

/** Returns a copy of `points` with `point` inserted at `index`. */
export function insertPoint(points: MapPoint[], index: number, point: MapPoint): MapPoint[] {
  const next = points.slice();
  next.splice(index, 0, point);
  return next;
}

/**
 * Adds an anchor in the middle of segment `seg` (the one starting at
 * `points[seg]`). With handles present the segment is split so the curve's
 * shape is unchanged; otherwise it is a plain midpoint insert.
 */
export function insertAtMidpoint(points: MapPoint[], seg: number): MapPoint[] {
  const a = points[seg];
  const b = points[(seg + 1) % points.length];
  if (!hasHandles(points)) return insertPoint(points, seg + 1, mid(a, b));
  const [p0, p1, p2, p3] = segmentControls(a, b);
  const q0 = mid(p0, p1);
  const q1 = mid(p1, p2);
  const q2 = mid(p2, p3);
  const r0 = mid(q0, q1);
  const r1 = mid(q1, q2);
  const s = mid(r0, r1);
  const next = points.map(p => ({ ...p }));
  next[seg].hOut = { x: q0.x - a.x, y: q0.y - a.y };
  const bIndex = (seg + 1) % points.length;
  next[bIndex].hIn = { x: q2.x - b.x, y: q2.y - b.y };
  next.splice(seg + 1, 0, {
    x: s.x,
    y: s.y,
    hIn: { x: r0.x - s.x, y: r0.y - s.y },
    hOut: { x: r1.x - s.x, y: r1.y - s.y },
  });
  return next;
}

/** Returns a copy without the point at `index`, or the original if that would leave too few. */
export function removePoint(points: MapPoint[], index: number, closed: boolean): MapPoint[] {
  if (points.length <= minPoints(closed) || index < 0 || index >= points.length) return points;
  return points.filter((_, i) => i !== index);
}

/** Moves every anchor by (dx, dy); handles are relative so they travel with their anchor. */
export function translatePoints(points: MapPoint[], dx: number, dy: number): MapPoint[] {
  return points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy }));
}

/** Drops trailing points that sit on top of the one before (a double-click adds two). */
export function dedupeTrailing(points: MapPoint[], minDistance: number): MapPoint[] {
  const out = points.slice();
  while (out.length > 1 && len({ x: out[out.length - 1].x - out[out.length - 2].x, y: out[out.length - 1].y - out[out.length - 2].y }) < minDistance) {
    out.pop();
  }
  return out;
}

/** An anchor is smooth when its two handles point in opposite directions. */
export function isSmooth(p: MapPoint): boolean {
  if (!p.hIn || !p.hOut) return false;
  const a = len(p.hIn);
  const b = len(p.hOut);
  if (!a || !b) return false;
  const cross = p.hIn.x * p.hOut.y - p.hIn.y * p.hOut.x;
  const dot = p.hIn.x * p.hOut.x + p.hIn.y * p.hOut.y;
  return Math.abs(cross) < 1e-3 * a * b && dot < 0;
}

/** Removes both handles from the anchor at `index`, making it a sharp corner. */
export function setCorner(points: MapPoint[], index: number): MapPoint[] {
  return points.map((p, i) => {
    if (i !== index) return p;
    const { hIn: _in, hOut: _out, ...rest } = p;
    return rest;
  });
}

/**
 * Gives the anchor at `index` smooth handles aimed along its neighbours (a
 * Catmull-Rom tangent). End anchors of an open path get a single handle.
 */
export function setSmooth(points: MapPoint[], index: number, closed: boolean): MapPoint[] {
  const n = points.length;
  const p = points[index];
  const prev = index > 0 ? points[index - 1] : closed ? points[n - 1] : undefined;
  const next = index < n - 1 ? points[index + 1] : closed ? points[0] : undefined;
  let hIn: Vec | undefined;
  let hOut: Vec | undefined;
  if (prev && next) {
    const t = { x: (next.x - prev.x) / 6, y: (next.y - prev.y) / 6 };
    hOut = t;
    hIn = { x: -t.x, y: -t.y };
  } else if (next) {
    hOut = { x: (next.x - p.x) / 3, y: (next.y - p.y) / 3 };
  } else if (prev) {
    hIn = { x: (prev.x - p.x) / 3, y: (prev.y - p.y) / 3 };
  }
  return points.map((q, i) => {
    if (i !== index) return q;
    const { hIn: _in, hOut: _out, ...rest } = q;
    return { ...rest, ...(hIn ? { hIn } : {}), ...(hOut ? { hOut } : {}) };
  });
}

/**
 * Moves one handle of an anchor. A smooth anchor keeps its handles collinear
 * (the other handle turns to match but keeps its length) unless `independent`
 * is set, which is how a smooth point is broken into a corner with handles.
 */
export function dragHandle(p: MapPoint, key: HandleKey, v: Vec, independent: boolean, wasSmooth: boolean): MapPoint {
  const otherKey: HandleKey = key === 'hIn' ? 'hOut' : 'hIn';
  const next: MapPoint = { ...p, [key]: v };
  const other = p[otherKey];
  const vl = len(v);
  if (!independent && wasSmooth && other && vl) {
    const ol = len(other);
    next[otherKey] = { x: (-v.x / vl) * ol, y: (-v.y / vl) * ol };
  }
  return next;
}

/**
 * Turns a tension-smoothed outline into explicit handles that trace the same
 * curve (Konva's spline), so editing it with the pen keeps its shape. Shapes
 * that already have handles, or that have no tension, are returned as is.
 */
export function toBezierPoints(points: MapPoint[], closed: boolean, tension: number): MapPoint[] {
  const n = points.length;
  if (hasHandles(points) || tension <= 0 || n < 3) return points;
  const out: MapPoint[] = points.map(p => ({ x: p.x, y: p.y }));
  const interior = closed ? points.map((_, i) => i) : points.map((_, i) => i).slice(1, n - 1);
  for (const i of interior) {
    const p0 = points[(i - 1 + n) % n];
    const p1 = points[i];
    const p2 = points[(i + 1) % n];
    const d01 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const d12 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const total = d01 + d12 || 1;
    const fa = (tension * d01) / total;
    const fb = (tension * d12) / total;
    out[i].hIn = { x: -fa * (p2.x - p0.x), y: -fa * (p2.y - p0.y) };
    out[i].hOut = { x: fb * (p2.x - p0.x), y: fb * (p2.y - p0.y) };
  }
  if (!closed) {
    // Konva draws the first and last open segments as quadratics; as cubics
    // their handles are two thirds of the way to the quadratic control point.
    const first = out[1];
    const last = out[n - 2];
    const k = 2 / 3;
    out[0].hOut = { x: k * (first.x + first.hIn!.x - points[0].x), y: k * (first.y + first.hIn!.y - points[0].y) };
    out[n - 1].hIn = { x: k * (last.x + last.hOut!.x - points[n - 1].x), y: k * (last.y + last.hOut!.y - points[n - 1].y) };
    first.hIn = { x: first.hIn!.x * k, y: first.hIn!.y * k };
    last.hOut = { x: last.hOut!.x * k, y: last.hOut!.y * k };
  }
  return out;
}

/** A sampled point on a curve; `u` is the segment index plus the position along it (0–1). */
export interface CurveSample extends Vec {
  u: number;
}

/**
 * Samples the outline as a polyline. Open shapes end on the last anchor;
 * closed shapes stop short of the first (the closing edge is drawn by the
 * caller's `closed` flag).
 */
export function sampleCurve(points: MapPoint[], closed: boolean, steps = 16): CurveSample[] {
  const n = points.length;
  const segments = closed ? n : n - 1;
  const samples: CurveSample[] = [];
  for (let i = 0; i < segments; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      samples.push({ ...bezierAt(a, b, t), u: i + t });
    }
  }
  if (!closed && n) samples.push({ x: points[n - 1].x, y: points[n - 1].y, u: n - 1 });
  return samples;
}

/** `sampleCurve` flattened to Konva's `[x0, y0, x1, y1, …]`. */
export function flattenCurve(points: MapPoint[], closed: boolean, steps = 16): number[] {
  return sampleCurve(points, closed, steps).flatMap(s => [s.x, s.y]);
}

/** The point halfway along a polyline by arc length (the lone point, or the origin, when it has no length). */
export function pointAtHalfLength(pts: Vec[]): Vec {
  if (pts.length === 0) return { x: 0, y: 0 };
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += len({ x: pts[i].x - pts[i - 1].x, y: pts[i].y - pts[i - 1].y });
  let remaining = total / 2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const seg = len({ x: b.x - a.x, y: b.y - a.y });
    if (seg > 0 && remaining <= seg) {
      const t = remaining / seg;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    remaining -= seg;
  }
  return { x: pts[0].x, y: pts[0].y };
}
