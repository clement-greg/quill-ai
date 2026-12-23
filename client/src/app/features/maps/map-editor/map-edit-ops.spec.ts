import { describe, expect, it } from 'vitest';
import { ImageElement, MapElement, PathElement, RegionElement } from '@shared/models/map.model';
import {
  clampZoom,
  duplicateElement,
  elementCenter,
  fitSize,
  freeSpot,
  insertElement,
  MAX_ZOOM,
  MIN_ZOOM,
  moveElement,
  normalizeGridSize,
  stampNameFromPrompt,
  wheelZoomFactor,
  zoomAround,
} from './map-edit-ops';

const image = (id: string, z: number, x = 0, y = 0): ImageElement => ({
  id, z, x, y, kind: 'image', typeId: 't', width: 96, height: 96, rotation: 0, imageUrl: 'u',
});
const path = (id: string, z: number): PathElement => ({
  id, z, kind: 'path', typeId: 'road', stroke: '#000000', strokeWidth: 5,
  points: [{ x: 0, y: 0, hOut: { x: 3, y: 3 } }, { x: 20, y: 40 }],
});
const region = (id: string, z: number): RegionElement => ({
  id, z, kind: 'region', typeId: 'region', fill: '#fff', fillOpacity: 0.2, stroke: '#fff', strokeOpacity: 1, strokeWidth: 3,
  points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }],
});
const ids = (els: MapElement[]) => els.map(e => e.id);

describe('map-edit-ops', () => {
  it('clamps zoom to the supported range', () => {
    expect(clampZoom(0.001)).toBe(MIN_ZOOM);
    expect(clampZoom(99)).toBe(MAX_ZOOM);
    expect(clampZoom(1.5)).toBe(1.5);
  });

  it('zooms in on scroll up, out on scroll down, and caps big jumps', () => {
    const wheel = (deltaY: number, ctrlKey = false, deltaMode = 0) => wheelZoomFactor({ deltaY, ctrlKey, deltaMode });
    expect(wheel(-10)).toBeGreaterThan(1);
    expect(wheel(10)).toBeLessThan(1);
    expect(wheel(0)).toBe(1);
    expect(wheel(5000)).toBe(wheel(50));
    expect(wheel(-4, true)).toBeGreaterThan(wheel(-4));
    expect(wheel(2, false, 1)).toBe(wheel(32));
  });

  it('keeps the point under the anchor still while zooming', () => {
    const anchor = { x: 300, y: 200 };
    const before = { x: 40, y: -10 };
    const after = zoomAround(anchor, before, 0.5, 2);
    expect((anchor.x - after.x) / 2).toBeCloseTo((anchor.x - before.x) / 0.5);
    expect((anchor.y - after.y) / 2).toBeCloseTo((anchor.y - before.y) / 0.5);
  });

  it('fits images without distorting them', () => {
    expect(fitSize(400, 200, 96)).toEqual({ width: 96, height: 48 });
    expect(fitSize(100, 400, 96)).toEqual({ width: 24, height: 96 });
    expect(fitSize(0, 0, 96)).toEqual({ width: 96, height: 96 });
  });

  it('finds the centre of images and shapes', () => {
    expect(elementCenter(image('a', 0, 5, 6))).toEqual({ x: 5, y: 6 });
    expect(elementCenter(path('p', 0))).toEqual({ x: 10, y: 20 });
    expect(elementCenter({ ...path('p', 0), points: [] })).toEqual({ x: 0, y: 0 });
  });

  it('moves images and shapes', () => {
    expect(moveElement(image('a', 0, 1, 2), 3, 4)).toMatchObject({ x: 4, y: 6 });
    expect((moveElement(path('p', 0), 1, 1) as PathElement).points[1]).toMatchObject({ x: 21, y: 41 });
  });

  it('duplicates as an independent, unlocked copy', () => {
    const original = { ...path('p', 0), locked: true };
    const copy = duplicateElement(original, 'q') as PathElement;
    expect(copy).toMatchObject({ id: 'q', locked: false });
    expect(copy.points[0]).toMatchObject({ x: 24, y: 24 });
    copy.points[0].hOut!.x = 99;
    expect(original.points[0].hOut!.x).toBe(3);
  });

  it('puts new regions under stamps and lines but over other regions', () => {
    const els = [image('i', 5), region('r1', 1), path('p', 9)];
    const out = insertElement(els, region('r2', 0));
    expect(ids(out)).toEqual(['r1', 'r2', 'i', 'p']);
    expect(out.map(e => e.z)).toEqual([0, 1, 2, 3]);
  });

  it('puts everything else on top, and handles maps with only regions', () => {
    expect(ids(insertElement([image('i', 5), region('r', 1)], path('p', 0)))).toEqual(['r', 'i', 'p']);
    expect(ids(insertElement([region('r1', 0)], region('r2', 0)))).toEqual(['r1', 'r2']);
    expect(ids(insertElement([], region('r', 0)))).toEqual(['r']);
  });

  it('cascades past occupied spots', () => {
    expect(freeSpot([], { x: 10, y: 10 })).toEqual({ x: 10, y: 10 });
    expect(freeSpot([image('a', 0, 10, 10), image('b', 1, 34, 34)], { x: 10, y: 10 })).toEqual({ x: 58, y: 58 });
  });

  it('normalises grid sizes', () => {
    expect(normalizeGridSize('0')).toBe(0);
    expect(normalizeGridSize('-5')).toBe(0);
    expect(normalizeGridSize('1')).toBe(10);
    expect(normalizeGridSize('52.4')).toBe(52);
    expect(normalizeGridSize('9999')).toBe(500);
    expect(normalizeGridSize('')).toBeNull();
  });

  it('names stamps without cutting words in half', () => {
    expect(stampNameFromPrompt('The skyline of a modern city with skyscrapers')).toBe('The skyline of a modern city with');
    expect(stampNameFromPrompt('  a   mill ')).toBe('a mill');
    expect(stampNameFromPrompt('   ')).toBe('Generated stamp');
    expect(stampNameFromPrompt('x'.repeat(60))).toHaveLength(40);
  });
});
