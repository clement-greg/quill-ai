import request from 'supertest';
import config from '../config';
import speechRoutes from './speech.routes';
import { makeTestApp } from '../testing/test-app';
import { clearElevenCaches, speechCacheName } from '../services/elevenlabs';
import * as storage from '../services/storage';

jest.mock('../services/storage');

const app = makeTestApp('/api/speech', speechRoutes);
const cfg = config as typeof config & { elevenLabs?: { apiKey?: string; model?: string } };
const VOICE = 'CwhRBWXzGAHq8TQ4Fs17';

describe('premium (ElevenLabs) speech', () => {
  let fetchMock: jest.SpyInstance;
  const blobs = new Map<string, Buffer>();

  beforeEach(() => {
    clearElevenCaches();
    blobs.clear();
    cfg.elevenLabs = { apiKey: 'test-key' };
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(Buffer.from([1, 2, 3]), { status: 200 }));
    jest.mocked(storage.downloadBlob).mockImplementation(async name => {
      const data = blobs.get(name);
      if (!data) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return { data, contentType: 'audio/mpeg' };
    });
    jest.mocked(storage.uploadFileToBlob).mockImplementation(async (data, name) => { blobs.set(name, data); return name; });
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    delete cfg.elevenLabs;
    jest.restoreAllMocks();
  });

  const speak = (text: string, extra: object = {}) =>
    request(app).post('/api/speech/synthesize').send({ text, voice: `eleven:${VOICE}`, ...extra });

  it('is off without a key', async () => {
    delete cfg.elevenLabs;
    expect((await request(app).get('/api/speech/premium/voices')).body).toEqual({ enabled: false, voices: [] });
    expect((await speak('Hi')).status).toBe(503);
    expect((await request(app).get('/api/speech/premium/library')).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pays for a paragraph once, whatever the speed or spacing', async () => {
    const first = await speak('It was a dark night.', { rate: 1 });
    expect(first.status).toBe(200);
    expect(first.headers['content-type']).toContain('audio/mpeg');
    expect([...first.body as Buffer]).toEqual([1, 2, 3]);
    expect((await speak(' It was  a dark\nnight. ', { rate: 1.5 })).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(blobs.has(speechCacheName('It was a dark night.', VOICE))).toBe(true);
  });

  it('speaks an edited paragraph afresh, and keeps the others cached', async () => {
    await speak('One.');
    await speak('Two.');
    await speak('Two, edited.');
    await speak('One.');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).text).toBe('Two, edited.');
  });

  it('keeps voices and models apart', () => {
    const names = [speechCacheName('Hi', VOICE), speechCacheName('Hi', 'other'), speechCacheName('Hi', VOICE, 'eleven_multilingual_v2')];
    expect(new Set(names).size).toBe(3);
  });

  it('shares one request between simultaneous listeners', async () => {
    await Promise.all([speak('Same.'), speak('Same.')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still plays when the cache can\'t be written', async () => {
    jest.mocked(storage.uploadFileToBlob).mockRejectedValue(new Error('down'));
    expect((await speak('Hi')).status).toBe(200);
  });

  it('says when credits run out, and caches nothing', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ detail: { status: 'quota_exceeded' } }), { status: 401 }));
    const res = await speak('Hi');
    expect(res.status).toBe(402);
    expect(res.body.error).toContain('out of credits');
    expect(blobs.size).toBe(0);
  });

  it('retries once when ElevenLabs is busy', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('{}', { status: 429 }));
    expect((await speak('Hi')).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects bad voices and overlong text', async () => {
    expect((await request(app).post('/api/speech/synthesize').send({ text: 'Hi', voice: 'eleven:../user' })).status).toBe(400);
    expect((await speak('x'.repeat(5001))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists the account\'s voices, never the key', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ voices: [{
      voice_id: VOICE, name: 'Roger - Laid-Back', description: 'Easy going.', preview_url: 'https://x/a.mp3',
      labels: { gender: 'male', age: 'middle_aged', accent: 'american', language: 'en', use_case: 'conversational' },
    }] })));
    const res = await request(app).get('/api/speech/premium/voices');
    expect(res.body).toEqual({ enabled: true, voices: [{
      id: VOICE, name: 'Roger - Laid-Back', gender: 'male', age: 'middle_aged', accent: 'american', language: 'en',
      useCase: 'conversational', description: 'Easy going.', previewUrl: 'https://x/a.mp3',
    }] });
    expect(res.text).not.toContain('test-key');
  });

  it('searches the library with only the known filters, and adds a voice', async () => {
    fetchMock.mockImplementation(async (url: string) => new Response(JSON.stringify(
      url.includes('/add/') ? { voice_id: 'newVoice123' } : { has_more: true, voices: [] })));
    const found = await request(app).get('/api/speech/premium/library?language=en&gender=male&page=2&evil=1');
    expect(found.body).toEqual({ hasMore: true, voices: [] });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(Object.fromEntries(url.searchParams)).toEqual({ page_size: '24', page: '2', language: 'en', gender: 'male' });

    const added = await request(app).post('/api/speech/premium/voices').send({ ownerId: 'owner12345', voiceId: VOICE, name: 'Ann' });
    expect(added.body).toEqual({ id: 'newVoice123' });
    expect((await request(app).post('/api/speech/premium/voices').send({ ownerId: '../x', voiceId: VOICE, name: 'Ann' })).status).toBe(400);
  });
});
