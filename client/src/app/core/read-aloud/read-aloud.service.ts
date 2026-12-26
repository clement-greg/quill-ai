import { DOCUMENT } from '@angular/common';
import { computed, inject, Injectable, InjectionToken, signal } from '@angular/core';
import { getQuillNative } from '@app/core/native/quill-native';
import { AzureSpeechClient, AzureVoice } from './azure-speech-client';
import { AzureSpeechEngine } from './azure-speech-engine';
import { NativeSpeechEngine } from './native-speech-engine';
import {
  EngineStatus, isAzureVoice, isCloudVoice, isElevenVoice, PLAYHEAD_TEXT_MAX, ReadAloudCast, ReadAloudChapter, ReadAloudPlayhead, ReadAloudSegment, ReadAloudState, ReadAloudVoice, SpeechEngine,
} from './read-aloud.model';
import { PremiumSpeechClient, PremiumVoice } from './premium-speech-client';
import { buildSegments, findSegmentIndex, nextChapterStart, previousChapterStart, sortVoices } from './read-aloud-segments';
import { RoutedSpeechEngine } from './routed-speech-engine';
import { WebSpeechEngine } from './web-speech-engine';

/** The iPhone app's voices when available, else the browser's (plus Microsoft
 *  voices through the server); null if neither exists. */
export const SPEECH_ENGINE = new InjectionToken<SpeechEngine | null>('SPEECH_ENGINE', {
  providedIn: 'root',
  factory: () => {
    const win = inject(DOCUMENT).defaultView;
    const native = getQuillNative()?.speech;
    if (native && win) return new NativeSpeechEngine(native, win);
    if (win?.speechSynthesis && typeof win.Audio === 'function') {
      const azure = inject(AzureSpeechClient);
      return new RoutedSpeechEngine(
        new WebSpeechEngine(win.speechSynthesis),
        new AzureSpeechEngine(new win.Audio(), (text, voice, rate, signal) => azure.synthesize(text, voice, rate, signal)),
      );
    }
    if (win?.speechSynthesis) return new WebSpeechEngine(win.speechSynthesis);
    return null;
  },
});

export const READ_ALOUD_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
const RATE_KEY = 'quill_read_aloud_rate';
const VOICE_KEY = 'quill_read_aloud_voice';
const PINNED_KEY = 'quill_read_aloud_pinned_voices';
/** Saved when the reader picks "System default", so it isn't replaced by the Microsoft default. */
const SYSTEM_VOICE = 'system';

export interface ReadAloudStartOptions {
  bookTitle: string;
  /** The book being read, so its listening position can be remembered. */
  bookId?: string;
  /** Chapter to start in (defaults to the first). */
  chapterId?: string;
  /** Paragraph to start at within that chapter; omitted or -1 starts with the chapter title. */
  blockIndex?: number | null;
  /** The series' character voices (online voices only). The narrator's voice
   *  replaces the reader's for narration; characters' dialogue uses theirs. */
  cast?: ReadAloudCast | null;
}

/** App-wide read-aloud player: the queue, where it is, and the controls. */
@Injectable({ providedIn: 'root' })
export class ReadAloudService {
  private readonly engine = inject(SPEECH_ENGINE);
  private readonly azure = inject(AzureSpeechClient);
  private readonly premium = inject(PremiumSpeechClient);
  private readonly storage = safeStorage(inject(DOCUMENT).defaultView);

