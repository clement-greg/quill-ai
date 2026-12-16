import { describe, expect, it } from 'vitest';
import { insertPoint, minPoints, removePoint, segmentMidpoints } from './map-points';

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
});
