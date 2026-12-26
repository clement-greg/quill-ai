import { AzureSpeechEngine, segmentPieces, withinPremiumBudget } from './azure-speech-engine';
import { ReadAloudSegment, SpeechEngineListener, SpeechPlayRequest, SpeechUnavailableError } from './read-aloud.model';

const seg = (text: string, blockIndex = 0): ReadAloudSegment =>
  ({ chapterId: 'c', chapterIndex: 0, chapterTitle: 'One', blockIndex, text });

function fakeAudio() {
  return {
    src: '',
    paused: true,
    playbackRate: 1,
    onended: null as (() => void) | null,
    play: vi.fn(function (this: { paused: boolean }) { this.paused = false; return Promise.resolve(); }),
    pause: vi.fn(function (this: { paused: boolean }) { this.paused = true; }),
  };
}

function setup(source = vi.fn(async (text: string) => new Blob([text]))) {
  const audio = fakeAudio();
  let n = 0;
  const urls = { createObjectURL: vi.fn(() => `blob:${++n}`), revokeObjectURL: vi.fn() };
  const engine = new AzureSpeechEngine(audio as unknown as HTMLAudioElement, source, urls);
  const listener = { progress: vi.fn(), state: vi.fn(), error: vi.fn() } satisfies SpeechEngineListener;
  engine.setListener(listener);
  return { engine, audio, source, urls, listener };
}

const request = (over: Partial<SpeechPlayRequest> = {}): SpeechPlayRequest => ({
  segments: [seg('Title', -1), seg('First'), seg('Second')],
  startIndex: 1,
  voiceId: 'azure:en-US-JaneNeural',
  rate: 1.25,
  bookTitle: 'Book',
  ...over,
});

const flush = () => new Promise(r => setTimeout(r, 0));

