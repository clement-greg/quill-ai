import { DOCUMENT } from '@angular/common';
import { inject, Injectable, signal } from '@angular/core';
import { ReadAloudService } from '@app/core/read-aloud/read-aloud.service';
import { getQuillNative, NATIVE_VOICE_EVENT, NativeVoiceStatus } from './quill-native';

/** Opens the iPhone app's voice mode, and knows when its microphone is on. */
@Injectable({ providedIn: 'root' })
export class VoiceModeService {
  private readonly voice = getQuillNative()?.voice ?? null;
  private readonly readAloud = inject(ReadAloudService);

  /** Only in iPhone app builds that have voice mode. */
  readonly supported = this.voice !== null;
  readonly active = signal(false);

  constructor() {
    if (!this.voice) return;
    inject(DOCUMENT).defaultView?.addEventListener(NATIVE_VOICE_EVENT, event =>
      this.active.set((event as CustomEvent<NativeVoiceStatus>).detail.active));
    // It may already be listening if the page reloaded.
    this.voice.status().then(status => this.active.set(status.active), () => undefined);
  }

  /** Starts a conversation, answered in the voice chosen for read-aloud. */
  open(): void {
    this.voice?.open(this.readAloud.voiceId());
  }
}
