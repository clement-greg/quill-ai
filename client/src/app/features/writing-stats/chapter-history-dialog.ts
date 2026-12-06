import {
  AfterViewInit, ChangeDetectionStrategy, Component, ElementRef, OnDestroy, ViewChild, computed, inject,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import {
  BarController, BarElement, CategoryScale, Chart, Legend, LinearScale, Tooltip,
} from 'chart.js';
import { ChapterDayPoint, fullDate } from './writing-stats-calc';

Chart.register(BarController, BarElement, CategoryScale, LinearScale, Tooltip, Legend);

export interface ChapterHistoryData {
  chapterId: string;
  title: string;
  /** The range shown, e.g. "Last 30 days". */
  rangeLabel: string;
  points: ChapterDayPoint[];
}

const ADDED = { fill: 'rgba(79,177,128,0.8)', line: 'rgba(79,177,128,1)' };
const DELETED = { fill: 'rgba(229,115,115,0.8)', line: 'rgba(229,115,115,1)' };

function shortDate(ds: string): string {
  const [y, m, d] = ds.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Labels and the Added / Removed bar series for a chapter's daily points; removals are negative so they hang below the axis. */
export function chapterHistoryChartData(points: ChapterDayPoint[]) {
  return {
    labels: points.map(p => shortDate(p.date)),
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

/** Words added and removed per day for one chapter, over the selected stats range. */
@Component({
  selector: 'app-chapter-history-dialog',
  imports: [RouterLink, MatButtonModule, MatDialogModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 mat-dialog-title class="ch-dialog-title" [title]="data.title">{{ data.title }}</h2>
    <mat-dialog-content>
      <p class="ch-dialog-sub">
        Words added and removed per day · {{ data.rangeLabel }}
      </p>
      <div class="ch-dialog-totals">
        <span class="t-added">+{{ totals().added.toLocaleString() }} added</span>
        <span class="t-deleted">−{{ totals().deleted.toLocaleString() }} removed</span>
        <span class="t-net">{{ totals().net >= 0 ? '+' : '' }}{{ totals().net.toLocaleString() }} net</span>
      </div>
      <div class="ch-dialog-chart">
        <canvas #canvas role="img"
                [attr.aria-label]="'Bar chart of words added and removed per day for ' + data.title"></canvas>
      </div>
      @if (!totals().added && !totals().deleted) {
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
    .ch-dialog-sub {
      margin: 0 0 8px;
      color: var(--mat-sys-on-surface-variant);
      font-size: 0.85rem;
    }
    .ch-dialog-totals {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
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
    }
    .ch-dialog-empty {
      margin: 8px 0 0;
      color: var(--mat-sys-on-surface-variant);
      font-size: 0.85rem;
      text-align: center;
    }
  `],
})
export class ChapterHistoryDialog implements AfterViewInit, OnDestroy {
  readonly data = inject<ChapterHistoryData>(MAT_DIALOG_DATA);
  readonly ref = inject(MatDialogRef<ChapterHistoryDialog>);

  @ViewChild('canvas') private canvas?: ElementRef<HTMLCanvasElement>;
  private chart?: Chart;

  readonly totals = computed(() => {
    const added = this.data.points.reduce((s, p) => s + p.added, 0);
    const deleted = this.data.points.reduce((s, p) => s + p.deleted, 0);
    return { added, deleted, net: added - deleted };
  });

  ngAfterViewInit(): void {
    const canvas = this.canvas?.nativeElement;
    if (!canvas) return;
    const points = this.data.points;
    const tick = this.resolveColor('--mat-sys-on-surface-variant', 'rgba(128,128,128,0.9)');
    const grid = this.resolveColor('--mat-sys-outline-variant', 'rgba(128,128,128,0.25)');

    this.chart = new Chart(canvas, {
      type: 'bar',
      data: chapterHistoryChartData(points),
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: true, labels: { color: tick, boxWidth: 12 } },
          tooltip: {
            callbacks: {
              title: items => items.length ? fullDate(points[items[0].dataIndex].date) : '',
              label: ctx => `${ctx.dataset.label}: ${Math.abs(ctx.parsed.y as number).toLocaleString()} words`,
              footer: items => {
                if (!items.length) return '';
                const p = points[items[0].dataIndex];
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

  constructor() {
    // The chart is measured while the dialog is still animating open; fit it once the dialog settles.
    this.ref.afterOpened().pipe(takeUntilDestroyed()).subscribe(() => this.chart?.resize());
  }

  ngOnDestroy(): void {
    this.chart?.destroy();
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
