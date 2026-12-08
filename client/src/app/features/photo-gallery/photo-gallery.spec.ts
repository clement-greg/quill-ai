import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { EMPTY, of } from 'rxjs';
import { Entity } from '@shared/models/entity.model';
import { Series } from '@shared/models/series.model';
import { PhotoGalleryComponent } from './photo-gallery';
import { EntityService } from '@app/features/entities/entity.service';
import { SeriesService } from '@app/features/series/series.service';
import { HeaderService } from '@app/core/services/header.service';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { UserSettingsService } from '@app/core/services/user-settings.service';

function stubService<T>(overrides: Partial<Record<keyof T, unknown>> = {}): T {
  return new Proxy(overrides, {
    get: (target, prop) => (prop in target ? target[prop as keyof T] : () => EMPTY),
  }) as T;
}

const entities = [
  { id: 'e1', name: 'Ada', seriesId: 's1', photos: [{ url: 'a1', thumbnailUrl: 't1' }, { url: 'a2', thumbnailUrl: 't2' }] },
  { id: 'e2', name: 'Bo', seriesId: 's2', photos: [{ url: 'b1', thumbnailUrl: 'u1' }] },
] as Entity[];
const series = [{ id: 's1' }, { id: 's2' }] as Series[];

describe('PhotoGalleryComponent deep link', () => {
  function create(query: Record<string, string>, contextSeriesId: string | null = null) {
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: stubService<EntityService>({ getAll: () => of(entities) }) },
        { provide: SeriesService, useValue: stubService<SeriesService>({ getAll: () => of(series) }) },
        { provide: HeaderService, useValue: stubService<HeaderService>({ setPage: () => undefined }) },
        { provide: SeriesContextService, useValue: { currentSeriesId: signal(contextSeriesId) } },
        { provide: UserSettingsService, useValue: { showHiddenPhotos: signal(false) } },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap(query) } } },
      ],
    });
    const cmp = TestBed.createComponent(PhotoGalleryComponent).componentInstance;
    cmp.ngOnInit();
    return cmp;
  }

  it('filters to the entity and opens the lightbox on the linked photo', () => {
    const cmp = create({ entity: 'e2', photo: 'b1' }, 's1');
    expect(cmp.selectedSeriesId()).toBe('s2');
    expect(cmp.selectedEntityIds()).toEqual(['e2']);
    expect(cmp.lightboxOpen()).toBe(true);
    expect(cmp.currentLightboxPhoto()?.photo.url).toBe('b1');
  });

  it('opens on the right index when the photo is not the first', () => {
    const cmp = create({ entity: 'e1', photo: 'a2' });
    expect(cmp.currentLightboxPhoto()?.photo.url).toBe('a2');
  });

  it('filters without opening the lightbox when the photo is missing or unknown', () => {
    expect(create({ entity: 'e1' }).lightboxOpen()).toBe(false);
    TestBed.resetTestingModule();
    const cmp = create({ entity: 'e1', photo: 'nope' });
    expect(cmp.selectedEntityIds()).toEqual(['e1']);
    expect(cmp.lightboxOpen()).toBe(false);
  });

  it('ignores an unknown entity and keeps the series context', () => {
    const cmp = create({ entity: 'zzz', photo: 'a1' }, 's1');
    expect(cmp.selectedSeriesId()).toBe('s1');
    expect(cmp.selectedEntityIds()).toEqual([]);
    expect(cmp.lightboxOpen()).toBe(false);
  });
});
