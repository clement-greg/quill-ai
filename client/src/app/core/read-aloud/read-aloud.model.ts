import { ChapterDialogue, VoicedPart } from '@shared/models/dialogue.model';

/** A chapter handed to the read-aloud player. */
export interface ReadAloudChapter {
  id: string;
  title: string;
  /** The chapter's HTML (live editor content when it's open). */
  html: string;
  /** Who speaks each line of dialogue (stored on the chapter after a save). */
  dialogue?: ChapterDialogue;
}

/** Voices of a series' characters, for reading their dialogue in their own voice. */
export interface ReadAloudCast {
  /** The narrator's voice: used for narration instead of the reader's voice. */
  narratorVoiceId?: string | null;
  /** Entity id → online (Microsoft or premium) voice id, for characters that have one. */
  voices: Readonly<Record<string, string>>;
  /** Entity id → speed relative to the reader's, for characters with their own speed. */
  rates?: Readonly<Record<string, number>>;
  /** The narrator's speed for narration, relative to the reader's. */
  narratorRate?: number | null;
}

/** One spoken unit: a chapter title or one paragraph of a chapter. */
export interface ReadAloudSegment {
  chapterId: string;
  /** Position of the chapter in the queue (0-based). */
  chapterIndex: number;
  chapterTitle: string;
  /** The paragraph's index in parseContentBlocks() order; -1 for the chapter title. */
  blockIndex: number;
  text: string;
  /** The paragraph split by voice when some dialogue has a character's voice
   *  (null voice = the narration voice); the parts' text joins to `text`. */
  parts?: VoicedPart[];
}

/** Where a whole book is being read, sent with chat requests so a note lands there. */
export interface ReadAloudPlayhead {
  bookId: string;
  bookTitle: string;
  chapterId: string;
  chapterTitle: string;
  /** -1 while the chapter title is being read. */
  blockIndex: number;
  /** The paragraph's text, cut to PLAYHEAD_TEXT_MAX characters. */
  text: string;
  /** The word being spoken, when the engine knows it: offset into the paragraph's full text. */
  wordOffset?: number;
  word?: string;
}

/** Enough of a paragraph to find it again. */
export const PLAYHEAD_TEXT_MAX = 300;

export type VoiceQuality = 'default' | 'enhanced' | 'premium';

export interface ReadAloudVoice {
  id: string;
  name: string;
  /** BCP 47 tag, e.g. "en-US". */
  lang: string;
  quality: VoiceQuality;
  /** Set for voices spoken by the server, not the device: Microsoft Azure's, or premium ElevenLabs ones. */
  provider?: 'azure' | 'elevenlabs';
}

/** Voice ids of Microsoft Azure voices are their Azure short name behind this prefix. */
export const AZURE_VOICE_PREFIX = 'azure:';

export function isAzureVoice(id: string | null | undefined): boolean {
  return !!id?.startsWith(AZURE_VOICE_PREFIX);
}

/** Voice ids of premium (ElevenLabs) voices are their ElevenLabs id behind this prefix. */
export const ELEVEN_VOICE_PREFIX = 'eleven:';

export function isElevenVoice(id: string | null | undefined): boolean {
  return !!id?.startsWith(ELEVEN_VOICE_PREFIX);
}

/** Spoken by the server (Microsoft or ElevenLabs) rather than the device. */
export function isCloudVoice(id: string | null | undefined): boolean {
  return isAzureVoice(id) || isElevenVoice(id);
}

export type ReadAloudState = 'idle' | 'playing' | 'paused';

export interface SpeechPlayRequest {
  segments: readonly ReadAloudSegment[];
  startIndex: number;
  voiceId: string | null;
  /** 1 = normal speed. */
  rate: number;
  /** Narration's speed relative to `rate` (the narrator's own speed); 1 when absent. */
  narrationRate?: number;
  bookTitle: string;
  /** The book being read, when it's a whole book (lets Siri add a note at the play head). */
  bookId?: string | null;
}

export interface SpeechEngineListener {
  /** The engine started speaking segment `index`. */
  progress(index: number): void;
  state(state: ReadAloudState): void;
  error(message: string): void;
}

/** Where speech actually comes from: the browser or the iPhone app. */
/** A speech request failed in a way that may pass: the server is busy or restarting. */
export class SpeechUnavailableError extends Error {}

export interface SpeechEngine {
  readonly kind: 'web' | 'native';
  /** Can speak Microsoft Azure voices (ids starting with AZURE_VOICE_PREFIX). */
  readonly supportsAzure?: boolean;
  /** Can speak premium ElevenLabs voices (ids starting with ELEVEN_VOICE_PREFIX). */
  readonly supportsEleven?: boolean;
  setListener(listener: SpeechEngineListener): void;
  getVoices(): Promise<ReadAloudVoice[]>;
  /** Called synchronously from a click so a later async play() is still allowed
   *  (Safari only lets a user gesture start speech). */
  prime?(): void;
  /** Replaces whatever is playing and starts at `startIndex`. */
  play(request: SpeechPlayRequest): void;
  pause(): void;
  resume(): void;
  stop(): void;
  /** What the engine is playing on its own, for engines that outlive this page
   *  (the iPhone app keeps reading while the page reloads). */
  status?(): Promise<EngineStatus | null>;
}

/** What an engine that outlives the page is playing. */
export interface EngineStatus {
  index: number;
  state: ReadAloudState;
  /** Segments queued. */
  count: number;
  bookId: string | null;
  /** The word being spoken in segment `index`, when the engine knows it. */
  word?: { offset: number; length: number };
}