  readonly supported = this.engine !== null;
  readonly engineKind = this.engine?.kind ?? null;
  readonly state = signal<ReadAloudState>('idle');
  readonly segments = signal<readonly ReadAloudSegment[]>([]);
  readonly index = signal(0);
  readonly rate = signal(readRate(this.storage));
  readonly voiceId = signal<string | null>(readVoice(this.storage, this.voiceKey()));
  /** Device voices (and Microsoft voices in `azureVoices`), for the voice picker. */
  readonly voices = signal<ReadAloudVoice[]>([]);
  /** Microsoft Azure neural voices in the reader's language, when the server offers them and this engine can play them. */
  readonly azureVoices = signal<ReadAloudVoice[]>([]);
  /** The Microsoft voice used until the reader picks one (Jane), when Microsoft voices are on. */
  readonly azureDefaultId = signal<string | null>(null);
  /** Every Microsoft voice, in all languages, for the voice gallery. */
  readonly azureCatalog = signal<AzureVoice[]>([]);
  /** Premium (ElevenLabs) voices are on: the server has a key and this engine can play them. */
  readonly premiumEnabled = signal(false);
  /** The premium voices ready to use, in all languages. */
  readonly premiumVoices = signal<PremiumVoice[]>([]);
  /** Every voice with a known name, to look one up by id. */
  readonly knownVoices = computed<ReadAloudVoice[]>(() => [...this.azureCatalog(), ...this.premiumVoices(), ...this.voices()]);
  /** Microsoft voices the reader pinned, so the player's voice menu lists them. */
  readonly pinnedVoices = signal<readonly string[]>(readPinned(this.storage));
  /** The reader's language, e.g. "en-US". */
  readonly language = this.storage ? navigatorLanguage() : 'en-US';
  readonly error = signal<string | null>(null);
  /** The book loaded in the player (null when it isn't a whole book, or nothing is loaded). */
  readonly bookId = signal<string | null>(null);
  /** Reading reached the end of the queue. */
  readonly finished = signal(false);
  /** Character voices of what's loaded, when this engine can play them. */
  readonly cast = signal<ReadAloudCast | null>(null);
  /** The narrator's own voice, which reads narration in place of `voiceId` while
   *  set (and voices of its kind are available). */
  readonly narratorVoiceId = computed(() => {
    const id = this.cast()?.narratorVoiceId;
    if (isAzureVoice(id)) return this.azureCatalog().length ? id! : null;
    if (isElevenVoice(id)) return this.premiumEnabled() ? id! : null;
    return null;
  });

  /** True while a queue is loaded (the player bar is showing). */
  readonly active = computed(() => this.segments().length > 0);
  readonly current = computed(() => this.segments()[this.index()] ?? null);
  readonly chapterCount = computed(() => (this.segments().at(-1)?.chapterIndex ?? -1) + 1);
  /** Paragraph position within the current chapter, for the player label. */
  readonly chapterProgress = computed(() => {
    const cur = this.current();
    if (!cur) return null;
    const inChapter = this.segments().filter(s => s.chapterIndex === cur.chapterIndex && s.blockIndex >= 0);
    return { paragraph: Math.max(0, cur.blockIndex) + 1, total: inChapter.length };
  });

  private bookTitle = '';

  /** Where a book is being read (playing or paused), or null when no book is
   *  loaded or it was read to the end. */
  playhead(): ReadAloudPlayhead | null {
    const bookId = this.bookId();
    const current = this.current();
    if (!bookId || !current || this.finished()) return null;
    return {
      bookId,
      bookTitle: this.bookTitle,
      chapterId: current.chapterId,
      chapterTitle: current.chapterTitle,
      blockIndex: current.blockIndex,
      text: current.blockIndex >= 0 ? current.text.slice(0, PLAYHEAD_TEXT_MAX) : '',
    };
  }
  /** Set when the position, voice or speed changed while paused, so resume replays from `index`. */
  private restartOnResume = false;
  private voicesLoaded = false;
  /** The reader has never picked a voice (so the Microsoft default may apply). */
  private voiceUnset = this.storage?.getItem(this.voiceKey()) == null;

  constructor() {
    // Learn early whether Microsoft voices are on, so the first play already uses Jane.
    if (this.engine?.supportsAzure) void this.loadAzureVoices();
    if (this.engine?.supportsEleven) void this.loadPremiumVoices();
    this.engine?.setListener({
      progress: index => this.index.set(index),
      state: state => {
        if (state === 'idle' && this.active()) this.finished.set(true);
        // Reading again after it stopped (from here or the lock screen): the problem has passed.
        if (state === 'playing' && this.state() === 'paused') this.error.set(null);
        this.state.set(state);
      },
      error: message => this.error.set(message),
    });
  }

  /** Call from the click handler before any await that precedes start(). */
  prime(): void {
    this.engine?.prime?.();
  }

  /** playhead(), plus the word being spoken when the engine can say (the
   *  iPhone app can; a browser can't, and the note goes on the paragraph's last word). */
  async livePlayhead(): Promise<ReadAloudPlayhead | null> {
    const playhead = this.playhead();
    if (!playhead || playhead.blockIndex < 0) return playhead;
    const status = await this.engineStatus().catch(() => null);
    const segment = this.current();
    const word = status?.word;
    if (!word || !segment || status.index !== this.index()) return playhead;
    const text = segment.text.slice(word.offset, word.offset + word.length);
    return text.trim() ? { ...playhead, wordOffset: word.offset, word: text } : playhead;
  }

