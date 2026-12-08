import {
  Component, inject, signal, computed,
  ViewChild, ElementRef, effect, NgZone,
  AfterViewInit, OnDestroy, ChangeDetectionStrategy, OnInit,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { Subscription, forkJoin, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { Book } from '@shared/models/book.model';
import { Series } from '@shared/models/series.model';
import { BookService } from '@app/features/books/book.service';
import { SeriesService } from '@app/features/series/series.service';
import {
  StatsFilter, filterBookIds, loadStatsFilter, saveStatsFilter, sortBooks, validateStatsFilter,
} from './writing-stats-filter';
import { MatDialog } from '@angular/material/dialog';
import { ChapterHistoryDialog, ChapterHistoryData } from './chapter-history-dialog';
import { ReactiveFormsModule, FormControl, Validators } from '@angular/forms';
import { HeaderService } from '@app/core/services/header.service';
import { UserSettingsService, MAX_DAILY_WORD_GOAL } from '@app/core/services/user-settings.service';
import {
  BookStats, ChapterDayStat, ChapterStats, DailyStats,
  booksInRange, chaptersInRange, goalProgress, hourLabel, hourRangeLabel, hourTotals,
  inRange, pace, friendlyDate, fullDate, pctChange, peakIndex, previousRange, rewriteRatio, totals, weekdayTotals,
} from './writing-stats-calc';
import {
  Chart,
  BarController,
  BarElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
} from 'chart.js';

Chart.register(BarController, BarElement, CategoryScale, LinearScale, Tooltip, Legend);

interface StatsSummary {
  totalAdded: number;
  totalDeleted: number;
  netWords: number;
  activeDays: number;
  totalVersionsSaved: number;
  currentStreak: number;
}

interface StatsResponse {
  daily: DailyStats[];
  byChapter: ChapterStats[];
  books?: BookStats[];
  summary: StatsSummary;
}

interface PeriodBucket {
  label: string;
  net: number;
  dates: string[];
}

interface DayBreakdown {
  title: string;
  net: number;
  chapters: ChapterDayStat[];
  x: number;
  y: number;
  below: boolean;
}

interface CalDay {
  date: string;
  n: number;
  disabled: boolean;
  pad: boolean;
}

function formatBestDayDate(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function localDateStr(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

@Component({
  selector: 'app-writing-stats',
  imports: [DecimalPipe, RouterLink, ReactiveFormsModule, MatButtonModule, MatIconModule, MatMenuModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'writing-stats-host',
    '(document:keydown.escape)': 'selectedDay.set(null)',
    '(window:resize)': 'selectedDay.set(null)',
  },
  template: `
    <div class="stats-page">
      <div class="page-header">
        @if (userSettings.avatarVideoUrl()) {
          <video class="profile-avatar profile-avatar-video"
                 [src]="proxyUrl(userSettings.avatarVideoUrl())"
                 muted autoplay playsinline aria-hidden="true"
                 (loadeddata)="onAvatarVideoReady($event)"
                 (ended)="onAvatarVideoEnded($event)"></video>
        } @else if (userSettings.avatarUrl()) {
          <img class="profile-avatar" [src]="userSettings.avatarUrl()" alt="" />
        } @else {
          <span class="profile-avatar profile-avatar-placeholder" aria-hidden="true">
            <mat-icon>person</mat-icon>
          </span>
        }
        <div class="header-stack">
        <h2 class="page-title">Writing Stats</h2>

      <div class="range-controls">
        <div class="range-row" role="group" aria-label="Time range">
          <button mat-stroked-button [class.active]="activeMode() === '30'" (click)="setPreset(30)">30 days</button>
          <button mat-stroked-button [class.active]="activeMode() === '90'" (click)="setPreset(90)">90 days</button>
          <button mat-stroked-button [class.active]="activeMode() === 'custom'" (click)="openPicker()">
            <mat-icon>date_range</mat-icon>
            {{ customRangeLabel() }}
          </button>
        </div>

        <div class="scope-row" role="group" aria-label="Filter by series and book">
          <button mat-stroked-button [class.active]="!!filter().seriesId" [matMenuTriggerFor]="seriesMenu"
                  [disabled]="!listsLoaded()" [attr.aria-label]="'Series: ' + seriesLabel()">
            <mat-icon>collections_bookmark</mat-icon>
            <span class="scope-label">{{ seriesLabel() }}</span>
            <mat-icon class="scope-caret" iconPositionEnd>arrow_drop_down</mat-icon>
          </button>
          <button mat-stroked-button [class.active]="!!filter().bookId" [matMenuTriggerFor]="bookMenu"
                  [disabled]="!listsLoaded()" [attr.aria-label]="'Book: ' + bookLabel()">
            <mat-icon>menu_book</mat-icon>
            <span class="scope-label">{{ bookLabel() }}</span>
            <mat-icon class="scope-caret" iconPositionEnd>arrow_drop_down</mat-icon>
          </button>
        </div>
        <mat-menu #seriesMenu="matMenu">
          <button mat-menu-item (click)="setSeries(null)">
            <mat-icon>{{ filter().seriesId ? '' : 'check' }}</mat-icon>All series
          </button>
          @for (s of seriesList(); track s.id) {
            <button mat-menu-item (click)="setSeries(s.id)">
              <mat-icon>{{ filter().seriesId === s.id ? 'check' : '' }}</mat-icon>{{ s.title || 'Untitled Series' }}
            </button>
          }
        </mat-menu>
        <mat-menu #bookMenu="matMenu">
          <button mat-menu-item (click)="setBook(null)">
            <mat-icon>{{ filter().bookId ? '' : 'check' }}</mat-icon>{{ filter().seriesId ? 'All books in series' : 'All books' }}
          </button>
          @for (b of menuBooks(); track b.id) {
            <button mat-menu-item (click)="setBook(b.id)">
              <mat-icon>{{ filter().bookId === b.id ? 'check' : '' }}</mat-icon>{{ b.title || 'Untitled Book' }}
            </button>
          }
        </mat-menu>

        @if (showPicker()) {
          <div class="rp-backdrop" (click)="cancelPicker()" aria-hidden="true"></div>
          <div class="range-picker" role="region" aria-label="Select date range">
          <div class="rp-header">
            <button mat-icon-button [disabled]="!canGoPrev()" (click)="pickerPrevMonth()" aria-label="Previous month">
              <mat-icon>chevron_left</mat-icon>
            </button>
            <div class="rp-month-titles">
              <span class="rp-month-title">{{ pickerLeftLabel() }}</span>
              <span class="rp-month-title rp-right-title">{{ pickerRightLabel() }}</span>
            </div>
            <button mat-icon-button [disabled]="!canGoNext()" (click)="pickerNextMonth()" aria-label="Next month">
              <mat-icon>chevron_right</mat-icon>
            </button>
          </div>

          <div class="rp-calendars" (mouseleave)="hoverDate.set(null)">
            <div class="rp-calendar" role="grid" [attr.aria-label]="pickerLeftLabel()">
              <div class="rp-weekdays" aria-hidden="true">
                @for (d of weekdays; track d) { <span>{{ d }}</span> }
              </div>
              <div class="rp-grid">
                @for (day of leftMonthDays(); track $index) {
                  @if (day.pad) {
                    <span class="rp-cell" aria-hidden="true"></span>
                  } @else {
                    <span [class]="cellClass(day.date)">
                      <button
                        [class]="btnClass(day.date, day.disabled)"
                        [disabled]="day.disabled"
                        (click)="onDayClick(day.date)"
                        (mouseenter)="hoverDate.set(day.date)"
                        [attr.aria-label]="day.date"
                        [attr.aria-pressed]="isSelected(day.date) ? true : null"
                        role="gridcell">{{ day.n }}</button>
                    </span>
                  }
                }
              </div>
            </div>

            <div class="rp-calendar rp-right-calendar" role="grid" [attr.aria-label]="pickerRightLabel()">
              <div class="rp-weekdays" aria-hidden="true">
                @for (d of weekdays; track d) { <span>{{ d }}</span> }
              </div>
              <div class="rp-grid">
                @for (day of rightMonthDays(); track $index) {
                  @if (day.pad) {
                    <span class="rp-cell" aria-hidden="true"></span>
                  } @else {
                    <span [class]="cellClass(day.date)">
                      <button
                        [class]="btnClass(day.date, day.disabled)"
                        [disabled]="day.disabled"
                        (click)="onDayClick(day.date)"
                        (mouseenter)="hoverDate.set(day.date)"
                        [attr.aria-label]="day.date"
                        [attr.aria-pressed]="isSelected(day.date) ? true : null"
                        role="gridcell">{{ day.n }}</button>
                    </span>
                  }
                }
              </div>
            </div>
          </div>

          <div class="rp-footer">
            <span class="rp-hint">{{ selectionHint() }}</span>
            <div class="rp-actions">
              <button mat-button (click)="cancelPicker()">Cancel</button>
              <button mat-flat-button [disabled]="!pendingStart() || !pendingEnd()" (click)="applyPicker()">Apply</button>
            </div>
          </div>
        </div>
        }
      </div>
        </div>
      </div>

      @if (loading()) {
        <div class="stat-cards" aria-hidden="true">
          @for (_ of skeletonCards; track $index) {
            <div class="stat-card stat-card--skeleton"></div>
          }
        </div>
        <div class="chart-wrap chart-wrap--skeleton chart-wrap--skeleton-standalone" aria-hidden="true"></div>
        <div class="chapter-wrap--skeleton" aria-hidden="true"></div>
      } @else if (errorMsg()) {
        <p class="error-msg">{{ errorMsg() }}</p>
      } @else {
        <div class="stat-cards" aria-label="Summary statistics">
          <div class="stat-card added">
            <mat-icon aria-hidden="true">add_circle_outline</mat-icon>
            <span class="stat-value">{{ summary().totalAdded | number }}</span>
            <span class="stat-label">Words Added</span>
            @if (comparison(); as cmp) {
              <span class="stat-delta" [class]="deltaClass(cmp.added)">{{ deltaText(cmp.added) }} <span class="stat-delta-vs">vs prev {{ periodLabel() }}</span></span>
            }
          </div>
          <div class="stat-card deleted">
            <mat-icon aria-hidden="true">remove_circle_outline</mat-icon>
            <span class="stat-value">{{ summary().totalDeleted | number }}</span>
            <span class="stat-label">Words Deleted</span>
            @if (comparison(); as cmp) {
              <span class="stat-delta">{{ deltaText(cmp.deleted) }} <span class="stat-delta-vs">vs prev {{ periodLabel() }}</span></span>
            }
          </div>
          <div class="stat-card net">
            <mat-icon aria-hidden="true">swap_vert</mat-icon>
            <span class="stat-value" [class.negative]="summary().net < 0">
              {{ summary().net >= 0 ? '+' : '' }}{{ summary().net | number }}
            </span>
            <span class="stat-label">Net Change</span>
            @if (comparison(); as cmp) {
              <span class="stat-delta" [class]="deltaClass(cmp.net)">{{ deltaText(cmp.net) }} <span class="stat-delta-vs">vs prev {{ periodLabel() }}</span></span>
            }
          </div>
          <div class="stat-card streak">
            <mat-icon aria-hidden="true">local_fire_department</mat-icon>
            <span class="stat-value">{{ allData()?.summary?.currentStreak ?? 0 }}</span>
            <span class="stat-label">Day Streak</span>
          </div>
          <div class="stat-card best-day">
            <mat-icon aria-hidden="true">emoji_events</mat-icon>
            @if (summary().bestDay) {
              <span class="stat-value">{{ summary().bestDay!.words | number }}</span>
              <span class="stat-label">Best Day · {{ formatBestDayDate(summary().bestDay!.date) }}</span>
            } @else {
              <span class="stat-value">—</span>
              <span class="stat-label">Best Day</span>
            }
          </div>
        </div>

        <div class="insight-cards" aria-label="Writing pace, revision and goal">
          <div class="stat-card insight pace">
            <mat-icon aria-hidden="true">insights</mat-icon>
            <span class="stat-value">{{ paceStats().perActiveDay === null ? '—' : (paceStats().perActiveDay | number) }}</span>
            <span class="stat-label">Avg Words / Writing Day</span>
            @if (paceStats().perSession !== null) {
              <span class="stat-sub">{{ paceStats().perSession | number }} per session · {{ paceStats().sessions | number }} {{ paceStats().sessions === 1 ? 'session' : 'sessions' }}</span>
            }
          </div>

          <div class="stat-card insight rewrite">
            <mat-icon aria-hidden="true">content_cut</mat-icon>
            <span class="stat-value">{{ rewrite() === null ? '—' : rewrite() + '%' }}</span>
            <span class="stat-label">Rewrite Ratio</span>
            <span class="stat-sub">{{ rewriteHint() }}</span>
          </div>

          <div class="stat-card insight goal">
            <mat-icon aria-hidden="true">today</mat-icon>
            @if (editingGoal()) {
              <form class="goal-form" (submit)="saveGoal($event)">
                <label class="goal-label" for="goal-input">Daily goal (net words)</label>
                <input id="goal-input" class="goal-input" type="number" min="0" [max]="maxGoal" step="50"
                       inputmode="numeric" [formControl]="goalControl" />
                <div class="goal-actions">
                  <button mat-icon-button type="submit" [disabled]="goalControl.invalid" aria-label="Save goal">
                    <mat-icon>check</mat-icon>
                  </button>
                  <button mat-icon-button type="button" (click)="editingGoal.set(false)" aria-label="Cancel">
                    <mat-icon>close</mat-icon>
                  </button>
                </div>
              </form>
            } @else if (goal(); as g) {
              <span class="stat-value">{{ g.todayNet | number }}<span class="goal-of"> / {{ g.goal | number }}</span></span>
              <span class="stat-label">Today's Goal</span>
              <div class="goal-bar" role="progressbar" aria-label="Progress toward today's goal"
                   aria-valuemin="0" aria-valuemax="100" [attr.aria-valuenow]="g.todayPct">
                <div class="goal-bar-fill" [class.done]="g.todayPct >= 100" [style.width.%]="g.todayPct"></div>
              </div>
              <span class="stat-sub">Met on {{ g.daysMet }} of {{ g.days }} days</span>
              <button mat-button class="goal-edit" (click)="startEditGoal()">
                <mat-icon>edit</mat-icon> Change goal
              </button>
            } @else {
              <span class="stat-value">—</span>
              <span class="stat-label">Daily Goal</span>
              <button mat-stroked-button class="goal-set" (click)="startEditGoal()">Set a daily goal</button>
            }
          </div>
        </div>

        <div class="chart-section">
          <div class="chart-wrap">
            <canvas #chartCanvas
                    [attr.aria-label]="'Net words written per ' + chartGranularity() + '. Select a bar for a chapter breakdown.'"
                    role="img"></canvas>

            @if (selectedDay(); as sel) {
              <div class="db-backdrop" (click)="selectedDay.set(null)" aria-hidden="true"></div>
              <div class="db-popover"
                   [class.below]="sel.below"
                   [style.left.px]="sel.x"
                   [style.top.px]="sel.y"
                   role="dialog"
                   aria-label="Chapter breakdown for selected period">
                <div class="db-header">
                  <div class="db-titles">
                    <h3 class="db-title">{{ sel.title }}</h3>
                    <span class="db-net" [class.negative]="sel.net < 0">
                      {{ sel.net >= 0 ? '+' : '' }}{{ sel.net | number }} net words
                    </span>
                  </div>
                  <button mat-icon-button class="db-close" (click)="selectedDay.set(null)" aria-label="Close breakdown">
                    <mat-icon>close</mat-icon>
                  </button>
                </div>
                @if (sel.chapters.length) {
                  <div class="db-list">
                    @for (c of sel.chapters; track c.chapterId) {
                      <div class="db-row">
                        <span class="db-thumb">
                          @if (c.thumbnailUrl) {
                            <img [src]="c.thumbnailUrl" [alt]="c.title" class="db-thumb-img" />
                          } @else {
                            <span class="db-thumb-placeholder" aria-hidden="true">
                              <mat-icon>menu_book</mat-icon>
                            </span>
                          }
                        </span>
                        <a [routerLink]="['/chapters', c.chapterId, 'edit']" class="db-link" [title]="c.title">{{ c.title }}</a>
                        <div class="db-stats">
                          <span class="db-added">{{ fmtCount(c.wordsAdded, '+') }}</span>
                          <span class="db-deleted">{{ fmtCount(c.wordsDeleted, '−') }}</span>
                          <span class="db-rownet"
                                [class.positive]="c.netWords > 0"
                                [class.negative]="c.netWords < 0">
                            {{ fmtCount(c.netWords, c.netWords >= 0 ? '+' : '') }}
                          </span>
                        </div>
                      </div>
                    }
                  </div>
                } @else {
                  <p class="db-empty">No chapter activity recorded for this {{ chartGranularity() }}.</p>
                }
              </div>
            }
          </div>
          <p class="chart-hint">Select a bar to see which chapters were worked on that {{ chartGranularity() }}.</p>
        </div>

        @if (peakHour() !== null) {
          <div class="chapter-section when-section">
            <h3 class="chapter-section-title">When You Write</h3>
            <p class="when-summary">
              Most words go down <strong>{{ peakHourLabel() }}</strong>
              @if (peakWeekday() !== null) { and on <strong>{{ weekdayNames[peakWeekday()!] }}s</strong> }.
            </p>
            <div class="when-grid">
              <div class="when-block">
                <span class="when-caption" id="when-hour-caption">By hour</span>
                <div class="bars bars-hours" role="list" aria-labelledby="when-hour-caption">
                  @for (n of hours(); track $index) {
                    <div class="bar-col" role="listitem"
                         [attr.aria-label]="hourLabelFor($index) + ': ' + (n | number) + ' words'"
                         [title]="hourLabelFor($index) + ': ' + (n | number) + ' words'">
                      <div class="bar" [class.peak]="$index === peakHour()" [style.height.%]="barPct(n, hours())"></div>
                    </div>
                  }
                </div>
                <div class="bar-axis bar-axis-hours" aria-hidden="true">
                  <span>12a</span><span>6a</span><span>12p</span><span>6p</span>
                </div>
              </div>
              <div class="when-block">
                <span class="when-caption" id="when-day-caption">By weekday</span>
                <div class="bars bars-days" role="list" aria-labelledby="when-day-caption">
                  @for (n of weekdays7(); track $index) {
                    <div class="bar-col" role="listitem"
                         [attr.aria-label]="weekdayNames[$index] + ': ' + (n | number) + ' words'"
                         [title]="weekdayNames[$index] + ': ' + (n | number) + ' words'">
                      <div class="bar" [class.peak]="$index === peakWeekday()" [style.height.%]="barPct(n, weekdays7())"></div>
                    </div>
                  }
                </div>
                <div class="bar-axis bar-axis-days" aria-hidden="true">
                  @for (d of weekdays; track d) { <span>{{ d }}</span> }
                </div>
              </div>
            </div>
          </div>
        }

        @if (rangeBooks().length) {
          <div class="chapter-section">
            <h3 class="chapter-section-title">By Book</h3>
            <div class="chapter-table" role="table" aria-label="Book length and words written this period">
              <div class="chapter-table-head book-table-head" role="row">
                <span role="columnheader" aria-label="Cover"></span>
                <span role="columnheader">Book</span>
                <span role="columnheader">Chapters</span>
                <span role="columnheader">Net</span>
                <span role="columnheader">Total words</span>
              </div>
              @for (b of rangeBooks(); track b.bookId) {
                <div class="chapter-row book-row" role="row">
                  <span class="ch-thumb" role="cell">
                    @if (b.thumbnailUrl) {
                      <img [src]="b.thumbnailUrl" [alt]="b.title" class="ch-thumb-img" />
                    } @else {
                      <span class="ch-thumb-placeholder" aria-hidden="true">
                        <mat-icon>auto_stories</mat-icon>
                      </span>
                    }
                  </span>
                  <span class="ch-title" role="cell" [title]="b.title">
                    <a [routerLink]="['/books', b.bookId]" class="ch-link">{{ b.title }}</a>
                  </span>
                  <div class="ch-stats" role="presentation">
                    <span class="bk-chapters" role="cell">{{ b.chaptersWorked }} of {{ b.chapterCount }}</span>
                    <span class="ch-net" role="cell"
                          [class.positive]="b.netWords > 0"
                          [class.negative]="b.netWords < 0">
                      {{ fmtCount(b.netWords, b.netWords >= 0 ? '+' : '') }}
                    </span>
                    <span class="bk-total" role="cell">{{ b.totalWords | number }}</span>
                  </div>
                </div>
              }
            </div>
          </div>
        }

        @if (rangeChapters().length) {
          <div class="chapter-section">
            <h3 class="chapter-section-title">By Chapter</h3>
            <p class="chapter-hint">Select a chapter to chart its words added and removed by day.</p>
            <div class="chapter-table" role="table" aria-label="Word counts by chapter">
              <div class="chapter-table-head" role="row">
                <span role="columnheader" aria-label="Cover"></span>
                <span role="columnheader">Chapter</span>
                <span role="columnheader">Added</span>
                <span role="columnheader">Deleted</span>
                <span role="columnheader">Net</span>
                <span role="columnheader">Last edited</span>
              </div>
              @for (ch of rangeChapters(); track ch.chapterId) {
                <div class="chapter-row chapter-row--clickable" role="row" tabindex="0"
                     [attr.aria-label]="ch.title + ': show words added and removed by day'"
                     (click)="openChapterHistory(ch)"
                     (keydown.enter)="openChapterHistory(ch)"
                     (keydown.space)="$event.preventDefault(); openChapterHistory(ch)">
                  <span class="ch-thumb" role="cell">
                    @if (ch.thumbnailUrl) {
                      <img [src]="ch.thumbnailUrl" [alt]="ch.title" class="ch-thumb-img" />
                    } @else {
                      <span class="ch-thumb-placeholder" aria-hidden="true">
                        <mat-icon>menu_book</mat-icon>
                      </span>
                    }
                  </span>
                  <span class="ch-title" role="cell" [title]="ch.title">
                    <a [routerLink]="['/chapters', ch.chapterId, 'edit']" class="ch-link"
                       (click)="$event.stopPropagation()" (keydown.enter)="$event.stopPropagation()">{{ ch.title }}</a>
                  </span>
                  <div class="ch-stats" role="presentation">
                    <span class="ch-added" role="cell">{{ fmtCount(ch.wordsAdded, '+') }}</span>
                    <span class="ch-deleted" role="cell">{{ fmtCount(ch.wordsDeleted, '−') }}</span>
                    <span class="ch-net" role="cell"
                          [class.positive]="ch.netWords > 0"
                          [class.negative]="ch.netWords < 0">
                      {{ fmtCount(ch.netWords, ch.netWords >= 0 ? '+' : '') }}
                    </span>
                    <span class="ch-date" role="cell"><time [attr.datetime]="ch.lastSaved" [title]="fullDate(ch.lastSaved)">{{ friendlyDate(ch.lastSaved) }}</time></span>
                  </div>
                </div>
              }
            </div>
          </div>
        }
      }
    </div>
  `,
  styles: [`
    :host.writing-stats-host {
      display: block;
      height: 100%;
      overflow-y: auto;
    }

    .stats-page {
      max-width: 860px;
      margin: 0 auto;
      padding: 24px 16px;
      box-sizing: border-box;
    }

    .page-header {
      display: flex;
      align-items: center;
      gap: 18px;
      margin: 0 0 24px;
    }

    .header-stack {
      flex: 1 1 auto;
      min-width: 0;
    }

    .page-title {
      margin: 0 0 16px;
      font-size: 1.5rem;
      font-weight: 500;
    }

    .header-stack .range-controls {
      margin-bottom: 0;
    }

    .profile-avatar {
      width: 96px;
      height: 96px;
      border-radius: 50%;
      object-fit: cover;
      border: 2px solid var(--mat-sys-outline-variant, #ddd);
      flex: none;
    }

    .profile-avatar-video {
      background: #000;
    }

    .profile-avatar-placeholder {
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--mat-sys-surface-variant, #e8e8e8);

      mat-icon {
        font-size: 44px;
        width: 44px;
        height: 44px;
        color: var(--mat-sys-on-surface-variant);
      }
    }

    /* ── Range row ──────────────────────────────────────── */

    .range-controls {
      position: relative;
      margin-bottom: 28px;
    }

    .scope-row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 8px;

      button {
        max-width: 100%;
      }

      button.active {
        background: var(--mat-sys-primary-container);
        color: var(--mat-sys-on-primary-container);
        border-color: var(--mat-sys-primary);
      }

      mat-icon {
        font-size: 18px;
        width: 18px;
        height: 18px;
        margin-right: 4px;
        vertical-align: middle;
      }

      .scope-caret {
        margin: 0 -4px 0 2px;
      }

      .scope-label {
        display: inline-block;
        max-width: 220px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        vertical-align: middle;
      }
    }

    .range-row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;

      button.active {
        background: var(--mat-sys-primary-container);
        color: var(--mat-sys-on-primary-container);
        border-color: var(--mat-sys-primary);
      }

      mat-icon {
        font-size: 18px;
        width: 18px;
        height: 18px;
        margin-right: 4px;
        vertical-align: middle;
      }
    }

    /* ── Date range picker popover ──────────────────────── */

    .rp-backdrop {
      position: fixed;
      inset: 0;
      z-index: 99;
    }

    .range-picker {
      position: absolute;
      top: calc(100% + 6px);
      left: 0;
      z-index: 100;
      background: var(--mat-sys-surface-container);
      border: 1px solid var(--mat-sys-outline-variant);
      border-radius: 16px;
      padding: 16px 20px 18px;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.18);

      @media (max-width: 600px) {
        left: 0;
        right: 0;
      }
    }

    .rp-header {
      display: flex;
      align-items: center;
      margin-bottom: 10px;
    }

    .rp-month-titles {
      flex: 1;
      display: flex;
      justify-content: space-around;
    }

    .rp-month-title {
      font-size: 0.9rem;
      font-weight: 600;
      color: var(--mat-sys-on-surface);
      text-align: center;
      width: 252px;
    }

    .rp-right-title {
      @media (max-width: 600px) { display: none; }
    }

    .rp-calendars {
      display: flex;
      gap: 24px;
      user-select: none;
    }

    .rp-right-calendar {
      @media (max-width: 600px) { display: none; }
    }

    .rp-weekdays {
      display: grid;
      grid-template-columns: repeat(7, 36px);
      margin-bottom: 2px;

      span {
        width: 36px;
        text-align: center;
        font-size: 0.68rem;
        font-weight: 600;
        color: var(--mat-sys-on-surface-variant);
        padding: 2px 0 6px;
      }
    }

    .rp-grid {
      display: grid;
      grid-template-columns: repeat(7, 36px);
    }

    /* Cell wrapper handles the range-band background */
    .rp-cell {
      width: 36px;
      height: 36px;
      display: flex;
      align-items: center;
      justify-content: center;

      &.rp-between {
        background: var(--mat-sys-primary-container);
      }
      &.rp-start-cell {
        background: linear-gradient(to right, transparent 50%, var(--mat-sys-primary-container) 50%);
      }
      &.rp-end-cell {
        background: linear-gradient(to left, transparent 50%, var(--mat-sys-primary-container) 50%);
      }
    }

    /* Day button renders the circle */
    .rp-btn {
      width: 34px;
      height: 34px;
      flex-shrink: 0;
      border: none;
      background: none;
      border-radius: 50%;
      cursor: pointer;
      font-size: 0.8rem;
      color: var(--mat-sys-on-surface);
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
      transition: background 100ms;
      line-height: 1;
      font-family: inherit;

      &:hover:not(:disabled) {
        background: var(--mat-sys-surface-container-highest);
      }

      &.rp-selected {
        background: var(--mat-sys-primary);
        color: var(--mat-sys-on-primary);
      }

      &.rp-today:not(.rp-selected)::after {
        content: '';
        position: absolute;
        bottom: 3px;
        left: 50%;
        transform: translateX(-50%);
        width: 4px;
        height: 4px;
        border-radius: 50%;
        background: var(--mat-sys-primary);
      }

      &.rp-disabled, &:disabled {
        color: var(--mat-sys-on-surface-variant);
        opacity: 0.35;
        cursor: default;
        pointer-events: none;
      }
    }

    .rp-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--mat-sys-outline-variant);
      gap: 16px;
      flex-wrap: wrap;
    }

    .rp-hint {
      font-size: 0.85rem;
      color: var(--mat-sys-on-surface-variant);
    }

    .rp-actions {
      display: flex;
      gap: 8px;
      margin-left: auto;
    }

    /* ── Skeleton / error ───────────────────────────────── */

    .stat-card.stat-card--skeleton,
    .chart-wrap.chart-wrap--skeleton {
      background: linear-gradient(
        100deg,
        var(--mat-sys-surface-variant, #e8e0f0) 30%,
        rgba(255, 255, 255, 0.5) 50%,
        var(--mat-sys-surface-variant, #e8e0f0) 70%
      );
      background-size: 200% 100%;
      animation: stats-skeleton-shimmer 1.4s ease-in-out infinite;
    }

    .stat-card--skeleton {
      min-height: 92px;
    }

    @keyframes stats-skeleton-shimmer {
      0% { background-position: 200% 0; }
      100% { background-position: -200% 0; }
    }

    .error-msg {
      color: var(--mat-sys-error);
      text-align: center;
      padding: 64px 0;
    }

    /* ── Stat cards ─────────────────────────────────────── */

    .stat-cards {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 12px;
      margin-bottom: 32px;

      @media (max-width: 640px) {
        grid-template-columns: repeat(2, 1fr);
      }
    }

    .stat-card {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      padding: 16px 12px;
      border-radius: 12px;
      background: var(--mat-sys-surface-container);

      mat-icon {
        font-size: 28px;
        width: 28px;
        height: 28px;
        color: var(--mat-sys-primary);
      }

      &.added mat-icon    { color: #4caf50; }
      &.deleted mat-icon  { color: #e57373; }
      &.net mat-icon      { color: var(--mat-sys-secondary); }
      &.streak mat-icon   { color: #ff9800; }
      &.best-day mat-icon { color: #fdd835; }
    }

    .stat-value {
      font-size: 1.75rem;
      font-weight: 600;
      color: var(--mat-sys-on-surface);
      line-height: 1;

      &.negative { color: #e57373; }
    }

    .stat-label {
      font-size: 0.75rem;
      color: var(--mat-sys-on-surface-variant);
      text-align: center;
    }

    .stat-delta {
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--mat-sys-on-surface-variant);
      text-align: center;

      &.up   { color: #2e7d32; }
      &.down { color: #c62828; }
    }

    .stat-delta-vs {
      font-weight: 400;
      color: var(--mat-sys-on-surface-variant);
    }

    .stat-sub {
      font-size: 0.72rem;
      color: var(--mat-sys-on-surface-variant);
      text-align: center;
    }

    .insight-cards {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
      margin: -20px 0 32px;

      @media (max-width: 640px) {
        grid-template-columns: 1fr;
      }

      .stat-card.pace mat-icon    { color: var(--mat-sys-primary); }
      .stat-card.rewrite mat-icon { color: var(--mat-sys-tertiary); }
      .stat-card.goal mat-icon    { color: #26a69a; }
    }

    .goal-of {
      font-size: 1rem;
      font-weight: 500;
      color: var(--mat-sys-on-surface-variant);
    }

    .goal-bar {
      width: 80%;
      height: 6px;
      border-radius: 3px;
      background: var(--mat-sys-surface-container-highest);
      overflow: hidden;
    }

    .goal-bar-fill {
      height: 100%;
      border-radius: 3px;
      background: var(--mat-sys-primary);
      transition: width 0.3s ease;

      &.done { background: #43a047; }
    }

    .goal-edit, .goal-set {
      margin-top: 2px;
      font-size: 0.75rem;

      mat-icon { font-size: 16px; width: 16px; height: 16px; }
    }

    .goal-form {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
    }

    .goal-label {
      font-size: 0.75rem;
      color: var(--mat-sys-on-surface-variant);
    }

    .goal-input {
      width: 120px;
      padding: 6px 8px;
      font-size: 1.1rem;
      text-align: center;
      border: 1px solid var(--mat-sys-outline);
      border-radius: 6px;
      background: var(--mat-sys-surface);
      color: var(--mat-sys-on-surface);

      &:focus-visible { outline: 2px solid var(--mat-sys-primary); outline-offset: 1px; }
    }

    .goal-actions { display: flex; gap: 4px; }

    /* ── When you write ─────────────────────────────────── */

    .when-summary {
      margin: 0 0 16px;
      font-size: 0.9rem;
      color: var(--mat-sys-on-surface);
    }

    .when-grid {
      display: grid;
      grid-template-columns: 2fr 1fr;
      gap: 32px;
      padding-bottom: 12px;

      @media (max-width: 640px) {
        grid-template-columns: 1fr;
        gap: 20px;
      }
    }

    .when-caption {
      display: block;
      margin-bottom: 6px;
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--mat-sys-on-surface-variant);
    }

    .bars {
      display: flex;
      align-items: flex-end;
      gap: 3px;
      height: 90px;
      border-bottom: 1px solid var(--mat-sys-outline-variant);
    }

    .bar-col {
      flex: 1;
      height: 100%;
      display: flex;
      align-items: flex-end;
    }

    .bar {
      width: 100%;
      border-radius: 3px 3px 0 0;
      background: color-mix(in srgb, var(--mat-sys-primary) 45%, transparent);

      &.peak { background: var(--mat-sys-primary); }
    }

    .bar-axis {
      display: flex;
      margin-top: 4px;
      font-size: 0.68rem;
      color: var(--mat-sys-on-surface-variant);

      span { flex: 1; }
    }

    .bar-axis-days span { text-align: center; }

    /* ── Chart ──────────────────────────────────────────── */

    .chart-section {
      background: var(--mat-sys-surface-container-low);
      border-radius: 12px;
      padding: 16px 20px 20px;
    }

    .chart-wrap {
      position: relative;
      height: 280px;
    }

    .chart-wrap--skeleton-standalone {
      height: 316px;
      border-radius: 12px;
    }

    .chapter-wrap--skeleton {
      margin-top: 24px;
      height: 240px;
      border-radius: 12px;
      background: linear-gradient(
        100deg,
        var(--mat-sys-surface-variant, #e8e0f0) 30%,
        rgba(255, 255, 255, 0.5) 50%,
        var(--mat-sys-surface-variant, #e8e0f0) 70%
      );
      background-size: 200% 100%;
      animation: stats-skeleton-shimmer 1.4s ease-in-out infinite;
    }

    .chart-hint {
      margin: 10px 0 0;
      text-align: center;
      font-size: 0.75rem;
      color: var(--mat-sys-on-surface-variant);
    }

    /* ── Day breakdown popover ──────────────────────────── */

    .db-backdrop {
      position: fixed;
      inset: 0;
      z-index: 20;
    }

    .db-popover {
      position: absolute;
      z-index: 21;
      width: 320px;
      max-width: calc(100% - 8px);
      max-height: 320px;
      overflow-y: auto;
      background: var(--mat-sys-surface-container-high);
      border: 1px solid var(--mat-sys-outline-variant);
      border-radius: 12px;
      padding: 10px 14px 12px;
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.28);
      transform: translate(-50%, calc(-100% - 12px));
      animation: db-pop 120ms ease-out;
    }

    .db-popover.below {
      transform: translate(-50%, 12px);
    }

    /* arrow */
    .db-popover::after {
      content: '';
      position: absolute;
      left: 50%;
      margin-left: -7px;
      border: 7px solid transparent;
      top: 100%;
      border-top-color: var(--mat-sys-surface-container-high);
    }

    .db-popover.below::after {
      top: auto;
      bottom: 100%;
      border-top-color: transparent;
      border-bottom-color: var(--mat-sys-surface-container-high);
    }

    @keyframes db-pop {
      from { opacity: 0; }
      to   { opacity: 1; }
    }

    .db-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }

    .db-close {
      flex: none;
      margin: -4px -6px 0 0;
    }

    .db-titles {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .db-title {
      margin: 0;
      font-size: 1rem;
      font-weight: 600;
      color: var(--mat-sys-on-surface);
    }

    .db-net {
      font-size: 0.85rem;
      font-weight: 500;
      color: #4caf50;
      font-variant-numeric: tabular-nums;

      &.negative { color: #e57373; }
    }

    .db-list {
      display: flex;
      flex-direction: column;
    }

    .db-row {
      display: grid;
      grid-template-columns: 30px minmax(0, 1fr) 48px 48px 48px;
      gap: 8px;
      align-items: center;
      padding: 7px 2px;
      font-size: 0.85rem;
      border-bottom: 1px solid var(--mat-sys-outline-variant);

      &:last-child { border-bottom: none; }
      &:hover { background: var(--mat-sys-surface-container); border-radius: 6px; }
    }

    .db-thumb {
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .db-thumb-img {
      width: 30px;
      height: 30px;
      border-radius: 4px;
      object-fit: cover;
      display: block;
    }

    .db-thumb-placeholder {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      border-radius: 4px;
      background: var(--mat-sys-surface-container);

      mat-icon {
        font-size: 16px;
        width: 16px;
        height: 16px;
        color: var(--mat-sys-on-surface-variant);
      }
    }

    .db-link {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
      color: var(--mat-sys-primary);
      text-decoration: none;

      &:hover { text-decoration: underline; }
    }

    .db-stats { display: contents; }

    .db-added, .db-deleted, .db-rownet {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }

    .db-added  { color: #4caf50; }
    .db-deleted { color: #e57373; }

    .db-rownet {
      font-weight: 600;
      color: var(--mat-sys-on-surface-variant);
      &.positive { color: #4caf50; }
      &.negative { color: #e57373; }
    }

    .db-empty {
      margin: 4px 0 0;
      font-size: 0.85rem;
      color: var(--mat-sys-on-surface-variant);
    }

    @media (max-width: 599px) {
      .db-row {
        grid-template-columns: 36px 1fr;
        grid-template-areas: "thumb title" "thumb stats";
        gap: 4px 10px;
        align-items: start;
      }

      .db-thumb { grid-area: thumb; align-self: center; }
      .db-link { grid-area: title; align-self: end; }

      .db-stats {
        display: flex;
        grid-area: stats;
        gap: 14px;
      }

      .db-added, .db-deleted, .db-rownet { text-align: left; }
    }

    /* ── Chapter breakdown ──────────────────────────────── */

    .chapter-section {
      margin-top: 24px;
      background: var(--mat-sys-surface-container-low);
      border-radius: 12px;
      padding: 16px 20px 8px;
    }

    .chapter-section-title {
      margin: 0 0 14px;
      font-size: 0.9rem;
      font-weight: 500;
      color: var(--mat-sys-on-surface-variant);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .chapter-table {
      display: flex;
      flex-direction: column;
    }

    .chapter-table-head,
    .chapter-row {
      display: grid;
      grid-template-columns: 44px 1fr 80px 80px 80px 112px;
      gap: 8px;
      align-items: center;
      padding: 8px 4px;
      font-size: 0.85rem;
    }

    .ch-stats {
      display: contents;
    }

    @media (max-width: 599px) {
      .chapter-table-head { display: none; }

      .chapter-row {
        display: grid;
        grid-template-columns: 44px 1fr;
        grid-template-areas: "thumb title" "thumb stats";
        gap: 2px 10px;
        padding: 10px 4px;
        align-items: start;
      }

      .ch-thumb { grid-area: thumb; align-self: center; }

      .ch-title {
        grid-area: title;
        align-self: end;
        white-space: normal;
        overflow: visible;
        text-overflow: unset;
      }

      .ch-stats {
        display: flex;
        grid-area: stats;
        gap: 0;
        align-self: start;
        padding-bottom: 2px;
      }

      .ch-added, .ch-deleted, .ch-net {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: 2px;
      }

      .ch-added::before  { content: 'Added'; }
      .ch-deleted::before { content: 'Deleted'; }
      .ch-net::before    { content: 'Net'; }

      .ch-added::before, .ch-deleted::before, .ch-net::before {
        font-size: 0.65rem;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--mat-sys-on-surface-variant);
      }

      .ch-date { display: none; }
    }

    .chapter-table-head {
      font-size: 0.75rem;
      font-weight: 600;
      color: var(--mat-sys-on-surface-variant);
      text-transform: uppercase;
      letter-spacing: 0.04em;
      border-bottom: 1px solid var(--mat-sys-outline-variant);
      padding-bottom: 6px;
      margin-bottom: 2px;

      span:nth-child(n+3) { text-align: right; }
      span { white-space: nowrap; }
    }

    .ch-thumb {
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .ch-thumb-img {
      width: 36px;
      height: 36px;
      border-radius: 4px;
      object-fit: cover;
      display: block;
    }

    .ch-thumb-placeholder {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 36px;
      height: 36px;
      border-radius: 4px;
      background: var(--mat-sys-surface-container);

      mat-icon {
        font-size: 18px;
        width: 18px;
        height: 18px;
        color: var(--mat-sys-on-surface-variant);
      }
    }

    .chapter-row {
      border-bottom: 1px solid var(--mat-sys-outline-variant);
      color: var(--mat-sys-on-surface);

      &:last-child { border-bottom: none; }
      &:hover { background: var(--mat-sys-surface-container); border-radius: 6px; }
    }

    .chapter-row--clickable {
      cursor: pointer;

      &:focus-visible {
        outline: 2px solid var(--mat-sys-primary);
        outline-offset: -2px;
        border-radius: 6px;
      }
    }

    .chapter-hint {
      margin: -4px 0 8px;
      font-size: 0.75rem;
      color: var(--mat-sys-on-surface-variant);
    }

    .ch-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }

    .ch-link {
      color: var(--mat-sys-primary);
      text-decoration: none;

      &:hover { text-decoration: underline; }
    }

    .book-table-head,
    .book-row {
      grid-template-columns: 44px 1fr 100px 80px 112px;
    }

    .bk-chapters, .bk-total {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }

    .bk-chapters { color: var(--mat-sys-on-surface-variant); }

    @media (max-width: 599px) {
      .book-row {
        grid-template-columns: 44px 1fr;
      }

      .bk-chapters, .bk-total {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: 2px;
      }

      .book-row .ch-net {
        flex: 1;
      }

      .bk-chapters::before { content: 'Chapters'; }
      .bk-total::before    { content: 'Total'; }

      .bk-chapters::before, .bk-total::before {
        font-size: 0.65rem;
        color: var(--mat-sys-on-surface-variant);
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
    }

    .ch-added, .ch-deleted, .ch-net, .ch-date {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }

    .ch-added  { color: #4caf50; }
    .ch-deleted { color: #e57373; }

    .ch-net {
      font-weight: 600;
      color: var(--mat-sys-on-surface-variant);
      &.positive { color: #4caf50; }
      &.negative { color: #e57373; }
    }

    .ch-date {
      color: var(--mat-sys-on-surface-variant);
      font-size: 0.78rem;
    }
  `],
})
export class WritingStatsComponent implements OnInit, AfterViewInit, OnDestroy {
  private http = inject(HttpClient);
  private header = inject(HeaderService);
  private zone = inject(NgZone);
  readonly userSettings = inject(UserSettingsService);
  private seriesService = inject(SeriesService);
  private bookService = inject(BookService);

  @ViewChild('chartCanvas') private chartCanvas!: ElementRef<HTMLCanvasElement>;

  readonly weekdays = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

  private readonly _today = new Date();
  readonly todayStr = localDateStr(this._today);
  readonly minDateStr = (() => {
    const d = new Date(this._today);
    d.setDate(d.getDate() - 365);
    return localDateStr(d);
  })();

  // ── Main state ───────────────────────────────────────────
  loading = signal(true);
  readonly skeletonCards = [0, 1, 2, 3, 4];
  errorMsg = signal<string | null>(null);
  allData = signal<StatsResponse | null>(null);
  activeMode = signal<'30' | '90' | 'custom'>('30');
  customStart = signal<string | null>(null);
  customEnd = signal<string | null>(null);
  selectedDay = signal<DayBreakdown | null>(null);
  private viewReady = signal(false);

  // ── Series / book filter (remembered between visits) ────
  filter = signal<StatsFilter>(loadStatsFilter());
  seriesList = signal<Series[]>([]);
  bookList = signal<Book[]>([]);
  listsLoaded = signal(false);
  menuBooks = computed(() => {
    const seriesId = this.filter().seriesId;
    return seriesId ? this.bookList().filter(b => b.seriesId === seriesId) : this.bookList();
  });
  seriesLabel = computed(() => {
    const id = this.filter().seriesId;
    return id ? (this.seriesList().find(s => s.id === id)?.title || 'Untitled Series') : 'All series';
  });
  bookLabel = computed(() => {
    const id = this.filter().bookId;
    return id ? (this.bookList().find(b => b.id === id)?.title || 'Untitled Book') : 'All books';
  });
  private dataSub?: Subscription;

  // ── Picker state ─────────────────────────────────────────
  showPicker = signal(false);
  // Start showing previous month on left, current month on right
  pickerYear = signal(this._today.getMonth() === 0 ? this._today.getFullYear() - 1 : this._today.getFullYear());
  pickerMonth = signal(this._today.getMonth() === 0 ? 11 : this._today.getMonth() - 1);
  pendingStart = signal<string | null>(null);
  pendingEnd = signal<string | null>(null);
  hoverDate = signal<string | null>(null);

  // ── Computed ─────────────────────────────────────────────
  filteredDaily = computed(() => {
    const data = this.allData();
    if (!data) return [];
    const mode = this.activeMode();
    if (mode === 'custom') {
      const s = this.customStart();
      const e = this.customEnd();
      if (!s || !e) return [];
      return data.daily.filter(d => d.date >= s && d.date <= e);
    }
    const cutoff = new Date(this._today);
    cutoff.setDate(cutoff.getDate() - parseInt(mode));
    const cutoffStr = localDateStr(cutoff);
    return data.daily.filter(d => d.date >= cutoffStr);
  });

  readonly formatBestDayDate = formatBestDayDate;

  summary = computed(() => {
    const daily = this.filteredDaily();
    const totalAdded   = daily.reduce((s, d) => s + d.wordsAdded, 0);
    const totalDeleted = daily.reduce((s, d) => s + d.wordsDeleted, 0);
    const bestEntry = daily.reduce<DailyStats | null>((best, d) => {
      const net = d.wordsAdded - d.wordsDeleted;
      return net > 0 && (best === null || net > (best.wordsAdded - best.wordsDeleted)) ? d : best;
    }, null);
    return {
      totalAdded,
      totalDeleted,
      net: totalAdded - totalDeleted,
      activeDays: daily.filter(d => d.wordsAdded > 0 || d.wordsDeleted > 0).length,
      bestDay: bestEntry ? { date: bestEntry.date, words: bestEntry.wordsAdded - bestEntry.wordsDeleted } : null,
    };
  });

  pickerLeftLabel = computed(() =>
    new Date(this.pickerYear(), this.pickerMonth(), 1)
      .toLocaleString('default', { month: 'long', year: 'numeric' })
  );

  pickerRightLabel = computed(() => {
    let m = this.pickerMonth() + 1;
    let y = this.pickerYear();
    if (m > 11) { m = 0; y++; }
    return new Date(y, m, 1).toLocaleString('default', { month: 'long', year: 'numeric' });
  });

  leftMonthDays  = computed(() => this.buildMonthDays(this.pickerYear(), this.pickerMonth()));
  rightMonthDays = computed(() => {
    let m = this.pickerMonth() + 1;
    let y = this.pickerYear();
    if (m > 11) { m = 0; y++; }
    return this.buildMonthDays(y, m);
  });

  canGoPrev = computed(() => {
    const minDate = new Date(this._today);
    minDate.setDate(minDate.getDate() - 365);
    return !(this.pickerYear() === minDate.getFullYear() && this.pickerMonth() === minDate.getMonth());
  });

  canGoNext = computed(() => {
    let rm = this.pickerMonth() + 1;
    let ry = this.pickerYear();
    if (rm > 11) { rm = 0; ry++; }
    return !(ry === this._today.getFullYear() && rm === this._today.getMonth());
  });

  customRangeLabel = computed(() => {
    const s = this.customStart();
    const e = this.customEnd();
    return s && e ? `${this.fmtDate(s)} – ${this.fmtDate(e)}` : 'Custom range';
  });

  selectionHint = computed(() => {
    const s = this.pendingStart();
    const e = this.pendingEnd();
    if (!s) return 'Select start date';
    if (!e) return 'Select end date';
    return `${this.fmtDate(s)} – ${this.fmtDate(e)}`;
  });

  chartGranularity = computed(() => {
    if (this.activeMode() !== 'custom') return 'day';
    const s = this.customStart();
    const e = this.customEnd();
    if (!s || !e) return 'day';
    return this.daysBetween(s, e) > 90 ? 'month' : 'day';
  });

  /** First and last day of the selected range, or null while a custom range is unset. */
  rangeBounds = computed<[string, string] | null>(() => {
    const mode = this.activeMode();
    if (mode === 'custom') {
      const s = this.customStart();
      const e = this.customEnd();
      return s && e ? [s, e] : null;
    }
    const cutoff = new Date(this._today);
    cutoff.setDate(cutoff.getDate() - parseInt(mode));
    return [localDateStr(cutoff), this.todayStr];
  });

  periodLabel = computed(() => {
    const mode = this.activeMode();
    return mode === 'custom' ? 'period' : `${mode} days`;
  });

  /** Percent change of each total against the period just before; null when that period isn't loaded. */
  comparison = computed(() => {
    const data = this.allData();
    const range = this.rangeBounds();
    if (!data || !range) return null;
    const [ps, pe] = previousRange(range[0], range[1]);
    if (ps < this.minDateStr) return null;
    const cur = this.summary();
    const prev = totals(inRange(data.daily, ps, pe));
    return {
      added: pctChange(cur.totalAdded, prev.added),
      deleted: pctChange(cur.totalDeleted, prev.deleted),
      net: pctChange(cur.net, prev.net),
    };
  });

  paceStats = computed(() => pace(this.filteredDaily()));

  rewrite = computed(() => rewriteRatio(this.summary().totalAdded, this.summary().totalDeleted));

  rewriteHint = computed(() => {
    const r = this.rewrite();
    if (r === null) return 'Nothing written yet';
    if (r >= 75) return 'Mostly revising';
    if (r >= 25) return 'Drafting and revising';
    return 'Mostly new words';
  });

  readonly maxGoal = MAX_DAILY_WORD_GOAL;
  editingGoal = signal(false);
  readonly goalControl = new FormControl<number | null>(null, [
    Validators.required, Validators.min(0), Validators.max(MAX_DAILY_WORD_GOAL), Validators.pattern(/^\d+$/),
  ]);

  goal = computed(() => {
    const range = this.rangeBounds();
    if (!range) return null;
    return goalProgress(this.allData()?.daily ?? [], this.userSettings.dailyWordGoal(), range[0], range[1], this.todayStr);
  });

  readonly weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  hours = computed(() => hourTotals(this.filteredDaily()));
  weekdays7 = computed(() => weekdayTotals(this.filteredDaily()));
  peakHour = computed(() => peakIndex(this.hours()));
  peakWeekday = computed(() => peakIndex(this.weekdays7()));
  peakHourLabel = computed(() => {
    const h = this.peakHour();
    return h === null ? '' : hourRangeLabel(h);
  });

  rangeChapters = computed(() => chaptersInRange(this.filteredDaily(), this.allData()?.byChapter ?? []));
  rangeBooks = computed(() => booksInRange(this.rangeChapters(), this.allData()?.books ?? []));

  private dialog = inject(MatDialog);

  /** Opens a chart of one chapter's words added and removed per day, starting on the selected range. */
  openChapterHistory(ch: ChapterStats): void {
    const mode = this.activeMode();
    const range = this.rangeBounds();
    const data: ChapterHistoryData = {
      chapterId: ch.chapterId,
      title: ch.title,
      today: this.todayStr,
      range: mode === 'custom' ? (range ? 'custom' : '30') : mode,
      custom: mode === 'custom' && range ? range : undefined,
    };
    this.dialog.open(ChapterHistoryDialog, { data, width: '720px', maxWidth: '95vw' });
  }

  private chart?: Chart;
  private chartBuckets: PeriodBucket[] = [];

  constructor() {
    effect(() => {
      const ready = this.viewReady();
      const _data = this.filteredDaily();
      if (ready && !this.loading()) {
        setTimeout(() => this.renderChart(), 0);
      }
    });
  }

  ngOnInit(): void {
    this.header.set([{ label: 'Writing Stats' }]);
  }

  ngAfterViewInit(): void {
    this.viewReady.set(true);
    this.loadFilterLists();
  }

  ngOnDestroy(): void {
    this.dataSub?.unsubscribe();
    this.chart?.destroy();
    this.header.clear();
  }

  // ── Range controls ───────────────────────────────────────

  setPreset(days: 30 | 90): void {
    this.showPicker.set(false);
    this.selectedDay.set(null);
    this.activeMode.set(String(days) as '30' | '90');
  }

  openPicker(): void {
    const s = this.customStart();
    const e = this.customEnd();
    if (s && e) {
      this.pendingStart.set(s);
      this.pendingEnd.set(e);
      // Navigate left calendar to the start month
      const parts = s.split('-').map(Number);
      this.pickerYear.set(parts[0]);
      this.pickerMonth.set(parts[1] - 1);
    } else {
      this.pendingStart.set(null);
      this.pendingEnd.set(null);
    }
    this.hoverDate.set(null);
    this.showPicker.set(true);
  }

  cancelPicker(): void {
    this.showPicker.set(false);
  }

  applyPicker(): void {
    const s = this.pendingStart();
    const e = this.pendingEnd();
    if (!s || !e) return;
    const [start, end] = s <= e ? [s, e] : [e, s];
    this.selectedDay.set(null);
    this.customStart.set(start);
    this.customEnd.set(end);
    this.activeMode.set('custom');
    this.showPicker.set(false);
  }

  pickerPrevMonth(): void {
    let m = this.pickerMonth() - 1;
    let y = this.pickerYear();
    if (m < 0) { m = 11; y--; }
    this.pickerMonth.set(m);
    this.pickerYear.set(y);
  }

  pickerNextMonth(): void {
    let m = this.pickerMonth() + 1;
    let y = this.pickerYear();
    if (m > 11) { m = 0; y++; }
    this.pickerMonth.set(m);
    this.pickerYear.set(y);
  }

  onDayClick(date: string): void {
    const s = this.pendingStart();
    const e = this.pendingEnd();
    if (!s || (s && e)) {
      this.pendingStart.set(date);
      this.pendingEnd.set(null);
    } else {
      this.pendingEnd.set(date);
    }
  }

  // ── Day cell helpers (read signals → tracked by Angular) ─

  isSelected(date: string): boolean {
    const [rs, re] = this.effectiveRange();
    return date === rs || date === re;
  }

  cellClass(date: string): string {
    const [rs, re] = this.effectiveRange();
    if (!rs || !re) return 'rp-cell';
    if (date === rs && date !== re) return 'rp-cell rp-start-cell';
    if (date === re && date !== rs) return 'rp-cell rp-end-cell';
    if (date > rs && date < re) return 'rp-cell rp-between';
    return 'rp-cell';
  }

  btnClass(date: string, disabled: boolean): string {
    const [rs, re] = this.effectiveRange();
    const selected = date === rs || date === re;
    const today = date === this.todayStr;
    return [
      'rp-btn',
      selected ? 'rp-selected' : '',
      today    ? 'rp-today'    : '',
      disabled ? 'rp-disabled' : '',
    ].filter(Boolean).join(' ');
  }

  // ── Formatters ───────────────────────────────────────────

  deltaText(pct: number | null): string {
    if (pct === null) return 'New';
    if (pct === 0) return '±0%';
    return `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`;
  }

  deltaClass(pct: number | null): string {
    if (pct === null || pct === 0) return 'stat-delta';
    return pct > 0 ? 'stat-delta up' : 'stat-delta down';
  }

  friendlyDate(ds: string): string {
    return friendlyDate(ds, this.todayStr);
  }

  fullDate(ds: string): string {
    return fullDate(ds);
  }

  hourLabelFor(h: number): string {
    return hourLabel(h);
  }

  /** Bar height as a percent of the largest value, with a sliver for any nonzero value. */
  barPct(n: number, values: number[]): number {
    const max = Math.max(...values);
    if (!max || n <= 0) return 0;
    return Math.max(4, Math.round((n / max) * 100));
  }

  startEditGoal(): void {
    this.goalControl.setValue(this.userSettings.dailyWordGoal() || 500);
    this.editingGoal.set(true);
    setTimeout(() => document.getElementById('goal-input')?.focus(), 0);
  }

  saveGoal(event: Event): void {
    event.preventDefault();
    if (this.goalControl.invalid) return;
    this.userSettings.setDailyWordGoal(Number(this.goalControl.value));
    this.editingGoal.set(false);
  }

  fmtCount(n: number, prefix = ''): string {
    return n === 0 ? '—' : `${prefix}${n.toLocaleString()}`;
  }

  /** Rewrites a stored upload URL to the same-origin image proxy. */
  proxyUrl(url: string): string {
    const filename = url.split('/').pop();
    return filename ? `/api/image/${filename}` : url;
  }

  /**
   * Muted autoplay can fail to fire when the `src` is bound asynchronously (the
   * browser's initial autoplay attempt runs before the source is set). Once the
   * media has loaded, explicitly start playback to guarantee it plays.
   */
  onAvatarVideoReady(event: Event): void {
    const video = event.target as HTMLVideoElement;
    if (video.paused) void video.play().catch(() => {});
  }

  /** Profile-video avatars pause for 10s between loops rather than looping continuously. */
  onAvatarVideoEnded(event: Event): void {
    const video = event.target as HTMLVideoElement;
    setTimeout(() => {
      if (video.isConnected) void video.play().catch(() => {});
    }, 10_000);
  }

  private fmtDate(ds: string): string {
    const [y, m, d] = ds.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('default', { month: 'short', day: 'numeric' });
  }

  // ── Picker internals ─────────────────────────────────────

  private effectiveRange(): [string | null, string | null] {
    const s = this.pendingStart();
    const e = this.pendingEnd();
    const h = this.hoverDate();
    if (!s) return [null, null];
    const end = e ?? h;
    if (!end) return [s, null];
    return s <= end ? [s, end] : [end, s];
  }

  private buildMonthDays(year: number, month: number): CalDay[] {
    const firstWeekday = new Date(year, month, 1).getDay();
    const lastDate = new Date(year, month + 1, 0).getDate();
    const days: CalDay[] = [];
    for (let i = 0; i < firstWeekday; i++) {
      days.push({ date: '', n: 0, disabled: true, pad: true });
    }
    for (let d = 1; d <= lastDate; d++) {
      const ds = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      days.push({
        date: ds,
        n: d,
        disabled: ds > this.todayStr || ds < this.minDateStr,
        pad: false,
      });
    }
    return days;
  }

  // ── Data loading ─────────────────────────────────────────

  /** Loads the series and books for the filter menus, then the stats for the remembered filter. */
  private loadFilterLists(): void {
    forkJoin({
      series: this.seriesService.getAll().pipe(catchError(() => of(null))),
      books: this.bookService.getAll().pipe(catchError(() => of(null))),
    }).subscribe(({ series, books }) => {
      if (series && books) {
        this.seriesList.set([...series].sort((a, b) => (a.title ?? '').localeCompare(b.title ?? '')));
        this.bookList.set(sortBooks(books));
        this.listsLoaded.set(true);
        this.applyFilter(validateStatsFilter(this.filter(), series, books));
      } else {
        // Without the lists a remembered filter can't be resolved; show everything.
        this.filter.set({ seriesId: null, bookId: null });
        this.loadData();
      }
    });
  }

  setSeries(seriesId: string | null): void {
    if (seriesId === this.filter().seriesId && !this.filter().bookId) return;
    this.applyFilter({ seriesId, bookId: null });
  }

  setBook(bookId: string | null): void {
    if (bookId === this.filter().bookId) return;
    const book = bookId ? this.bookList().find(b => b.id === bookId) : undefined;
    this.applyFilter({ seriesId: book ? book.seriesId ?? null : this.filter().seriesId, bookId: book ? book.id : null });
  }

  private applyFilter(filter: StatsFilter): void {
    this.filter.set(filter);
    saveStatsFilter(filter);
    this.selectedDay.set(null);
    this.loadData();
  }

  private loadData(): void {
    const bookIds = filterBookIds(this.filter(), this.bookList());
    const bookParam = bookIds ? `&bookIds=${encodeURIComponent(bookIds.join(','))}` : '';
    this.loading.set(true);
    this.errorMsg.set(null);
    this.dataSub?.unsubscribe();
    this.dataSub = this.http.get<StatsResponse>(`/api/user-stats/writing?days=365&tz=${encodeURIComponent(localTz)}${bookParam}`).subscribe({
      next: (data) => {
        this.allData.set(data);
        this.loading.set(false);
      },
      error: () => {
        this.errorMsg.set('Failed to load writing stats. Please try again.');
        this.loading.set(false);
      },
    });
  }

  // ── Chart ────────────────────────────────────────────────

  private getChartBuckets(): PeriodBucket[] {
    const mode = this.activeMode();
    const daily = this.filteredDaily();
    const netMap = new Map(daily.map(d => [d.date, d.wordsAdded - d.wordsDeleted]));

    if (mode === 'custom') {
      const start = this.customStart()!;
      const end   = this.customEnd()!;
      const span  = this.daysBetween(start, end);

      if (span > 90) {
        return this.monthlyBuckets(daily, start, end);
      }

      // Daily buckets for the exact selected range
      const buckets: PeriodBucket[] = [];
      const cur = new Date(start + 'T00:00:00');
      const endDate = new Date(end + 'T00:00:00');
      while (cur <= endDate) {
        const ds = localDateStr(cur);
        buckets.push({ label: ds.slice(5).replace('-', '/'), net: netMap.get(ds) ?? 0, dates: [ds] });
        cur.setDate(cur.getDate() + 1);
      }
      return buckets;
    }

    // Preset: zero-filled daily window
    const days = parseInt(mode) as 30 | 90;
    const buckets: PeriodBucket[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(this._today);
      d.setDate(d.getDate() - i);
      const ds = localDateStr(d);
      buckets.push({ label: ds.slice(5).replace('-', '/'), net: netMap.get(ds) ?? 0, dates: [ds] });
    }
    return buckets;
  }

  private monthlyBuckets(daily: DailyStats[], start: string, end: string): PeriodBucket[] {
    const monthMap = new Map<string, number>();
    const monthDates = new Map<string, string[]>();
    for (const d of daily) {
      const key = d.date.slice(0, 7);
      monthMap.set(key, (monthMap.get(key) ?? 0) + (d.wordsAdded - d.wordsDeleted));
      if (!monthDates.has(key)) monthDates.set(key, []);
      monthDates.get(key)!.push(d.date);
    }
    const [sy, sm] = start.split('-').map(Number);
    const [ey, em] = end.split('-').map(Number);
    const buckets: PeriodBucket[] = [];
    let y = sy, m = sm;
    while (y < ey || (y === ey && m <= em)) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      buckets.push({
        label: new Date(y, m - 1, 1).toLocaleString('default', { month: 'short' }) + ' \'' + String(y).slice(2),
        net: monthMap.get(key) ?? 0,
        dates: monthDates.get(key) ?? [],
      });
      m++;
      if (m > 12) { m = 1; y++; }
    }
    return buckets;
  }

  // ── Day/period breakdown ─────────────────────────────────

  // Approx popover width — used to keep it inside the chart on the x-axis
  private readonly POPOVER_W = 320;

  private selectBucket(idx: number, barX: number, barY: number, wrapW: number): void {
    const bucket = this.chartBuckets[idx];
    if (!bucket) { this.selectedDay.set(null); return; }

    const dayByDate = new Map(this.filteredDaily().map(d => [d.date, d]));
    const agg = new Map<string, ChapterDayStat>();
    for (const date of bucket.dates) {
      const day = dayByDate.get(date);
      if (!day) continue;
      for (const c of day.chapters) {
        const existing = agg.get(c.chapterId);
        if (existing) {
          existing.wordsAdded += c.wordsAdded;
          existing.wordsDeleted += c.wordsDeleted;
          existing.netWords = existing.wordsAdded - existing.wordsDeleted;
        } else {
          agg.set(c.chapterId, { ...c });
        }
      }
    }
    const chapters = [...agg.values()]
      .sort((a, b) => (b.wordsAdded + b.wordsDeleted) - (a.wordsAdded + a.wordsDeleted));
    const net = chapters.reduce((s, c) => s + c.netWords, 0);

    // Anchor the popover above the bar by default; flip below if the bar is
    // near the top of the chart. Clamp x so the popover stays inside the chart.
    const half = Math.min(this.POPOVER_W, wrapW - 8) / 2;
    const x = Math.max(half + 4, Math.min(wrapW - half - 4, barX));
    const below = barY < 180;

    this.selectedDay.set({ title: this.bucketTitle(bucket), net, chapters, x, y: barY, below });
  }

  private bucketTitle(bucket: PeriodBucket): string {
    if (this.chartGranularity() === 'day' && bucket.dates.length === 1) {
      const [y, m, d] = bucket.dates[0].split('-').map(Number);
      return new Date(y, m - 1, d).toLocaleDateString(undefined, {
        weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
      });
    }
    return bucket.label;
  }

  private daysBetween(start: string, end: string): number {
    return Math.round(
      (new Date(end + 'T00:00:00').getTime() - new Date(start + 'T00:00:00').getTime()) / 86400000
    );
  }

  private resolveColor(cssVar: string, fallback: string): string {
    const el = document.createElement('div');
    el.style.cssText = `color:var(${cssVar});position:absolute;visibility:hidden`;
    document.body.appendChild(el);
    const resolved = getComputedStyle(el).color;
    document.body.removeChild(el);
    return resolved || fallback;
  }

  private renderChart(): void {
    const canvas = this.chartCanvas?.nativeElement;
    if (!canvas) return;
    this.chart?.destroy();

    const buckets = this.getChartBuckets();
    this.chartBuckets = buckets;
    const onSurfaceVariant = this.resolveColor('--mat-sys-on-surface-variant', 'rgba(128,128,128,0.9)');
    const outlineVariant   = this.resolveColor('--mat-sys-outline-variant', 'rgba(128,128,128,0.25)');

    this.chart = new Chart(canvas, {
      type: 'bar',
      data: {
        labels: buckets.map(b => b.label),
        datasets: [{
          label: 'Net words',
          data: buckets.map(b => b.net),
          backgroundColor: buckets.map(b => b.net >= 0 ? 'rgba(79,177,128,0.8)' : 'rgba(229,115,115,0.8)'),
          borderColor:     buckets.map(b => b.net >= 0 ? 'rgba(79,177,128,1)'   : 'rgba(229,115,115,1)'),
          borderWidth: 1,
          borderRadius: 3,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        onClick: (_evt, elements, chart) => {
          if (!elements.length) return;
          const { index, element } = elements[0];
          const barX = element.x;
          const barY = element.y;
          const wrapW = chart.width;
          this.zone.run(() => this.selectBucket(index, barX, barY, wrapW));
        },
        onHover: (evt, elements) => {
          const target = evt.native?.target as HTMLElement | undefined;
          if (target) target.style.cursor = elements.length ? 'pointer' : 'default';
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: ctx => {
                const v = ctx.parsed.y as number;
                return `${v >= 0 ? '+' : ''}${v.toLocaleString()} words`;
              },
            },
          },
        },
        scales: {
          x: {
            ticks: {
              color: onSurfaceVariant,
              maxRotation: 45,
              autoSkip: true,
              maxTicksLimit: Math.min(buckets.length, 15),
            },
            grid: { color: outlineVariant },
          },
          y: {
            beginAtZero: true,
            ticks: {
              color: onSurfaceVariant,
              callback: (v) => Number(v).toLocaleString(),
            },
            grid: { color: outlineVariant },
          },
        },
      },
    });
  }
}
