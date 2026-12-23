import { createHash } from 'crypto';
import config from '../config';
import { SpeechServiceError } from './azure-speech';
import { downloadBlob, uploadFileToBlob } from './storage';

/** Player voice ids of ElevenLabs (premium) voices are the ElevenLabs id behind this prefix. */
export const ELEVEN_VOICE_PREFIX = 'eleven:';

/** Half the credits of the multilingual v2 model, and quick enough to read along with. */
export const ELEVEN_MODEL_DEFAULT = 'eleven_turbo_v2_5';

/** Most text one request may speak; the players send at most a paragraph. */
export const MAX_ELEVEN_CHARS = 5_000;

/** Spoken paragraphs are kept in blob storage under this prefix (encrypted, like every other blob). */
export const SPEECH_CACHE_PREFIX = 'speech-cache/';

const API = 'https://api.elevenlabs.io/v1';
const OUTPUT_FORMAT = 'mp3_44100_128';
const TIMEOUT_MS = 60_000;
const RETRY_DELAY_MS = 1_000;
const VOICES_TTL_MS = 10 * 60 * 1000;
const LIBRARY_PAGE = 24;

export interface ElevenVoice {
  /** ElevenLabs voice id, without the player's prefix. */
  id: string;
  name: string;
  gender: string;
  age: string;
  accent: string;
  language: string;
  useCase: string;
  description: string;
  /** A free sample hosted by ElevenLabs. */
  previewUrl: string | null;
}

/** A voice in ElevenLabs' shared library: usable once added to the account. */
export interface ElevenLibraryVoice extends ElevenVoice {
  ownerId: string;
  /** Credits it costs relative to a normal voice (some library voices charge more). */
  creditRate: number;
}

export function elevenConfigured(): boolean {
  return Boolean(config.elevenLabs?.apiKey);
}

function modelId(): string {
  return config.elevenLabs?.model || ELEVEN_MODEL_DEFAULT;
}

async function errorFrom(res: Response): Promise<SpeechServiceError> {
  const body = await res.json().catch(() => null) as { detail?: { status?: string; code?: string; message?: string } | string } | null;
  const detail = body?.detail;
  const code = typeof detail === 'object' ? detail?.status ?? detail?.code ?? '' : '';
  const message = `ElevenLabs failed (${res.status}${code ? ` ${code}` : ''})`;
  if (res.status === 402 || /quota|credit/i.test(code)) {
    return new SpeechServiceError(message, 402, 'The ElevenLabs account is out of credits. Pick a Microsoft voice, or try again once they renew.');
  }
  if (/voice_limit/i.test(code)) {
    return new SpeechServiceError(message, 409, 'The ElevenLabs account has no room for another voice. Remove one there first.');
  }
  if (/voice_not_found/i.test(code)) {
    return new SpeechServiceError(message, 404, 'That ElevenLabs voice is no longer available. Pick another.');
  }
  return new SpeechServiceError(message, res.status === 429 ? 429 : 502);
}