  /** What the engine is playing on its own (the iPhone app), if it can say. */
  engineStatus(): Promise<EngineStatus | null> {
    return this.engine?.status?.() ?? Promise.resolve(null);
  }

  /**
   * Takes over a book the engine is already reading (the page reloaded while
   * the iPhone app kept going) without restarting it, so play and pause carry
   * on from exactly where it is. Returns false if the chapters don't line up
   * with what's queued.
   */
  attach(chapters: readonly ReadAloudChapter[], options: ReadAloudStartOptions, status: EngineStatus): boolean {
    if (!this.engine || status.state === 'idle') return false;
    const cast = this.usableCast(options.cast);
    const segments = buildSegments(chapters, cast);
    if (!segments.length || segments.length !== status.count || !segments[status.index]) return false;
    this.bookTitle = options.bookTitle;
    this.bookId.set(options.bookId ?? null);
    this.cast.set(cast);
    this.segments.set(segments);
    this.index.set(status.index);
    this.error.set(null);
    this.finished.set(false);
    this.restartOnResume = false;
    this.state.set(status.state);
    void this.loadVoices();
    return true;
  }

  /** Loads the chapters and starts reading at the requested place. */
  start(chapters: readonly ReadAloudChapter[], options: ReadAloudStartOptions): void {
    if (!this.engine) return;
    const cast = this.usableCast(options.cast);
    const segments = buildSegments(chapters, cast);
    if (!segments.length) return;
    this.bookTitle = options.bookTitle;
    this.bookId.set(options.bookId ?? null);
    this.cast.set(cast);
    this.segments.set(segments);
    const index = options.chapterId ? findSegmentIndex(segments, options.chapterId, options.blockIndex) : 0;
    this.playFrom(index);
    void this.loadVoices();
  }

  playPause(): void {
    if (!this.engine || !this.active()) return;
    const state = this.state();
    if (state === 'playing') this.engine.pause();
    else if (state === 'paused' && !this.restartOnResume) this.engine.resume();
    else this.playFrom(this.finished() ? 0 : this.index());
  }

  /** Stops and closes the player. */
  stop(): void {
    this.engine?.stop();
    this.segments.set([]);
    this.index.set(0);
    this.state.set('idle');
    this.error.set(null);
    this.restartOnResume = false;
    this.finished.set(false);
    this.bookId.set(null);
    this.cast.set(null);
  }

  seek(index: number): void {
    const last = this.segments().length - 1;
    if (last < 0) return;
    const target = Math.min(Math.max(index, 0), last);
    if (this.state() === 'playing') {
      this.playFrom(target);
    } else {
      this.index.set(target);
      this.finished.set(false);
      this.restartOnResume = true;
    }
  }

  nextParagraph(): void { this.seek(this.index() + 1); }
  previousParagraph(): void { this.seek(this.index() - 1); }

  nextChapter(): void {
    const next = nextChapterStart(this.segments(), this.index());
    if (next >= 0) this.seek(next);
  }

  previousChapter(): void {
    this.seek(previousChapterStart(this.segments(), this.index()));
  }

  setRate(rate: number): void {
    this.rate.set(rate);
    this.storage?.setItem(RATE_KEY, String(rate));
    this.applySettingChange();
  }

  setVoice(id: string | null): void {
    this.voiceId.set(id);
    this.voiceUnset = false;
    this.storage?.setItem(this.voiceKey(), id ?? SYSTEM_VOICE);
    this.applySettingChange();
  }

  togglePin(id: string): void {
    const pinned = this.pinnedVoices();
    const next = pinned.includes(id) ? pinned.filter(p => p !== id) : [...pinned, id];
    this.pinnedVoices.set(next);
    this.storage?.setItem(PINNED_KEY, JSON.stringify(next));
  }

  async loadVoices(): Promise<void> {
    if (!this.engine) return;
    // Fetched once by their clients, but asked again here if that failed.
    const online = Promise.all([this.loadAzureVoices(), this.loadPremiumVoices()]);
    if (this.voicesLoaded) { await online; return; }
    const language = this.storage ? navigatorLanguage() : 'en-US';
    const [device] = await Promise.all([this.engine.getVoices(), online]);
    const voices = sortVoices(device, language);
    this.voicesLoaded = voices.length > 0;
    this.voices.set(voices);
    const saved = this.voiceId();
    if (saved && !isCloudVoice(saved) && voices.length && !voices.some(v => v.id === saved)) this.voiceId.set(null);
  }

