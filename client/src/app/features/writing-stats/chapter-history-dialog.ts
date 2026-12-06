import {
  AfterViewInit, ChangeDetectionStrategy, Component, DestroyRef, ElementRef, OnDestroy, ViewChild,
  computed, effect, inject, signal,
} from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import {
  BarController, BarElement, CategoryScale, Chart, Legend, LinearScale, Tooltip,
} from 'chart.js';
import {
  ChapterDayPoint, ChapterHistoryDay, ChapterHistoryRange, chapterHistoryBounds, fillDailySeries, fullDate,
  groupByWeek, spansMoreThanTwoMonths,
} from './writing-stats-calc';

Chart.register(BarController, BarElement, CategoryScale, LinearScale, Tooltip, Legend);

export interface ChapterHistoryData {
  chapterId: string;
  title: string;
  /** Today in the viewer's time zone, YYYY-MM-DD. */
  today: string;
  /** The range the stats page had selected; the dialog opens on it. */
  range: ChapterHistoryRange;
  /** Bounds of the page's custom range, when range is 'custom'. */
  custom?: [string, string];
}

interface ChapterHistoryResponse {
  chapterId: string;
  daily: ChapterHistoryDay[];
}

const ADDED = { fill: 'rgba(79,177,128,0.8)', line: 'rgba(79,177,128,1)' };
const DELETED = { fill: 'rgba(229,115,115,0.8)', line: 'rgba(229,115,115,1)' };

function shortDate(ds: string, withYear: boolean): string {
  const [y, m, d] = ds.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}),
  });
}

/** Labels and the Added / Removed bar series for a chapter's daily points; removals are negative so they hang below the axis. */
export function chapterHistoryChartData(points: ChapterDayPoint[]) {
  const withYear = points.length > 0 && points[0].date.slice(0, 4) !== points[points.length - 1].date.slice(0, 4);
  return {
    labels: points.map(p => shortDate(p.date, withYear)),
    datasets: [
      {
        label: 'Added',
        data: points.map(p => p.added),
        backgroundColor: ADDED.fill,
        borderColor: ADDED.line,
        borderWidth: 1,
        borderRadius: 3,
      },
      {
        label: 'Removed',
        data: points.map(p => (p.deleted ? -p.deleted : 0)),
        backgroundColor: DELETED.fill,
        borderColor: DELETED.line,
        borderWidth: 1,
        borderRadius: 3,
      },
    ],
  };
}

