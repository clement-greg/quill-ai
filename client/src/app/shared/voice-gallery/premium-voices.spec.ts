import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { PremiumLibraryVoice, PremiumSpeechClient, PremiumVoice } from '@app/core/read-aloud/premium-speech-client';
import { ReadAloudService } from '@app/core/read-aloud/read-aloud.service';
import { PremiumVoicesComponent } from './premium-voices';
import { PREVIEW_AUDIO } from './voice-gallery';

function voice(name: string, over: Partial<PremiumVoice> = {}): PremiumVoice {
  return {
    id: `eleven:${name}`, name, tagline: '', lang: 'en', quality: 'premium', provider: 'elevenlabs', gender: 'male', age: 'young',
    accent: 'british', useCase: 'narrative_story', description: '', previewUrl: `https://x/${name}.mp3`, ...over,
  };
}
const library = (name: string): PremiumLibraryVoice => ({ ...voice(name), ownerId: 'owner', fullName: name, creditRate: 1 });

describe('PremiumVoicesComponent', () => {
  async function setup() {
    const ra = {
      premiumVoices: signal([voice('Roger'), voice('Amélie', { lang: 'fr' }), voice('Alice', { gender: 'female', lang: '' })]),
      voiceId: signal<string | null>('eleven:Roger'),
      state: signal('playing'),
      loadVoices: vi.fn(), refreshPremiumVoices: vi.fn().mockResolvedValue(undefined), setVoice: vi.fn(), playPause: vi.fn(),
    };
    const client = {
      searchLibrary: vi.fn().mockResolvedValue({ hasMore: true, voices: [library('Roger'), library('Emma')] }),
      add: vi.fn().mockResolvedValue('eleven:Emma2'),
    };
    const audio = { src: '', onended: null, play: vi.fn().mockResolvedValue(undefined), pause: vi.fn() };
    TestBed.configureTestingModule({
      imports: [PremiumVoicesComponent],
      providers: [
        { provide: ReadAloudService, useValue: ra },
        { provide: PremiumSpeechClient, useValue: client },
        { provide: PREVIEW_AUDIO, useValue: () => audio },
      ],
    });
    const fixture = TestBed.createComponent(PremiumVoicesComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, el: fixture.nativeElement as HTMLElement, ra, client, audio };
  }

  it('starts in English, for both the account\'s voices and the library', async () => {
    const { component, client, el } = await setup();
    expect(component.filter().language).toBe('en');
    expect(client.searchLibrary).toHaveBeenCalledWith(expect.objectContaining({ language: 'en', page: 0 }));
    // French is out; a voice that doesn't say its language stays.
    expect(component.mine().map(v => v.name)).toEqual(['Alice', 'Roger']);
    // Already on the account, so not repeated in the library.
    expect(component.library().map(v => v.name)).toEqual(['Emma']);
    expect(el.querySelector('.vg-badge')?.textContent).toBe('Premium');
    expect(el.querySelector('.vg-card.selected')?.textContent).toContain('Roger');
  });

  it('filters both lists, and clears back to English', async () => {
    const { component, client } = await setup();
    component.update({ language: '', gender: 'female' });
    expect(component.mine().map(v => v.name)).toEqual(['Alice']);
    expect(client.searchLibrary).toHaveBeenLastCalledWith(expect.objectContaining({ language: '', gender: 'female' }));
    expect(component.filtered()).toBe(true);
    component.clearFilters();
    expect(component.filter().language).toBe('en');
    expect(component.filtered()).toBe(false);
  });

  it('adds a library voice, then uses it', async () => {
    const { component, client, ra } = await setup();
    await component.addAndUse(component.library()[0]!);
    expect(client.add).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'owner', name: 'Emma' }));
    expect(ra.refreshPremiumVoices).toHaveBeenCalled();
    expect(ra.setVoice).toHaveBeenCalledWith('eleven:Emma2');
  });

  it('says why a voice couldn\'t be added, and leaves the choice alone', async () => {
    const { component, client, ra } = await setup();
    client.add.mockRejectedValue(new Error('No room.'));
    await component.addAndUse(component.library()[0]!);
    expect(component.error()).toBe("Couldn't add Emma: No room.");
    expect(ra.setVoice).not.toHaveBeenCalled();
  });

  it('plays the free sample, pausing the book, and stops on a second press', async () => {
    const { component, audio, ra } = await setup();
    await component.preview(component.mine()[1]!);
    expect(audio.src).toBe('https://x/Roger.mp3');
    expect(ra.playPause).toHaveBeenCalled();
    expect(component.previewing()).toBe('eleven:Roger');
    await component.preview(component.mine()[1]!);
    expect(component.previewing()).toBeNull();
  });

  it('only emits in pick mode', async () => {
    const { component, fixture, ra } = await setup();
    fixture.componentRef.setInput('mode', 'pick');
    const picked = vi.fn();
    component.picked.subscribe(picked);
    component.choose('eleven:Alice');
    expect(picked).toHaveBeenCalledWith({ id: 'eleven:Alice' });
    expect(ra.setVoice).not.toHaveBeenCalled();
  });
});