  /** Fetches the Microsoft voices (once) and makes Jane the voice for readers who never picked one. */
  private async loadAzureVoices(): Promise<void> {
    if (!this.engine?.supportsAzure) return;
    const azure = await this.azure.voices();
    const language = this.storage ? navigatorLanguage() : 'en-US';
    this.azureCatalog.set(azure.voices);
    this.azureDefaultId.set(azure.defaultVoiceId);
    this.azureVoices.set(sortVoices(azure.voices, language));
    const current = this.voiceId();
    if (this.voiceUnset && !current && azure.defaultVoiceId) {
      this.voiceId.set(azure.defaultVoiceId);
    } else if (isAzureVoice(current) && !azure.enabled) {
      // Microsoft voices were switched off on the server: fall back to the device.
      this.voiceId.set(null);
    }
  }

  /** Fetches the premium voices (once, unless `refresh`). */
  private async loadPremiumVoices(refresh = false): Promise<void> {
    if (!this.engine?.supportsEleven) return;
    const { enabled, voices } = await this.premium.voices(refresh);
    // A failed refresh keeps the voices already listed.
    if (refresh && !enabled) return;
    this.premiumEnabled.set(enabled);
    this.premiumVoices.set(voices);
    if (isElevenVoice(this.voiceId()) && !enabled) {
      // Premium voices were switched off on the server: back to the default.
      this.voiceId.set((await this.azure.voices()).defaultVoiceId);
    }
  }

  /** Call after a voice was added to the account. */
  refreshPremiumVoices(): Promise<void> {
    return this.loadPremiumVoices(true);
  }

  private applySettingChange(): void {
    if (!this.active()) return;
    if (this.state() === 'playing') this.playFrom(this.index());
    else this.restartOnResume = true;
  }

  private playFrom(index: number): void {
    if (!this.engine) return;
    this.index.set(index);
    this.error.set(null);
    this.finished.set(false);
    this.restartOnResume = false;
    this.engine.play({
      segments: this.segments(),
      startIndex: index,
      voiceId: this.narratorVoiceId() ?? this.voiceId(),
      rate: this.rate(),
      ...(this.cast()?.narratorRate ? { narrationRate: this.cast()!.narratorRate! } : {}),
      bookTitle: this.bookTitle,
      bookId: this.bookId(),
    });
  }

  /** Character voices are online voices, so only engines that play those get them. */
  private usableCast(cast: ReadAloudCast | null | undefined): ReadAloudCast | null {
    const engine = this.engine;
    if (!cast || !engine?.supportsAzure) return null;
    const playable = (id: string | null | undefined) => isAzureVoice(id) || (isElevenVoice(id) && !!engine.supportsEleven);
    const voices = Object.fromEntries(Object.entries(cast.voices).filter(([, id]) => playable(id)));
    const narratorVoiceId = playable(cast.narratorVoiceId) ? cast.narratorVoiceId! : null;
    const rates = Object.fromEntries(Object.entries(cast.rates ?? {}).filter(([, r]) => validRate(r)));
    const narratorRate = validRate(cast.narratorRate) ? cast.narratorRate : null;
    const usable = Object.keys(voices).length || narratorVoiceId || Object.keys(rates).length || narratorRate;
    return usable ? { narratorVoiceId, voices, ...(Object.keys(rates).length ? { rates } : {}), ...(narratorRate ? { narratorRate } : {}) } : null;
  }

  /** Voices differ between the iPhone app and browsers, so each remembers its own. */
  private voiceKey(): string {
    return `${VOICE_KEY}_${this.engineKind ?? 'none'}`;
  }
}

/** A speed multiplier worth applying (positive, not 1). */
function validRate(rate: unknown): rate is number {
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && rate !== 1;
}

/** The saved voice: null for the device default (picked, or never picked). */
function readVoice(storage: Storage | null, key: string): string | null {
  const saved = storage?.getItem(key) ?? null;
  return saved === SYSTEM_VOICE ? null : saved;
}

function readPinned(storage: Storage | null): string[] {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PINNED_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function readRate(storage: Storage | null): number {
  const value = Number(storage?.getItem(RATE_KEY));
  return (READ_ALOUD_RATES as readonly number[]).includes(value) ? value : 1;
}

function navigatorLanguage(): string {
  return (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
}

/** localStorage, or null where it's blocked (private mode, sandboxed frames). */
function safeStorage(win: Window | null): Storage | null {
  try {
    const storage = win?.localStorage ?? null;
    storage?.getItem(RATE_KEY);
    return storage;
  } catch {
    return null;
  }
}
