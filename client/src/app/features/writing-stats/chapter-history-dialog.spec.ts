import { TestBed } from '@angular/core/testing';
import { Component } from '@angular/core';
import { of } from 'rxjs';
import { provideRouter } from '@angular/router';

@Component({ template: '' })
class Blank {}
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { ChapterHistoryData, ChapterHistoryDialog, chapterHistoryChartData } from './chapter-history-dialog';

describe('ChapterHistoryDialog', () => {
  const points = [
    { date: '2026-11-01', added: 120, deleted: 20 },
    { date: '2026-11-02', added: 0, deleted: 0 },
    { date: '2026-11-03', added: 30, deleted: 80 },
  ];

  function setup(data: ChapterHistoryData) {
    const close = vi.fn();
    TestBed.configureTestingModule({
      imports: [ChapterHistoryDialog],
      providers: [
        provideRouter([{ path: 'chapters/:id/edit', component: Blank }]),
        { provide: MAT_DIALOG_DATA, useValue: data },
        { provide: MatDialogRef, useValue: { close, afterOpened: () => of(undefined) } },
      ],
    });
    const fixture = TestBed.createComponent(ChapterHistoryDialog);
    fixture.detectChanges();
    return { fixture, close, el: fixture.nativeElement as HTMLElement };
  }

  it('builds an Added series above the axis and a Removed series below it', () => {
    const data = chapterHistoryChartData(points);
    expect(data.labels).toHaveLength(3);
    expect(data.datasets.map(d => d.label)).toEqual(['Added', 'Removed']);
    expect(data.datasets[0].data).toEqual([120, 0, 30]);
    expect(data.datasets[1].data).toEqual([-20, 0, -80]);
  });

  it('shows the chapter title, range and totals', () => {
    const { el } = setup({ chapterId: 'c1', title: 'Chapter One', rangeLabel: 'Last 30 days', points });
    expect(el.textContent).toContain('Chapter One');
    expect(el.textContent).toContain('Last 30 days');
    expect(el.textContent).toContain('+150 added');
    expect(el.textContent).toContain('−100 removed');
    expect(el.textContent).toContain('+50 net');
    expect(el.textContent).not.toContain('No activity');
  });

  it('says so when the chapter had no activity in the range', () => {
    const { el } = setup({
      chapterId: 'c1', title: 'Quiet', rangeLabel: 'Last 30 days',
      points: [{ date: '2026-11-01', added: 0, deleted: 0 }],
    });
    expect(el.textContent).toContain('No activity on this chapter in this period.');
  });

  it('links to the chapter editor and closes when followed', async () => {
    const { fixture, el, close } = setup({ chapterId: 'c1', title: 'Chapter One', rangeLabel: 'Last 30 days', points });
    const link = el.querySelector('a[href="/chapters/c1/edit"]') as HTMLAnchorElement;
    expect(link).toBeTruthy();
    link.click();
    await fixture.whenStable();
    expect(close).toHaveBeenCalled();
  });
});
