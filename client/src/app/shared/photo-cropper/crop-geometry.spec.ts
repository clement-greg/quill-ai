import { drawRect, fitRatio, initialRect, moveRect, resizeRect, toPixelRect } from './crop-geometry';

const bounds = { w: 1000, h: 800 };

describe('crop geometry', () => {
  it('moves a rect but keeps it inside the image', () => {
    const r = { x: 100, y: 100, w: 200, h: 200 };
    expect(moveRect(r, 50, -20, bounds)).toEqual({ x: 150, y: 80, w: 200, h: 200 });
    expect(moveRect(r, 5000, 5000, bounds)).toEqual({ x: 800, y: 600, w: 200, h: 200 });
    expect(moveRect(r, -5000, -5000, bounds)).toEqual({ x: 0, y: 0, w: 200, h: 200 });
  });

  describe('free resize', () => {
    const r = { x: 100, y: 100, w: 200, h: 200 };

    it('drags a corner while the opposite corner stays put', () => {
      expect(resizeRect(r, 'se', 50, 30, bounds, null, 10)).toEqual({ x: 100, y: 100, w: 250, h: 230 });
      expect(resizeRect(r, 'nw', -50, -30, bounds, null, 10)).toEqual({ x: 50, y: 70, w: 250, h: 230 });
    });

    it('drags an edge on one axis only', () => {
      expect(resizeRect(r, 'e', 40, 999, bounds, null, 10)).toEqual({ x: 100, y: 100, w: 240, h: 200 });
      expect(resizeRect(r, 'n', 999, -40, bounds, null, 10)).toEqual({ x: 100, y: 60, w: 200, h: 240 });
    });

    it('stops at the image edge and at the minimum size', () => {
      expect(resizeRect(r, 'se', 5000, 5000, bounds, null, 10)).toEqual({ x: 100, y: 100, w: 900, h: 700 });
      expect(resizeRect(r, 'se', -5000, -5000, bounds, null, 10)).toEqual({ x: 100, y: 100, w: 10, h: 10 });
      expect(resizeRect(r, 'nw', 5000, 5000, bounds, null, 10)).toEqual({ x: 290, y: 290, w: 10, h: 10 });
    });
  });

  describe('locked-ratio resize', () => {
    const r = { x: 100, y: 100, w: 200, h: 100 }; // 2:1

    it('keeps the ratio when dragging a corner', () => {
      const out = resizeRect(r, 'se', 100, 0, bounds, 2, 10);
      expect(out).toEqual({ x: 100, y: 100, w: 300, h: 150 });
    });

    it('grows the other side evenly about the centre for an edge handle', () => {
      const out = resizeRect(r, 'e', 100, 0, bounds, 2, 10);
      expect(out).toEqual({ x: 100, y: 75, w: 300, h: 150 });
    });

    it('is limited by whichever side runs out of room first', () => {
      const out = resizeRect(r, 'se', 5000, 0, bounds, 2, 10);
      expect(out.w / out.h).toBeCloseTo(2);
      expect(out.x + out.w).toBeLessThanOrEqual(bounds.w);
      expect(out.y + out.h).toBeLessThanOrEqual(bounds.h);
      expect(out.w).toBe(900);
    });

    it('never goes below the minimum on either side', () => {
      const out = resizeRect(r, 'nw', 5000, 5000, bounds, 2, 20);
      expect(out.h).toBeCloseTo(20);
      expect(out.w).toBeCloseTo(40);
    });
  });

  it('draws a new rect in any direction from the anchor', () => {
    expect(drawRect({ x: 500, y: 400 }, -100, -50, bounds, null, 10)).toEqual({ x: 400, y: 350, w: 100, h: 50 });
    expect(drawRect({ x: 500, y: 400 }, 100, 50, bounds, 1, 10)).toEqual({ x: 500, y: 400, w: 100, h: 100 });
  });

  it('reshapes to a ratio around the same centre and fits it in the image', () => {
    const out = fitRatio({ x: 0, y: 0, w: 1000, h: 800 }, 16 / 9, bounds);
    expect(out.w / out.h).toBeCloseTo(16 / 9);
    expect(out.w).toBeLessThanOrEqual(1000);
    expect(out.h).toBeLessThanOrEqual(800);
    expect(out.x).toBeGreaterThanOrEqual(0);
    expect(out.y).toBeGreaterThanOrEqual(0);
  });

  it('starts at 80% of the image, centred', () => {
    expect(initialRect(bounds, null)).toEqual({ x: 100, y: 80, w: 800, h: 640 });
    const square = initialRect(bounds, 1);
    expect(square.w).toBeCloseTo(square.h);
  });

  it('rounds to whole pixels inside the image', () => {
    expect(toPixelRect({ x: 10.4, y: 20.6, w: 999.9, h: 100.2 }, bounds)).toEqual({ x: 10, y: 21, w: 990, h: 100 });
  });
});
