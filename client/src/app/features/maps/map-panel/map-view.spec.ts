import { FIT_VIEW, MAX_MAP_SCALE, panBy, zoomAt } from './map-view';

describe('map view', () => {
  it('keeps the point under the cursor fixed while zooming', () => {
    const before = zoomAt(FIT_VIEW, 2, 0.5, 0.5);
    const after = zoomAt(before, 1.5, 0.6, 0.4);
    const mapPoint = (v: typeof before, p: number, o: number) => (p - o) / v.scale;
    expect(mapPoint(after, 0.6, after.x)).toBeCloseTo(mapPoint(before, 0.6, before.x));
    expect(mapPoint(after, 0.4, after.y)).toBeCloseTo(mapPoint(before, 0.4, before.y));
  });

  it('never zooms out past the whole map or in past the limit', () => {
    expect(zoomAt(FIT_VIEW, 0.2)).toEqual(FIT_VIEW);
    expect(zoomAt(FIT_VIEW, 1000).scale).toBe(MAX_MAP_SCALE);
  });

  it('stops panning at the edges of the map', () => {
    expect(panBy(FIT_VIEW, 0.5, -0.5)).toEqual(FIT_VIEW);
    const zoomed = zoomAt(FIT_VIEW, 2);
    expect(panBy(zoomed, 5, -5)).toEqual({ scale: 2, x: 0, y: -1 });
  });
});
