import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { ActivatedRoute, convertToParamMap, Router } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { vi } from 'vitest';
import { Entity } from '@shared/models/entity.model';
import { HeaderService } from '@app/core/services/header.service';
import { SeriesContextService } from '@app/core/services/series-context.service';
import { SeriesService } from '@app/features/series/series.service';
import { EntityPanelService } from '../entity-panel.service';
import { EntityService } from '../entity.service';
import { EntityPageComponent } from './entity-page';

function makeEntity(overrides: Partial<Entity>): Entity {
  return { id: 'e-1', name: 'Arthur', type: 'PERSON', seriesId: 's-1', ...overrides };
}

describe('EntityPageComponent type-to-search', () => {
  let fixture: ComponentFixture<EntityPageComponent>;
  let el: HTMLElement;
  let dialog: { openDialogs: unknown[] };
  let router: { navigate: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    localStorage.clear();
    dialog = { openDialogs: [] };
    router = { navigate: vi.fn() };
    const paramMap = convertToParamMap({});
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: EntityService, useValue: { getMentionCounts: () => of({ counts: {} }) } },
        { provide: SeriesService, useValue: { getAll: () => of([]) } },
        { provide: SeriesContextService, useValue: { currentSeriesId: signal('s-1'), set: vi.fn() } },
        { provide: HeaderService, useValue: { setPage: vi.fn(), clear: vi.fn() } },
        { provide: MatDialog, useValue: dialog },
        { provide: Router, useValue: router },
        { provide: ActivatedRoute, useValue: { paramMap: new BehaviorSubject(paramMap), snapshot: { paramMap } } },
      ],
    });
    const panel = TestBed.inject(EntityPanelService);
    panel.allSeries.set([{ id: 's-1', title: 'One' } as never]);
    panel.seriesId.set('s-1');
    panel.narrator.set(makeEntity({ id: 'n', name: '', isNarrator: true }));
    panel.entityList.set([
      makeEntity({ id: 'a', name: 'Mary Anson' }),
      makeEntity({ id: 'b', name: 'Mrs Gatsby', aliases: ['The Crone'] }),
      makeEntity({ id: 'c', name: 'Nexora', type: 'PLACE' }),
    ]);
    fixture = TestBed.createComponent(EntityPageComponent);
    el = fixture.nativeElement;
    document.body.appendChild(el);
    await fixture.whenStable();
  });

  afterEach(() => {
    fixture.destroy();
    el.remove();
  });

  async function press(key: string, target: HTMLElement = document.body, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    await fixture.whenStable();
    return event;
  }
  const input = () => el.querySelector<HTMLInputElement>('.entity-search-input');
  const tiles = () => [...el.querySelectorAll('app-entity-collage .tile-name')].map(t => t.textContent).sort();

  it('opens on the first character, keeps it, and focuses the box', async () => {
    expect(input()).toBeNull();
    await press('g');
    expect(input()!.value).toBe('g');
    expect(document.activeElement).toBe(input());
    expect(tiles()).toEqual(['Mrs Gatsby']);
  });

  it('matches aliases and the narrator', async () => {
    for (const k of 'crone') await press(k);
    expect(tiles()).toEqual(['Mrs Gatsby']);
    await press('Escape');
    for (const k of 'narr') await press(k);
    expect(tiles()).toEqual(['Narrator']);
  });

  it('says so when nothing matches', async () => {
    for (const k of 'zzz') await press(k);
    expect(tiles()).toEqual([]);
    expect(el.querySelector('.empty-text')!.textContent).toContain('zzz');
  });

  it('does not claim there is no match before the entities have loaded', async () => {
    const panel = TestBed.inject(EntityPanelService);
    panel.narrator.set(null);
    panel.entityList.set([]);
    await press('g');
    expect(el.querySelector('.empty-text')!.textContent).not.toContain('match');
  });

  it('Escape in the box closes it and restores everyone', async () => {
    await press('g');
    await press('Escape', input()!);
    expect(input()).toBeNull();
    expect(tiles().length).toBe(4);
  });

  it('starts a new search when typing resumes before the closed box is gone', async () => {
    await press('g');
    input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    // No render yet, so the box is still in the page but no longer has focus.
    expect(document.activeElement).toBe(document.body);
    await press('n');
    await press('e');
    await press('x');
    expect(input()!.value).toBe('nex');
    expect(document.activeElement).toBe(input());
    expect(tiles()).toEqual(['Nexora']);
  });

  it('Enter opens the entity only when one is left', async () => {
    await press('m');
    await press('Enter', input()!);
    expect(router.navigate).not.toHaveBeenCalled();
    await press('r');
    await press('Enter', input()!);
    expect(router.navigate).toHaveBeenCalledWith(['/entities', 'b']);
  });

  it('ignores shortcuts, a leading space, other fields and open dialogs', async () => {
    await press('i', document.body, { metaKey: true });
    await press(' ');
    const other = document.createElement('textarea');
    document.body.appendChild(other);
    await press('g', other);
    other.remove();
    dialog.openDialogs = [{}];
    await press('g');
    expect(input()).toBeNull();
  });

  it('does not open while an entity is being edited', async () => {
    fixture.componentInstance.isNewEntity.set(true);
    fixture.componentInstance.editingEntity.set(makeEntity({}));
    // Evaluated directly: rendering the edit form is not what is under test.
    fixture.componentInstance.isEditMode.set(true);
    fixture.componentInstance.onDocumentKeyDown(new KeyboardEvent('keydown', { key: 'g' }));
    expect(fixture.componentInstance.searchOpen()).toBe(false);
    fixture.componentInstance.isEditMode.set(false);
  });
});
