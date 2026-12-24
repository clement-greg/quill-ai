import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Entity } from '@shared/models/entity.model';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { EntityService } from '../entity.service';
import { EntityQuickEditService } from './entity-quick-edit.service';

const make = (id: string, seriesId = 's1') => ({ id, seriesId, name: id.toUpperCase(), type: 'PERSON' }) as Entity;

describe('EntityQuickEditService', () => {
  const seriesId = signal<string | null>('s1');
  let discard: boolean;
  let updated: Subject<Entity>;
  let api: Record<string, ReturnType<typeof vi.fn>>;
  let dialog: { open: ReturnType<typeof vi.fn> };
  let router: { url: string; navigate: ReturnType<typeof vi.fn> };

  const create = () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: EntityService, useValue: { ...api, updated$: updated } },
        { provide: SeriesContextService, useValue: { currentSeriesId: seriesId } },
        { provide: MatDialog, useValue: dialog },
        { provide: MatSnackBar, useValue: { open: vi.fn() } },
        { provide: Router, useValue: router },
      ],
    });
    return TestBed.inject(EntityQuickEditService);
  };

  beforeEach(() => {
    localStorage.clear();
    seriesId.set('s1');
    discard = false;
    updated = new Subject();
    api = {
      getById: vi.fn((id: string) => of(make(id, id.startsWith('z') ? 's2' : 's1'))),
      update: vi.fn((e: Entity) => of(e)),
      archive: vi.fn((id: string) => of(make(id))),
      unarchive: vi.fn((id: string) => of(make(id))),
    };
    dialog = { open: vi.fn(() => ({ afterClosed: () => of(discard) })) };
    router = { url: '/chapters/c1/edit', navigate: vi.fn() };
  });

  it('comes back the way it was left', () => {
    const first = create();
    first.edit('a');
    first.setWidth(600);
    TestBed.tick();

    const second = create();
    expect(second.isOpen()).toBe(true);
    expect(second.width()).toBe(600);
    second.follow('s1');
    expect(second.entity()?.id).toBe('a');
  });

  it('asks before another entity replaces unsaved edits', () => {
    const service = create();
    service.edit('a');
    service.dirty.set(true);
    service.edit('b');
    expect(service.entity()?.id).toBe('a');
    discard = true;
    service.edit('b');
    expect(service.entity()?.id).toBe('b');
    expect(service.dirty()).toBe(false);
  });

  it('keeps the edits when the entity already open is asked for again', () => {
    const service = create();
    service.edit('a');
    service.dirty.set(true);
    service.edit('a');
    expect(dialog.open).not.toHaveBeenCalled();
    expect(api['getById']).toHaveBeenCalledTimes(1);
  });

  it('stays open when closing is declined', () => {
    const service = create();
    service.edit('a');
    service.dirty.set(true);
    service.requestClose();
    expect(service.isOpen()).toBe(true);
  });

  it('follows the series in view, unless there are unsaved edits', () => {
    const service = create();
    service.edit('z');
    service.edit('a');
    service.follow('s2');
    expect(service.entity()?.id).toBe('z');
    service.dirty.set(true);
    service.follow('s1');
    expect(service.entity()?.id).toBe('z');
  });

  it('stays open on the saved entity, and keeps the edits when a save fails', () => {
    const service = create();
    service.edit('a');
    service.save({ ...make('a'), name: 'New' });
    expect(service.isOpen()).toBe(true);
    expect(service.entity()?.name).toBe('New');

    api['update'].mockReturnValue(throwError(() => new Error('offline')));
    service.dirty.set(true);
    service.save({ ...make('a'), name: 'Newer' });
    expect(service.dirty()).toBe(true);
    expect(service.saving()).toBe(false);
  });

  it('takes in a save from another screen only when nothing is unsaved', () => {
    const service = create();
    service.edit('a');
    updated.next({ ...make('a'), name: 'Elsewhere' });
    expect(service.entity()?.name).toBe('Elsewhere');
    service.dirty.set(true);
    updated.next({ ...make('a'), name: 'Again' });
    expect(service.entity()?.name).toBe('Elsewhere');
  });

  it('goes to the entity itself on the entities page', () => {
    router.url = '/entities/a';
    const service = create();
    service.edit('b');
    expect(router.navigate).toHaveBeenCalledWith(['/entities', 'b']);
    expect(service.isOpen()).toBe(false);
  });

  it('offers the list when the last entity is gone', () => {
    const service = create();
    api['getById'].mockReturnValue(throwError(() => new Error('404')));
    service.edit('a');
    expect(service.loading()).toBe(false);
    expect(service.entity()).toBeNull();
  });
});