function call(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  return fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'xi-api-key': config.elevenLabs?.apiKey ?? '',
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

interface AccountVoice {
  voice_id: string;
  name: string;
  description?: string | null;
  preview_url?: string | null;
  labels?: Record<string, string>;
  verified_languages?: { language?: string }[] | null;
}

interface SharedVoice {
  public_owner_id: string;
  voice_id: string;
  name: string;
  description?: string;
  descriptive?: string;
  gender?: string;
  age?: string;
  accent?: string;
  language?: string;
  use_case?: string;
  preview_url?: string | null;
  rate?: number | null;
}

let voiceCache: { at: number; voices: ElevenVoice[] } | null = null;

/** The account's own voices, cached briefly. */
export async function listElevenVoices(): Promise<ElevenVoice[]> {
  if (voiceCache && Date.now() - voiceCache.at < VOICES_TTL_MS) return voiceCache.voices;
  const res = await call('/voices');
  if (!res.ok) throw await errorFrom(res);
  const body = await res.json() as { voices?: AccountVoice[] };
  const voices = (body.voices ?? []).map((v): ElevenVoice => ({
    id: v.voice_id,
    name: v.name,
    gender: v.labels?.['gender'] ?? '',
    age: v.labels?.['age'] ?? '',
    accent: v.labels?.['accent'] ?? '',
    language: v.labels?.['language'] ?? v.verified_languages?.[0]?.language ?? '',
    useCase: v.labels?.['use_case'] ?? '',
    description: v.description || v.labels?.['descriptive'] || '',
    previewUrl: v.preview_url ?? null,
  }));
  voiceCache = { at: Date.now(), voices };
  return voices;
}

/** Library filters passed on to ElevenLabs, by their query name there. */
export const LIBRARY_FILTERS = ['search', 'language', 'gender', 'age', 'category', 'use_cases', 'sort'] as const;
export type LibraryQuery = Partial<Record<typeof LIBRARY_FILTERS[number], string>> & { page?: number };

/** Searches ElevenLabs' shared voice library (costs no credits). */
export async function searchElevenLibrary(query: LibraryQuery): Promise<{ hasMore: boolean; voices: ElevenLibraryVoice[] }> {
  const params = new URLSearchParams({ page_size: String(LIBRARY_PAGE), page: String(query.page ?? 0) });
  for (const key of LIBRARY_FILTERS) if (query[key]) params.set(key, query[key]);
  const res = await call(`/shared-voices?${params}`);
  if (!res.ok) throw await errorFrom(res);
  const body = await res.json() as { has_more?: boolean; voices?: SharedVoice[] };
  return {
    hasMore: Boolean(body.has_more),
    voices: (body.voices ?? []).map(v => ({
      ownerId: v.public_owner_id,
      id: v.voice_id,
      name: v.name,
      gender: v.gender ?? '',
      age: v.age ?? '',
      accent: v.accent ?? '',
      language: v.language ?? '',
      useCase: v.use_case ?? '',
      description: v.description || v.descriptive || '',
      previewUrl: v.preview_url ?? null,
      creditRate: v.rate ?? 1,
    })),
  };
}

/** Adds a library voice to the account (it takes one of the account's voice slots); returns its id there. */
export async function addElevenVoice(ownerId: string, voiceId: string, name: string): Promise<string> {
  const res = await call(`/voices/add/${ownerId}/${voiceId}`, { method: 'POST', body: { new_name: name.slice(0, 100) } });
  if (!res.ok) throw await errorFrom(res);
  voiceCache = null;
  return (await res.json() as { voice_id: string }).voice_id;
}

/**
 * Where a paragraph's audio is kept. The name is a hash of everything that
 * shapes the sound, the text included, so editing a paragraph makes its old
 * audio unreachable and the next listen speaks the new words, while every
 * unchanged paragraph is replayed without paying again.
 */
export function speechCacheName(text: string, voiceId: string, model = modelId()): string {
  const hash = createHash('sha256').update(JSON.stringify([voiceId, model, OUTPUT_FORMAT, text])).digest('hex');
  return `${SPEECH_CACHE_PREFIX}${hash}.mp3`;
}

async function readCache(name: string): Promise<Buffer | null> {
  try {
    return (await downloadBlob(name)).data;
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode !== 404) console.error('[speech] cache read:', err);
    return null;
  }
}

async function requestAudio(text: string, voiceId: string): Promise<Buffer> {
  const attempt = () => call(`/text-to-speech/${voiceId}?output_format=${OUTPUT_FORMAT}`, {
    method: 'POST', body: { text, model_id: modelId() },
  });
  let res = await attempt();
  if (res.status === 429 || res.status >= 500) {
    // Too many at once, or a hiccup: neither is billed, so try once more.
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    res = await attempt();
  }
  if (!res.ok) throw await errorFrom(res);
  return Buffer.from(await res.arrayBuffer());
}

/** Paragraphs being fetched, so two listeners (or a retry) never pay for the same one twice. */
const inFlight = new Map<string, Promise<Buffer>>();

/**
 * MP3 of `text` in an ElevenLabs voice, always at normal speed: the players
 * change the speed themselves, so one recording serves every speed.
 */
export function synthesizeEleven(rawText: string, voiceId: string): Promise<Buffer> {
  // The browser and the iPhone app space text slightly differently; share one recording.
  const text = rawText.replace(/\s+/g, ' ').trim();
  const name = speechCacheName(text, voiceId);
  const running = inFlight.get(name);
  if (running) return running;
  const task = (async () => {
    const cached = await readCache(name);
    if (cached) return cached;
    const audio = await requestAudio(text, voiceId);
    try {
      await uploadFileToBlob(audio, name, 'audio/mpeg');
    } catch (err) {
      console.error('[speech] cache write:', err);
    }
    return audio;
  })().finally(() => inFlight.delete(name));
  inFlight.set(name, task);
  return task;
}

/** For tests. */
export function clearElevenCaches(): void {
  voiceCache = null;
  inFlight.clear();
}
