import { describe, expect, it } from 'vitest';
import {
  bezierAt,
  dedupeTrailing,
  dragHandle,
  flattenCurve,
  hasHandles,
  insertAtMidpoint,
  insertPoint,
  isSmooth,
  minPoints,
  pointAtHalfLength,
  removePoint,
  sampleCurve,
  segmentMidpoints,
  setCorner,
  setSmooth,
  toBezierPoints,
  translatePoints,
} from './map-points';

const tri = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];

describe('map-points', () => {
  it('requires 3 points for closed shapes and 2 for open ones', () => {
    expect(minPoints(true)).toBe(3);
    expect(minPoints(false)).toBe(2);
  });

  it('computes midpoints for an open path without wrapping', () => {
    const mids = segmentMidpoints(tri, false);
    expect(mids).toEqual([
      { index: 1, point: { x: 5, y: 0 } },
      { index: 2, point: { x: 10, y: 5 } },
    ]);
  });

  it('wraps the closing segment for closed shapes', () => {
    const mids = segmentMidpoints(tri, true);
    expect(mids).toHaveLength(3);
    expect(mids[2]).toEqual({ index: 3, point: { x: 5, y: 5 } });
  });

  it('returns no midpoints for a single point', () => {
    expect(segmentMidpoints([{ x: 1, y: 1 }], false)).toEqual([]);
  });

  it('inserts without mutating the input', () => {
    const next = insertPoint(tri, 1, { x: 5, y: 0 });
    expect(next).toHaveLength(4);
    expect(next[1]).toEqual({ x: 5, y: 0 });
    expect(tri).toHaveLength(3);
  });

  it('removes a point from a shape with spare points', () => {
    const quad = insertPoint(tri, 3, { x: 0, y: 10 });
    expect(removePoint(quad, 1, true)).toHaveLength(3);
  });

  it('refuses to drop below the minimum', () => {
    expect(removePoint(tri, 0, true)).toBe(tri);
    expect(removePoint(tri.slice(0, 2), 0, false)).toHaveLength(2);
  });

  it('ignores out-of-range indices', () => {
    const quad = insertPoint(tri, 3, { x: 0, y: 10 });
    expect(removePoint(quad, 9, true)).toBe(quad);
  });

  describe('bezier handles', () => {
    const curve = [
      { x: 0, y: 0, hOut: { x: 0, y: 10 } },
      { x: 10, y: 0, hIn: { x: 0, y: 10 } },
    ];

    it('detects handles', () => {
      expect(hasHandles(tri)).toBe(false);
      expect(hasHandles(curve)).toBe(true);
    });

    it('evaluates a straight segment linearly and a curved one off the chord', () => {
      expect(bezierAt(tri[0], tri[1], 0.5)).toEqual({ x: 5, y: 0 });
      const m = bezierAt(curve[0], curve[1], 0.5);
      expect(m.x).toBeCloseTo(5);
      expect(m.y).toBeCloseTo(7.5);
    });

    it('puts the add-point dot on the curve', () => {
      expect(segmentMidpoints(curve, false)[0].point.y).toBeCloseTo(7.5);
    });

    it('splits a curve without changing its shape', () => {
      const next = insertAtMidpoint(curve, 0);
      expect(next).toHaveLength(3);
      expect(next[1].x).toBeCloseTo(5);
      expect(next[1].y).toBeCloseTo(7.5);
      expect(isSmooth(next[1])).toBe(true);
      for (const t of [0.25, 0.75]) {
        const before = bezierAt(curve[0], curve[1], t / 2);
        const after = bezierAt(next[0], next[1], t);
        expect(after.x).toBeCloseTo(before.x);
        expect(after.y).toBeCloseTo(before.y);
      }
      expect(curve).toHaveLength(2);
      expect(curve[0].hOut).toEqual({ x: 0, y: 10 });
    });

    it('splits the closing segment of a closed shape by appending', () => {
      const closed = [
        { x: 0, y: 0, hOut: { x: 1, y: 0 } },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
      ];
      const next = insertAtMidpoint(closed, 2);
      expect(next).toHaveLength(4);
      expect(next[3].hIn).toBeDefined();
      expect(next[0].hIn).toBeDefined();
    });

    it('inserts a plain midpoint when there are no handles', () => {
      expect(insertAtMidpoint(tri, 0)[1]).toEqual({ x: 5, y: 0 });
    });

    it('translates anchors but not handle offsets', () => {
      const moved = translatePoints(curve, 3, 4);
      expect(moved[0]).toEqual({ x: 3, y: 4, hOut: { x: 0, y: 10 } });
      expect(curve[0].x).toBe(0);
    });

    it('detects smooth anchors', () => {
      expect(isSmooth({ x: 0, y: 0, hIn: { x: -2, y: 0 }, hOut: { x: 5, y: 0 } })).toBe(true);
      expect(isSmooth({ x: 0, y: 0, hIn: { x: 2, y: 0 }, hOut: { x: 5, y: 0 } })).toBe(false);
      expect(isSmooth({ x: 0, y: 0, hOut: { x: 5, y: 0 } })).toBe(false);
    });

    it('makes an anchor a corner and back to smooth', () => {
      const smooth = setSmooth(tri, 1, false);
      expect(isSmooth(smooth[1])).toBe(true);
      expect(smooth[0]).toBe(tri[0]);
      const corner = setCorner(smooth, 1);
      expect(corner[1]).toEqual({ x: 10, y: 0 });
    });

    it('gives end anchors a single handle toward their neighbour', () => {
      const first = setSmooth(tri, 0, false)[0];
      expect(first.hIn).toBeUndefined();
      expect(first.hOut).toEqual({ x: 10 / 3, y: 0 });
      const last = setSmooth(tri, 2, false)[2];
      expect(last.hOut).toBeUndefined();
      expect(last.hIn).toEqual({ x: 0, y: -10 / 3 });
    });

    it('wraps neighbours when smoothing a closed shape', () => {
      expect(isSmooth(setSmooth(tri, 0, true)[0])).toBe(true);
    });

    it('mirrors the opposite handle of a smooth anchor, keeping its length', () => {
      const p = { x: 0, y: 0, hIn: { x: -2, y: 0 }, hOut: { x: 4, y: 0 } };
      const next = dragHandle(p, 'hOut', { x: 0, y: 8 }, false, true);
      expect(next.hOut).toEqual({ x: 0, y: 8 });
      expect(next.hIn!.x).toBeCloseTo(0);
      expect(next.hIn!.y).toBeCloseTo(-2);
    });

    it('moves one handle alone when independent or not smooth', () => {
      const p = { x: 0, y: 0, hIn: { x: -2, y: 0 }, hOut: { x: 4, y: 0 } };
      expect(dragHandle(p, 'hOut', { x: 0, y: 8 }, true, true).hIn).toEqual({ x: -2, y: 0 });
      expect(dragHandle(p, 'hOut', { x: 0, y: 8 }, false, false).hIn).toEqual({ x: -2, y: 0 });
    });

    it('drops trailing duplicate points', () => {
      const pts = [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10.5, y: 10 }, { x: 10, y: 10.2 }];
      expect(dedupeTrailing(pts, 2)).toEqual([{ x: 0, y: 0 }, { x: 10, y: 10 }]);
      expect(dedupeTrailing([{ x: 1, y: 1 }], 2)).toHaveLength(1);
    });

    it('samples open curves through the last anchor and closed ones short of the first', () => {
      const open = sampleCurve(curve, false, 4);
      expect(open).toHaveLength(5);
      expect(open[0]).toMatchObject({ x: 0, y: 0, u: 0 });
      expect(open[4]).toMatchObject({ x: 10, y: 0, u: 1 });
      expect(sampleCurve(tri, true, 4)).toHaveLength(12);
      expect(flattenCurve(curve, false, 4)).toHaveLength(10);
    });

    describe('toBezierPoints', () => {
      const wave = [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 0 }, { x: 30, y: 10 }];

      it('leaves untensioned, tiny or already-curved shapes alone', () => {
        expect(toBezierPoints(wave, false, 0)).toBe(wave);
        expect(toBezierPoints(wave.slice(0, 2), false, 0.5)).toHaveLength(2);
        expect(toBezierPoints(curve, false, 0.5)).toBe(curve);
      });

      it('gives every anchor of a closed shape smooth handles', () => {
        const out = toBezierPoints(tri, true, 0.5);
        expect(out.every(isSmooth)).toBe(true);
      });

      it('gives every anchor of an open shape a handle, smooth in the interior', () => {
        const out = toBezierPoints(wave, false, 0.5);
        expect(out[0].hIn).toBeUndefined();
        expect(out[0].hOut).toBeDefined();
        expect(out[3].hOut).toBeUndefined();
        expect(out[3].hIn).toBeDefined();
        expect(isSmooth(out[1])).toBe(true);
        expect(isSmooth(out[2])).toBe(true);
        expect(wave[1]).toEqual({ x: 10, y: 10 });
      });
    });
  });

  describe('pointAtHalfLength', () => {
    it('returns the origin for no points and the point itself for one', () => {
      expect(pointAtHalfLength([])).toEqual({ x: 0, y: 0 });
      expect(pointAtHalfLength([{ x: 4, y: 5 }])).toEqual({ x: 4, y: 5 });
    });

    it('finds the middle of a straight line', () => {
      expect(pointAtHalfLength([{ x: 0, y: 0 }, { x: 10, y: 0 }])).toEqual({ x: 5, y: 0 });
    });

    it('measures by arc length, not by point count', () => {
      // 0→10 then a long leg 10→40: total 40, halfway is at x = 20.
      expect(pointAtHalfLength([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 40, y: 0 }])).toEqual({ x: 20, y: 0 });
    });

    it('skips zero-length segments and falls back to the first point when all coincide', () => {
      expect(pointAtHalfLength([{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 8 }])).toEqual({ x: 0, y: 4 });
      expect(pointAtHalfLength([{ x: 3, y: 3 }, { x: 3, y: 3 }])).toEqual({ x: 3, y: 3 });
    });
  });
});
