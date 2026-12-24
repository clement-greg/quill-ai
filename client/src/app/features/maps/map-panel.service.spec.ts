import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { SeriesMap } from '@shared/models/map.model';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { MapPanelService } from './map-panel.service';
import { MapService } from './map.service';

const map = (id: string, title: string, seriesId = 's1') => ({ id, title, seriesId }) as SeriesMap;

describe('MapPanelService', () => {
  const currentSeriesId = signal<string | null>('s1');
  let saved: Subject<SeriesMap>;
  let getBySeries: ReturnType<typeof vi.fn>;
  let service: MapPanelService;

  beforeEach(() => {
    localStorage.clear();
    currentSeriesId.set('s1');
    saved = new Subject();
    getBySeries = vi.fn((id: string) =>
      of(id === 's1' ? [map('b', 'Beta'), map('a', 'Alpha')] : [map('z', 'Zeta', 's2'), map('y', 'Yon', 's2')]));
    TestBed.configureTestingModule({
      providers: [
        { provide: MapService, useValue: { getBySeries, saved } },
        { provide: SeriesContextService, useValue: { currentSeriesId } },
      ],
    });
    service = TestBed.inject(MapPanelService);
    TestBed.tick();
  });

  it('loads nothing until it is opened', () => {
    expect(getBySeries).not.toHaveBeenCalled();
  });

  it('opens on the first map, then on the last one viewed', () => {
    service.toggle();
    expect(service.selected()?.id).toBe('a');
    service.select('b');
    service.toggle();
    expect(service.isOpen()).toBe(false);
    service.toggle();
    expect(service.selected()?.id).toBe('b');
  });

  it('shows a particular map, even from another series', () => {
    service.show({ id: 'z', seriesId: 's2' });
    TestBed.tick();
    expect(service.isOpen()).toBe(true);
    expect(service.selected()?.id).toBe('z');
  });

  it('follows the series in view while on screen', () => {
    service.open();
    service.follow('s2');
    expect(service.maps().map(m => m.id)).toEqual(['y', 'z']);
  });

  it('stays on a map shown from another series until the series in view changes', () => {
    service.show({ id: 'z', seriesId: 's2' });
    service.follow('s1');
    expect(service.selected()?.id).toBe('z');
  });

  it('comes back the way it was left', () => {
    service.open();
    service.select('b');
    service.setView({ scale: 2, x: -0.5, y: -0.25 });
    service.setWidth(900);
    service.setHeight(300);
    TestBed.tick();

    const next = TestBed.runInInjectionContext(() => new MapPanelService());
    next.follow('s1');
    expect(next.isOpen()).toBe(true);
    expect([next.width(), next.height()]).toEqual([900, 300]);
    expect(next.selected()?.id).toBe('b');
    expect(next.view()).toEqual({ scale: 2, x: -0.5, y: -0.25 });
  });

  it('keeps a separate zoom for each map', () => {
    service.open();
    service.setView({ scale: 3, x: -1, y: -1 });
    service.select('b');
    expect(service.view().scale).toBe(1);
    service.select('a');
    expect(service.view().scale).toBe(3);
  });

  it('picks up a map saved elsewhere', () => {
    service.open();
    saved.next(map('a', 'Alpha, redrawn'));
    expect(service.selected()?.title).toBe('Alpha, redrawn');
  });

  it('reports a failed load and recovers on retry', () => {
    getBySeries.mockReturnValueOnce(throwError(() => new Error('offline')));
    service.open();
    expect(service.failed()).toBe(true);
    service.reload();
    expect(service.failed()).toBe(false);
    expect(service.selected()?.id).toBe('a');
  });
});
