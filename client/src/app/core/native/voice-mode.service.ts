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
  /** The app can be told to wait for "Hey Quill". */
  readonly canListen = typeof this.voice?.setListening === 'function';
  /** It's waiting for "Hey Quill" (between conversations). */
  readonly listening = signal(false);

  constructor() {
    if (!this.voice) return;
    inject(DOCUMENT).defaultView?.addEventListener(NATIVE_VOICE_EVENT, event =>
      this.update((event as CustomEvent<NativeVoiceStatus>).detail));
    // It may already be listening if the page reloaded.
    this.voice.status().then(status => this.update(status), () => undefined);
  }

  setListening(on: boolean): void {
    // Shown straight away; the app reports back if it couldn't.
    this.listening.set(on);
    this.voice?.setListening?.(on);
  }

  private update(status: NativeVoiceStatus): void {
    this.active.set(status.active);
    this.listening.set(status.listening ?? false);
  }

  /** Starts a conversation, answered in the voice chosen for read-aloud. */
  open(): void {
    this.voice?.open(this.readAloud.voiceId());
  }
}