describe('AzureSpeechEngine', () => {
  afterEach(() => vi.useRealTimers());

  it('plays the start paragraph and fetches the next one meanwhile', async () => {
    const { engine, audio, source, listener } = setup();
    engine.play(request());
    await flush();
    expect(listener.progress).toHaveBeenCalledWith(1);
    expect(source).toHaveBeenCalledWith('First', 'azure:en-US-JaneNeural', 1.25, expect.any(AbortSignal));
    expect(source).toHaveBeenCalledWith('Second', 'azure:en-US-JaneNeural', 1.25, expect.any(AbortSignal));
    expect(audio.src).toBe('blob:1');
    expect(audio.play).toHaveBeenCalled();
    expect(listener.state).toHaveBeenLastCalledWith('playing');
  });

  it('fetches premium voices at normal speed and speeds them up while playing', async () => {
    const { engine, audio, source } = setup();
    engine.play(request({ voiceId: 'eleven:abc', narrationRate: 1.2 }));
    await flush();
    expect(source).toHaveBeenCalledWith('First', 'eleven:abc', 1, expect.any(AbortSignal));
    expect(audio.playbackRate).toBe(1.5);
    // Microsoft audio already comes at the reader's speed.
    engine.play(request());
    await flush();
    expect(audio.playbackRate).toBe(1);
  });

  it('reads whole paragraphs with premium voices, and limits what is paid for ahead', () => {
    const long = 'Some words here. '.repeat(40).trim();
    expect(segmentPieces(seg(long), 'eleven:abc')).toHaveLength(1);
    expect(segmentPieces(seg(long), 'azure:Jane').length).toBeGreaterThan(1);
    const piece = (voiceId: string, chars: number) => ({ text: 'x'.repeat(chars), voiceId, rate: 1 });
    expect(withinPremiumBudget([piece('eleven:a', 600), piece('eleven:a', 10)])).toHaveLength(1);
    expect(withinPremiumBudget([piece('eleven:a', 40), piece('eleven:b', 40), piece('eleven:a', 900)])).toHaveLength(3);
    expect(withinPremiumBudget([piece('azure:a', 600), piece('azure:a', 600), piece('azure:a', 600)])).toHaveLength(3);
  });

  it('moves on when a paragraph ends, reusing the prefetched audio, then goes idle', async () => {
    vi.useFakeTimers();
    const { engine, audio, source, listener } = setup();
    engine.play(request());
    await vi.advanceTimersByTimeAsync(0);
    audio.onended!();
    await vi.advanceTimersByTimeAsync(300);
    expect(listener.progress).toHaveBeenLastCalledWith(2);
    expect(source).toHaveBeenCalledTimes(2);
    expect(audio.src).toBe('blob:2');
    audio.onended!();
    await vi.advanceTimersByTimeAsync(300);
    expect(listener.state).toHaveBeenLastCalledWith('idle');
  });

  it('pauses and resumes the loaded audio in place', async () => {
    const { engine, audio, listener } = setup();
    engine.play(request());
    await flush();
    engine.pause();
    expect(audio.pause).toHaveBeenCalled();
    expect(listener.state).toHaveBeenLastCalledWith('paused');
    audio.play.mockClear();
    engine.resume();
    await flush();
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(listener.state).toHaveBeenLastCalledWith('playing');
  });

  it('drops audio that arrives after a jump', async () => {
    let release!: (b: Blob) => void;
    const source = vi.fn((text: string) => text === 'First' ? new Promise<Blob>(r => { release = r; }) : Promise.resolve(new Blob([text])));
    const { engine, audio } = setup(source);
    engine.play(request());
    engine.play(request({ startIndex: 2 }));
    await flush();
    const srcAfterJump = audio.src;
    release(new Blob(['late']));
    await flush();
    expect(audio.src).toBe(srcAfterJump);
  });

  it('refetches when the speed changes', async () => {
    const { engine, source, urls } = setup();
    engine.play(request());
    await flush();
    engine.play(request({ rate: 1 }));
    await flush();
    expect(source).toHaveBeenCalledWith('First', expect.any(String), 1, expect.any(AbortSignal));
    expect(urls.revokeObjectURL).toHaveBeenCalled();
  });

  it('reports a failed fetch and pauses so play retries', async () => {
    const { engine, listener, source } = setup(vi.fn().mockRejectedValue(new Error('The speech service is busy.')));
    engine.play(request());
    await flush();
    expect(listener.error).toHaveBeenCalledWith('Microsoft voice stopped: The speech service is busy.');
    expect(listener.state).toHaveBeenLastCalledWith('paused');
    source.mockResolvedValue(new Blob(['ok']));
    engine.resume();
    await flush();
    expect(listener.state).toHaveBeenLastCalledWith('playing');
  });

  it('retries a dropped connection and keeps reading', async () => {
    vi.useFakeTimers();
    let online = false;
    const { engine, listener, audio } = setup(vi.fn(async (text: string) => {
      if (!online) throw new TypeError('Failed to fetch');
      return new Blob([text]);
    }));
    engine.play(request());
    await vi.advanceTimersByTimeAsync(4000);
    expect(listener.error).not.toHaveBeenCalled();
    online = true;
    await vi.advanceTimersByTimeAsync(4000);
    expect(audio.play).toHaveBeenCalled();
    expect(listener.error).not.toHaveBeenCalled();
    expect(listener.state).toHaveBeenLastCalledWith('playing');
  });

  it('pauses when the connection stays down, and plays again once it is back', async () => {
    vi.useFakeTimers();
    const { engine, listener, source, audio } = setup(vi.fn().mockRejectedValue(new SpeechUnavailableError('Busy.')));
    engine.play(request());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listener.error).toHaveBeenCalledWith('Microsoft voice stopped: Busy. Press play to carry on.');
    expect(listener.state).toHaveBeenLastCalledWith('paused');
    source.mockResolvedValue(new Blob(['ok']));
    engine.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.play).toHaveBeenCalled();
    expect(listener.state).toHaveBeenLastCalledWith('playing');
  });

  it('stops retrying when stopped', async () => {
    vi.useFakeTimers();
    const { engine, source } = setup(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    engine.play(request());
    await vi.advanceTimersByTimeAsync(0);
    const calls = source.mock.calls.length;
    engine.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(source).toHaveBeenCalledTimes(calls);
  });

  it('stops, releasing audio', async () => {
    const { engine, listener, urls } = setup();
    engine.play(request());
    await flush();
    engine.stop();
    await flush();
    expect(listener.state).toHaveBeenLastCalledWith('idle');
    expect(urls.revokeObjectURL).toHaveBeenCalled();
  });

  it('primes the element with silence before anything plays', () => {
    const { engine, audio } = setup();
    engine.prime();
    expect(audio.src).toMatch(/^blob:/);
    expect(audio.play).toHaveBeenCalled();
  });

  it('speaks a long paragraph a few sentences at a time, fetching ahead', async () => {
    vi.useFakeTimers();
    const sentence = (n: number) => `Sentence ${n} ${'word '.repeat(20).trim()}.`;
    const long = [1, 2, 3, 4, 5, 6].map(sentence).join(' ');
    const { engine, audio, source, listener } = setup();
    engine.play(request({ segments: [seg(long), seg('After')], startIndex: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    const texts = source.mock.calls.map(c => c[0] as string);
    // The first piece plus the next three, all requested before the first plays.
    expect(texts).toHaveLength(4);
    expect(texts.every(t => t.length <= 250)).toBe(true);
    expect(texts[0]).toMatch(/^Sentence 1/);
    expect(listener.progress).toHaveBeenLastCalledWith(0);
    // Each piece ends and the next plays, still on the same paragraph.
    const pieces = texts.length;
    audio.onended!();
    await vi.advanceTimersByTimeAsync(0);
    expect(listener.progress).toHaveBeenLastCalledWith(0);
    expect(audio.src).toBe('blob:2');
    for (let i = 0; i < 10 && listener.progress.mock.lastCall?.[0] === 0; i++) {
      audio.onended!();
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(listener.progress).toHaveBeenLastCalledWith(1);
    expect(source.mock.calls.map(c => c[0])).toContain('After');
    expect(pieces).toBeGreaterThan(1);
  });

  it('moves on when resumed in the gap after a paragraph', async () => {
    vi.useFakeTimers();
    const { engine, audio, listener } = setup();
    engine.play(request());
    await vi.advanceTimersByTimeAsync(0);
    audio.onended!();
    engine.pause();
    await vi.advanceTimersByTimeAsync(1000);
    expect(listener.progress).toHaveBeenLastCalledWith(1);
    engine.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(listener.progress).toHaveBeenLastCalledWith(2);
  });

  it('speaks a character\'s dialogue in their voice and the rest in the narration voice', async () => {
    vi.useFakeTimers();
    const { engine, audio, source } = setup();
    const voiced: ReadAloudSegment = {
      ...seg('"Hi," Ann said.'),
      parts: [{ text: '"Hi,"', voiceId: 'azure:en-US-AnnNeural' }, { text: ' Ann said.', voiceId: null }],
    };
    engine.play(request({ segments: [voiced], startIndex: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(source).toHaveBeenNthCalledWith(1, '"Hi,"', 'azure:en-US-AnnNeural', 1.25, expect.any(AbortSignal));
    expect(source).toHaveBeenNthCalledWith(2, 'Ann said.', 'azure:en-US-JaneNeural', 1.25, expect.any(AbortSignal));
    audio.onended!();
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.src).toBe('blob:2');
    expect(source).toHaveBeenCalledTimes(2);
  });
});

describe('AzureSpeechEngine speeds', () => {
  it('asks for the reader\'s speed times the piece\'s, within what the server accepts', async () => {
    const { engine, source } = setup();
    const voiced: ReadAloudSegment = {
      ...seg('"Hi," Ann said.'),
      parts: [{ text: '"Hi,"', voiceId: 'azure:Ann', rate: 1.25 }, { text: ' Ann said.', voiceId: null }],
    };
    engine.play(request({ segments: [voiced], startIndex: 0, rate: 2.75, narrationRate: 0.8 }));
    await flush();
    expect(source).toHaveBeenNthCalledWith(1, '"Hi,"', 'azure:Ann', 3, expect.any(AbortSignal));
    expect(source).toHaveBeenNthCalledWith(2, 'Ann said.', 'azure:en-US-JaneNeural', 2.2, expect.any(AbortSignal));
  });
});

describe('segmentPieces', () => {
  it('splits each voiced part into chunks and drops punctuation-only leftovers', () => {
    const s: ReadAloudSegment = {
      ...seg('"Go." He sighed. Fine.'),
      parts: [
        { text: '"Go."', voiceId: 'azure:Bob' },
        { text: ' He sighed. ', voiceId: null },
        { text: 'Fine', voiceId: 'azure:Bob' },
        { text: '.', voiceId: null },
      ],
    };
    expect(segmentPieces(s, 'azure:Jane')).toEqual([
      { text: '"Go."', voiceId: 'azure:Bob', rate: 1 },
      { text: 'He sighed.', voiceId: 'azure:Jane', rate: 1 },
      { text: 'Fine', voiceId: 'azure:Bob', rate: 1 },
    ]);
  });

  it('reads a plain paragraph in the narration voice', () => {
    expect(segmentPieces(seg('Just this.'), 'azure:Jane')).toEqual([{ text: 'Just this.', voiceId: 'azure:Jane', rate: 1 }]);
  });

  it('gives characters their own speed and narration the narrator\'s', () => {
    const s: ReadAloudSegment = {
      ...seg('"Go." He sighed. "Fine."'),
      parts: [
        { text: '"Go."', voiceId: 'azure:Bob', rate: 1.25 },
        { text: ' He sighed. ', voiceId: null },
        { text: '"Fine."', voiceId: null, rate: 0.8 },
      ],
    };
    expect(segmentPieces(s, 'azure:Jane', 0.9).map(p => p.rate)).toEqual([1.25, 0.9, 0.8]);
    expect(segmentPieces(seg('Plain.'), 'azure:Jane', 1.1).map(p => p.rate)).toEqual([1.1]);
  });
});

