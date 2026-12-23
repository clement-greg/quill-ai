import { inject, Injectable, Injector } from '@angular/core';
import { AuthFetchService } from '@app/core/services/auth-fetch.service';
import { ELEVEN_VOICE_PREFIX, ReadAloudVoice } from './read-aloud.model';

/** A premium (ElevenLabs) voice on the account, ready to use. */
export interface PremiumVoice extends ReadAloudVoice {
  provider: 'elevenlabs';
  /** The rest of an ElevenLabs name: "Laid-Back, Casual" for "Roger - Laid-Back, Casual". */
  tagline: string;
  gender: string;
  age: string;
  accent: string;
  useCase: string;
  description: string;
  /** A free sample recording. */
  previewUrl: string | null;
}

/** A voice in ElevenLabs' shared library; it has to be added to the account before it can read. */
export interface PremiumLibraryVoice extends PremiumVoice {
  ownerId: string;
  /** The name ElevenLabs lists it under. */
  fullName: string;
  /** Credits it costs relative to a normal voice. */
  creditRate: number;
}

export interface PremiumVoices {
  enabled: boolean;
  voices: PremiumVoice[];
}

/** Library filters, by the names the server takes; empty values are left out. */
export interface PremiumLibraryQuery {
  search?: string;
  language?: string;
  gender?: string;
  age?: string;
  category?: string;
  use_cases?: string;
  sort?: string;
  page?: number;
}

interface VoiceDto {
  id: string; name: string; gender: string; age: string; accent: string; language: string;
  useCase: string; description: string; previewUrl: string | null;
}

function toVoice(v: VoiceDto): PremiumVoice {
  const [name = v.name, ...rest] = v.name.split(/\s+[-–—]\s+/);
  return {
    id: ELEVEN_VOICE_PREFIX + v.id,
    name: name.trim() || v.name,
    tagline: rest.join(' – '),
    lang: v.language,
    quality: 'premium',
    provider: 'elevenlabs',
    gender: v.gender,
    age: v.age,
    accent: v.accent,
    useCase: v.useCase,
    description: v.description,
    previewUrl: v.previewUrl,
  };
}

/** Talks to the server's ElevenLabs proxy (the key never reaches the client). */
@Injectable({ providedIn: 'root' })
export class PremiumSpeechClient {
  // Resolved on first use, like AzureSpeechClient.
  private readonly injector = inject(Injector);
  private voicesRequest: Promise<PremiumVoices> | null = null;

  /** The account's voices, fetched once (again with `refresh`); disabled when the server can't offer them. */
  voices(refresh = false): Promise<PremiumVoices> {
    if (refresh) this.voicesRequest = null;
    this.voicesRequest ??= this.loadVoices();
    return this.voicesRequest;
  }

  async searchLibrary(query: PremiumLibraryQuery): Promise<{ hasMore: boolean; voices: PremiumLibraryVoice[] }> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value) params.set(key, String(value));
    const body = await this.json<{ hasMore: boolean; voices: (VoiceDto & { ownerId: string; creditRate: number })[] }>(
      `/api/speech/premium/library?${params}`);
    return {
      hasMore: body.hasMore,
      voices: body.voices.map(v => ({ ...toVoice(v), ownerId: v.ownerId, creditRate: v.creditRate, fullName: v.name })),
    };
  }

  /** Adds a library voice to the account; returns its player voice id. */
  async add(voice: PremiumLibraryVoice): Promise<string> {
    const { id } = await this.json<{ id: string }>('/api/speech/premium/voices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerId: voice.ownerId, voiceId: voice.id.slice(ELEVEN_VOICE_PREFIX.length), name: voice.fullName }),
    });
    return ELEVEN_VOICE_PREFIX + id;
  }

  private async json<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await this.injector.get(AuthFetchService).fetch(url, init);
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: string } | null;
      throw new Error(body?.error ?? `Premium voices failed (${res.status}).`);
    }
    return res.json() as Promise<T>;
  }

  private async loadVoices(): Promise<PremiumVoices> {
    try {
      const body = await this.json<{ enabled: boolean; voices: VoiceDto[] }>('/api/speech/premium/voices');
      return { enabled: body.enabled, voices: body.voices.map(toVoice) };
    } catch {
      // Try again next time the voice list is opened.
      this.voicesRequest = null;
      return { enabled: false, voices: [] };
    }
  }
}
