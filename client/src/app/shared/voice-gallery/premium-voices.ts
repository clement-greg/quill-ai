import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, OnDestroy, OnInit, output, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatChipsModule } from '@angular/material/chips';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { PremiumLibraryVoice, PremiumSpeechClient, PremiumVoice } from '@app/core/read-aloud/premium-speech-client';
import { ReadAloudService } from '@app/core/read-aloud/read-aloud.service';
import {
  DEFAULT_PREMIUM_FILTER, filterPremium, PREMIUM_LANGUAGES, PREMIUM_SORTS, PREMIUM_USE_CASES, PremiumFilter, premiumMeta, useCaseLabel,
} from './premium-filter';
import { PREVIEW_AUDIO } from './voice-gallery';

const SEARCH_DELAY_MS = 400;

/** Browse, preview and pick premium (ElevenLabs) voices: the account's own, then
 *  ElevenLabs' library, filtered together. Same modes as VoiceGalleryComponent. */
@Component({
  selector: 'app-premium-voices',
  imports: [
    NgTemplateOutlet, MatButtonModule, MatButtonToggleModule, MatChipsModule, MatFormFieldModule, MatIconModule, MatInputModule,
    MatSelectModule,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './premium-voices.html',
  styleUrls: ['./voice-gallery.scss', './premium-voices.scss'],
})
export class PremiumVoicesComponent implements OnInit, OnDestroy {
  readonly ra = inject(ReadAloudService);
  private readonly client = inject(PremiumSpeechClient);
  private readonly audio = inject(PREVIEW_AUDIO)();

  readonly mode = input<'reader' | 'pick'>('reader');
  /** The voice shown as selected in "pick" mode. */
  readonly selectedId = input<string | null>(null);
  readonly picked = output<{ id: string }>();
  readonly currentId = computed(() => this.mode() === 'pick' ? this.selectedId() : this.ra.voiceId());

  readonly languages = PREMIUM_LANGUAGES;
  readonly useCases = PREMIUM_USE_CASES;
  readonly sorts = PREMIUM_SORTS;
  readonly meta = premiumMeta;
  readonly useCaseLabel = useCaseLabel;

  readonly filter = signal<PremiumFilter>(DEFAULT_PREMIUM_FILTER);
  readonly sort = signal(PREMIUM_SORTS[0]!.value);
  readonly filtered = computed(() => {
    const f = this.filter();
    return (Object.keys(f) as (keyof PremiumFilter)[]).some(k => f[k] !== DEFAULT_PREMIUM_FILTER[k]);
  });
  readonly mine = computed(() => filterPremium(this.ra.premiumVoices(), this.filter()));

  private readonly found = signal<PremiumLibraryVoice[]>([]);
  /** Library results that aren't on the account already. */
  readonly library = computed(() => {
    const own = new Set(this.ra.premiumVoices().map(v => v.id));
    return this.found().filter(v => !own.has(v.id));
  });
  readonly hasMore = signal(false);
  readonly searching = signal(false);
  readonly error = signal<string | null>(null);
  /** The library voice being added to the account. */
  readonly adding = signal<string | null>(null);
  readonly previewing = signal<string | null>(null);

  private page = 0;
  private request = 0;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  ngOnInit(): void {
    void this.ra.loadVoices();
    this.audio.onended = () => this.previewing.set(null);
    void this.searchLibrary();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.stopPreview();
  }

  setSearch(search: string): void {
    this.filter.update(f => ({ ...f, search }));
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => void this.searchLibrary(), SEARCH_DELAY_MS);
  }

  update(change: Partial<PremiumFilter>): void {
    this.filter.update(f => ({ ...f, ...change }));
    void this.searchLibrary();
  }

  toggleUseCase(value: string): void {
    this.update({ useCase: this.filter().useCase === value ? '' : value });
  }

  setSort(value: string): void {
    this.sort.set(value);
    void this.searchLibrary();
  }

  clearFilters(): void {
    this.filter.set(DEFAULT_PREMIUM_FILTER);
    void this.searchLibrary();
  }

  async searchLibrary(more = false): Promise<void> {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    const request = ++this.request;
    const page = more ? this.page + 1 : 0;
    const f = this.filter();
    this.searching.set(true);
    this.error.set(null);
    if (!more) { this.found.set([]); this.hasMore.set(false); }
    try {
      const result = await this.client.searchLibrary({
        search: f.search.trim(), language: f.language, gender: f.gender, age: f.age, category: f.category,
        use_cases: f.useCase, sort: this.sort(), page,
      });
      if (request !== this.request) return;
      this.page = page;
      this.found.update(voices => {
        const seen = new Set(voices.map(v => v.id));
        return [...voices, ...result.voices.filter(v => !seen.has(v.id))];
      });
      this.hasMore.set(result.hasMore);
    } catch (err) {
      if (request === this.request) this.error.set(message(err));
    } finally {
      if (request === this.request) this.searching.set(false);
    }
  }

  choose(id: string): void {
    if (this.mode() === 'pick') this.picked.emit({ id });
    else this.ra.setVoice(id);
  }

  /** Adds a library voice to the ElevenLabs account, then picks it. */
  async addAndUse(voice: PremiumLibraryVoice): Promise<void> {
    if (this.adding()) return;
    this.adding.set(voice.id);
    this.error.set(null);
    try {
      const id = await this.client.add(voice);
      await this.ra.refreshPremiumVoices();
      // Closed meanwhile: the voice is on the account, but don't change what's playing.
      if (!this.destroyed) this.choose(id);
    } catch (err) {
      this.error.set(`Couldn't add ${voice.name}: ${message(err)}`);
    } finally {
      this.adding.set(null);
    }
  }

  /** Plays ElevenLabs' own sample, which costs no credits; pressing again stops it. */
  async preview(voice: PremiumVoice): Promise<void> {
    if (this.previewing() === voice.id) { this.stopPreview(); return; }
    this.stopPreview();
    if (!voice.previewUrl) return;
    // Don't talk over the book.
    if (this.ra.state() === 'playing') this.ra.playPause();
    this.previewing.set(voice.id);
    this.error.set(null);
    this.audio.src = voice.previewUrl;
    try {
      await this.audio.play();
    } catch {
      // Stopping, or starting another sample, also rejects; only a sample still wanted has failed.
      if (this.previewing() !== voice.id) return;
      this.previewing.set(null);
      this.error.set(`Couldn't play ${voice.name}'s sample.`);
    }
  }

  stopPreview(): void {
    this.audio.pause();
    this.previewing.set(null);
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}