const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Words added and removed per day for one chapter, over a range the viewer picks. */
@Component({
  selector: 'app-chapter-history-dialog',
  imports: [RouterLink, MatButtonModule, MatDialogModule, MatProgressSpinnerModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 mat-dialog-title class="ch-dialog-title" [title]="data.title">{{ data.title }}</h2>
    <mat-dialog-content>
      <div class="ch-range-row" role="group" aria-label="Time range">
        @for (opt of rangeOptions; track opt.value) {
          <button mat-stroked-button type="button"
                  [class.active]="range() === opt.value"
                  [attr.aria-pressed]="range() === opt.value"
                  (click)="range.set(opt.value)">
            {{ opt.label }}
          </button>
        }
      </div>
      <p class="ch-dialog-sub">Words added and removed per {{ unit() }} · {{ rangeLabel() }}</p>

      @if (error()) {
        <p class="ch-dialog-error" role="alert">{{ error() }}</p>
      } @else {
        <div class="ch-dialog-totals" aria-live="polite">
          @if (history()) {
            <span class="t-added">+{{ totals().added.toLocaleString() }} added</span>
            <span class="t-deleted">−{{ totals().deleted.toLocaleString() }} removed</span>
            <span class="t-net">{{ totals().net >= 0 ? '+' : '' }}{{ totals().net.toLocaleString() }} net</span>
          }
        </div>
      }
      <div class="ch-dialog-chart" [class.hidden]="error()">
        <canvas #canvas role="img"
                [attr.aria-label]="'Bar chart of words added and removed per ' + unit() + ' for ' + data.title + ', ' + rangeLabel()"></canvas>
        @if (!history() && !error()) {
          <div class="ch-dialog-loading" aria-label="Loading chapter history">
            <mat-spinner diameter="40" />
          </div>
        }
      </div>
      @if (history() && !totals().added && !totals().deleted) {
        <p class="ch-dialog-empty">No activity on this chapter in this period.</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <a mat-button [routerLink]="['/chapters', data.chapterId, 'edit']" (click)="ref.close()">Open chapter</a>
      <button mat-flat-button mat-dialog-close>Close</button>
    </mat-dialog-actions>
  `,
  styles: [`
    .ch-dialog-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ch-range-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 12px;

      button.active {
        background: var(--mat-sys-primary-container);
        color: var(--mat-sys-on-primary-container);
        border-color: var(--mat-sys-primary);
      }
    }
    .ch-dialog-sub {
      margin: 0 0 8px;
      color: var(--mat-sys-on-surface-variant);
      font-size: 0.85rem;
    }
    .ch-dialog-totals {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      min-height: 1.5em;
      margin-bottom: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .t-added { color: #4caf50; }
    .t-deleted { color: #e57373; }
    .t-net { color: var(--mat-sys-on-surface); }
    .ch-dialog-chart {
      position: relative;
      height: 320px;
      width: 100%;

      &.hidden { display: none; }
    }
    .ch-dialog-loading {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .ch-dialog-empty,
    .ch-dialog-error {
      margin: 8px 0 0;
      color: var(--mat-sys-on-surface-variant);
      font-size: 0.85rem;
      text-align: center;
    }
    .ch-dialog-error { color: var(--mat-sys-error); }
  `],
})
export class ChapterHistoryDialog implements AfterViewInit, OnDestroy {
  readonly data = inject<ChapterHistoryData>(MAT_DIALOG_DATA);
  readonly ref = inject(MatDialogRef<ChapterHistoryDialog>);
  private http = inject(HttpClient);
  private destroyRef = inject(DestroyRef);

  @ViewChild('canvas') private canvas?: ElementRef<HTMLCanvasElement>;
  private chart?: Chart;
  private viewReady = signal(false);

  readonly rangeOptions: { value: ChapterHistoryRange; label: string }[] = [
    ...(this.data.range === 'custom' && this.data.custom ? [{ value: 'custom' as const, label: 'Custom' }] : []),
    { value: '30', label: '30 days' },
    { value: '90', label: '90 days' },
    { value: '365', label: '1 year' },
    { value: 'all', label: 'All time' },
  ];

  readonly range = signal<ChapterHistoryRange>(this.data.range);
  /** The chapter's whole history; null while loading. */
  readonly history = signal<ChapterHistoryDay[] | null>(null);
  readonly error = signal<string | null>(null);

  readonly bounds = computed(() =>
    chapterHistoryBounds(this.range(), this.data.today, this.history() ?? [], this.data.custom));

  /** All time is charted by week once it covers more than two months, so the bars stay readable. */
  readonly unit = computed<'day' | 'week'>(() => {
    const [start, end] = this.bounds();
    return this.range() === 'all' && spansMoreThanTwoMonths(start, end) ? 'week' : 'day';
  });

  readonly points = computed(() => {
    const [start, end] = this.bounds();
    const daily = fillDailySeries(this.history() ?? [], start, end);
    return this.unit() === 'week' ? groupByWeek(daily) : daily;
  });

  readonly totals = computed(() => {
    const added = this.points().reduce((s, p) => s + p.added, 0);
    const deleted = this.points().reduce((s, p) => s + p.deleted, 0);
    return { added, deleted, net: added - deleted };
  });

  readonly rangeLabel = computed(() => {
    const range = this.range();
    if (range === 'custom') {
      const [start, end] = this.bounds();
      return `${fullDate(start)} – ${fullDate(end)}`;
    }
    if (range === 'all') {
      const [start] = this.bounds();
      return this.history()?.length ? `All time, since ${fullDate(start)}` : 'All time';
    }
    return range === '365' ? 'Last year' : `Last ${range} days`;
  });

  constructor() {
    // The chart is measured while the dialog is still animating open; fit it once the dialog settles.
    this.ref.afterOpened().pipe(takeUntilDestroyed()).subscribe(() => this.chart?.resize());

    this.http
      .get<ChapterHistoryResponse>(
        `/api/user-stats/writing/chapter/${encodeURIComponent(this.data.chapterId)}?tz=${encodeURIComponent(localTz)}`,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: res => this.history.set(res.daily ?? []),
        error: () => this.error.set('Could not load this chapter’s history.'),
      });

    effect(() => {
      const points = this.points();
      if (this.viewReady() && this.history()) this.renderChart(points);
    });
  }

  ngAfterViewInit(): void {
    this.viewReady.set(true);
  }

  ngOnDestroy(): void {
    this.chart?.destroy();
  }

  private renderChart(points: ChapterDayPoint[]): void {
    const canvas = this.canvas?.nativeElement;
    if (!canvas) return;
    this.chart?.destroy();
    const data = chapterHistoryChartData(points);
    const tick = this.resolveColor('--mat-sys-on-surface-variant', 'rgba(128,128,128,0.9)');
    const grid = this.resolveColor('--mat-sys-outline-variant', 'rgba(128,128,128,0.25)');

    this.chart = new Chart(canvas, {
      type: 'bar',
      data,
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: true, labels: { color: tick, boxWidth: 12 } },
          tooltip: {
            callbacks: {
              title: items => {
                if (!items.length) return '';
                const p = this.points()[items[0].dataIndex];
                return p.end && p.end !== p.date
                  ? `${shortDate(p.date, true)} – ${shortDate(p.end, true)}`
                  : fullDate(p.date);
              },
              label: ctx => `${ctx.dataset.label}: ${Math.abs(ctx.parsed.y as number).toLocaleString()} words`,
              footer: items => {
                if (!items.length) return '';
                const p = this.points()[items[0].dataIndex];
                const net = p.added - p.deleted;
                return `Net: ${net >= 0 ? '+' : ''}${net.toLocaleString()}`;
              },
            },
          },
        },
        scales: {
          x: {
            stacked: true,
            ticks: { color: tick, maxRotation: 45, autoSkip: true, maxTicksLimit: Math.min(points.length, 15) },
            grid: { color: grid },
          },
          y: {
            stacked: true,
            beginAtZero: true,
            ticks: {
              color: tick,
              precision: 0,
              callback: v => (Number(v) < 0 ? '−' : '') + Math.abs(Number(v)).toLocaleString(),
            },
            grid: { color: c => (c.tick?.value === 0 ? tick : grid) },
          },
        },
      },
    });
  }

  private resolveColor(cssVar: string, fallback: string): string {
    const el = document.createElement('div');
    el.style.cssText = `color:var(${cssVar});position:absolute;visibility:hidden`;
    document.body.appendChild(el);
    const resolved = getComputedStyle(el).color;
    document.body.removeChild(el);
    return resolved || fallback;
  }
}
