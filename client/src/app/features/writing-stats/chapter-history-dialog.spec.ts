import { Component } from '@angular/core';
import { of } from 'rxjs';
import { provideRouter } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { ChapterHistoryData, ChapterHistoryDialog, chapterHistoryChartData } from './chapter-history-dialog';

@Component({ template: '' })
class Blank {}

describe('ChapterHistoryDialog', () => {
  const history = [
    { date: '2024-03-02', wordsAdded: 900, wordsDeleted: 0 },
    { date: '2026-11-20', wordsAdded: 120, wordsDeleted: 20 },
    { date: '2026-12-03', wordsAdded: 30, wordsDeleted: 80 },
  ];
  const base: ChapterHistoryData = { chapterId: 'c1', title: 'Chapter One', today: '2026-12-05', range: '30' };

  function setup(data: ChapterHistoryData = base) {
    const close = vi.fn();
    TestBed.configureTestingModule({
      imports: [ChapterHistoryDialog],
      providers: [
        provideRouter([{ path: 'chapters/:id/edit', component: Blank }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: MAT_DIALOG_DATA, useValue: data },
        { provide: MatDialogRef, useValue: { close, afterOpened: () => of(undefined) } },
      ],
    });
    const fixture = TestBed.createComponent(ChapterHistoryDialog);
    const http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
    const req = http.expectOne(r => r.url.startsWith('/api/user-stats/writing/chapter/c1'));
    const el = fixture.nativeElement as HTMLElement;
    const text = () => el.textContent ?? '';
    const respond = (daily = history) => { req.flush({ chapterId: 'c1', daily }); fixture.detectChanges(); };
    const pick = (label: string) => {
      [...el.querySelectorAll<HTMLButtonElement>('.ch-range-row button')].find(b => b.textContent?.trim() === label)!.click();
      fixture.detectChanges();
    };
    return { fixture, close, el, text, req, respond, pick };
  }

  it('builds an Added series above the axis and a Removed series below it', () => {
    const data = chapterHistoryChartData([
      { date: '2026-11-01', added: 120, deleted: 20 },
      { date: '2026-11-02', added: 0, deleted: 0 },
    ]);
    expect(data.labels).toHaveLength(2);
    expect(data.datasets.map(d => d.label)).toEqual(['Added', 'Removed']);
    expect(data.datasets[0].data).toEqual([120, 0]);
    expect(data.datasets[1].data).toEqual([-20, 0]);
  });

  it('adds the year to labels when the range spans years', () => {
    const data = chapterHistoryChartData([
      { date: '2025-12-31', added: 1, deleted: 0 },
      { date: '2026-01-01', added: 1, deleted: 0 },
    ]);
    expect(data.labels[0]).toContain('2025');
  });

  it('opens on the page range and totals that range once loaded', () => {
    const { text, respond, req } = setup();
    expect(req.request.url).toContain('tz=');
    expect(text()).toContain('Last 30 days');
    respond();
    expect(text()).toContain('+150 added');
    expect(text()).toContain('−100 removed');
    expect(text()).toContain('+50 net');
  });

  it('switches to all time from the first recorded day', () => {
    const { text, respond, pick } = setup();
    respond();
    pick('All time');
    expect(text()).toContain('All time, since');
    expect(text()).toContain('+1,050 added');
    expect(text()).toContain('per week');
    pick('90 days');
    expect(text()).toContain('Last 90 days');
    expect(text()).toContain('per day');
    expect(text()).toContain('+150 added');
  });

  it('keeps all time by day when the history is two months or less', () => {
    const { text, respond, pick } = setup();
    respond([{ date: '2026-11-01', wordsAdded: 40, wordsDeleted: 0 }]);
    pick('All time');
    expect(text()).toContain('per day');
    expect(text()).toContain('+40 added');
  });

  it('offers the custom range when the page had one', () => {
    const { text, respond, el } = setup({ ...base, range: 'custom', custom: ['2026-11-01', '2026-11-30'] });
    respond();
    expect(el.querySelector('.ch-range-row button.active')?.textContent?.trim()).toBe('Custom');
    expect(text()).toContain('+120 added');
  });

  it('says so when the chapter had no activity in the range', () => {
    const { text, respond } = setup();
    respond([]);
    expect(text()).toContain('No activity on this chapter in this period.');
  });

  it('shows an error when the history fails to load', () => {
    const { fixture, text, req } = setup();
    req.flush('boom', { status: 500, statusText: 'Server Error' });
    fixture.detectChanges();
    expect(text()).toContain('Could not load this chapter’s history.');
  });

  it('links to the chapter editor and closes when followed', async () => {
    const { fixture, el, close, respond } = setup();
    respond();
    const link = el.querySelector('a[href="/chapters/c1/edit"]') as HTMLAnchorElement;
    link.click();
    await fixture.whenStable();
    expect(close).toHaveBeenCalled();
  });
});
