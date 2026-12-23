import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ReadAloudService } from '@app/core/read-aloud/read-aloud.service';
import { NATIVE_VOICE_EVENT } from './quill-native';
import { VoiceModeService } from './voice-mode.service';

describe('VoiceModeService', () => {
  const win = window as Window & { quillNative?: unknown };

  function setup(voice?: unknown) {
    win.quillNative = { platform: 'ios', voice };
    TestBed.configureTestingModule({
      providers: [{ provide: ReadAloudService, useValue: { voiceId: signal('azure:en-US-JaneNeural') } }],
    });
    return TestBed.inject(VoiceModeService);
  }

  afterEach(() => delete win.quillNative);

  it('is unsupported in app builds without voice mode', () => {
    const service = setup();
    expect(service.supported).toBe(false);
    expect(() => service.open()).not.toThrow();
  });

  it('opens with the read-aloud voice', () => {
    const open = vi.fn();
    setup({ open, status: () => Promise.resolve({ active: false }) }).open();
    expect(open).toHaveBeenCalledWith('azure:en-US-JaneNeural');
  });

  it('turns listening for "Hey Quill" on and follows the app turning it off', () => {
    const setListening = vi.fn();
    const service = setup({ open: vi.fn(), setListening, status: () => new Promise(() => undefined) });
    expect(service.canListen).toBe(true);
    service.setListening(true);
    expect(setListening).toHaveBeenCalledWith(true);
    expect(service.listening()).toBe(true);
    window.dispatchEvent(new CustomEvent(NATIVE_VOICE_EVENT, { detail: { active: false, listening: false } }));
    expect(service.listening()).toBe(false);
  });

  it('has no switch in app builds that can\'t be told to listen', () => {
    expect(setup({ open: vi.fn(), status: () => Promise.resolve({ active: false }) }).canListen).toBe(false);
  });

  it('follows the microphone', async () => {
    const service = setup({ open: vi.fn(), status: () => Promise.resolve({ active: true }) });
    await Promise.resolve();
    expect(service.active()).toBe(true);
    window.dispatchEvent(new CustomEvent(NATIVE_VOICE_EVENT, { detail: { active: false } }));
    expect(service.active()).toBe(false);
  });
});
