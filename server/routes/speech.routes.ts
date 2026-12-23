import { Router, Request, Response } from 'express';
import {
  DEFAULT_AZURE_VOICE, listVoices, MAX_SYNTHESIS_CHARS, speechConfigured, SpeechServiceError, synthesize,
} from '../services/azure-speech';
import {
  addElevenVoice, ELEVEN_VOICE_PREFIX, elevenConfigured, LIBRARY_FILTERS, LibraryQuery, listElevenVoices,
  MAX_ELEVEN_CHARS, searchElevenLibrary, synthesizeEleven,
} from '../services/elevenlabs';

const router = Router();

/** Azure short names: letters, digits, dashes, and in HD voices a colon and dots
 *  ("en-US-Ava:DragonHDLatestNeural", "en-AU-Isla:MAI-Voice-2.1"). */
const VOICE_PATTERN = /^[A-Za-z0-9:.-]{3,100}$/;

/** ElevenLabs voice and owner ids. */
const ELEVEN_ID_PATTERN = /^[A-Za-z0-9]{8,128}$/;

function sendError(res: Response, err: unknown, what: string): void {
  if (err instanceof SpeechServiceError) {
    console.error(`[speech] ${what}:`, err.message);
    res.status(err.status).json({ error: err.publicMessage ?? (err.status === 429 ? 'The speech service is busy. Try again shortly.' : 'The speech service ran into a problem.') });
    return;
  }
  console.error(`[speech] ${what}:`, err);
  res.status(500).json({ error: 'The speech service ran into a problem.' });
}

// GET /api/speech/voices — Microsoft neural voices, or enabled: false when Azure isn't set up.
router.get('/voices', async (_req: Request, res: Response): Promise<void> => {
  if (!speechConfigured()) {
    res.json({ enabled: false, defaultVoice: null, voices: [] });
    return;
  }
  try {
    res.json({ enabled: true, defaultVoice: DEFAULT_AZURE_VOICE, voices: await listVoices() });
  } catch (err) {
    sendError(res, err, 'voices');
  }
});

// GET /api/speech/premium/voices — the ElevenLabs account's voices, or enabled: false when it isn't set up.
router.get('/premium/voices', async (_req: Request, res: Response): Promise<void> => {
  if (!elevenConfigured()) {
    res.json({ enabled: false, voices: [] });
    return;
  }
  try {
    res.json({ enabled: true, voices: await listElevenVoices() });
  } catch (err) {
    sendError(res, err, 'premium voices');
  }
});

// GET /api/speech/premium/library?search=&language=&gender=&age=&category=&use_cases=&sort=&page= — ElevenLabs' shared voices.
router.get('/premium/library', async (req: Request, res: Response): Promise<void> => {
  if (!requireEleven(res)) return;
  const query: LibraryQuery = {};
  for (const key of LIBRARY_FILTERS) {
    const value = req.query[key];
    if (typeof value === 'string' && value.trim()) query[key] = value.trim().slice(0, 100);
  }
  const page = Number(req.query['page'] ?? 0);
  query.page = Number.isInteger(page) && page >= 0 ? page : 0;
  try {
    res.json(await searchElevenLibrary(query));
  } catch (err) {
    sendError(res, err, 'premium library');
  }
});

// POST /api/speech/premium/voices { ownerId, voiceId, name } — adds a library voice to the account → { id }.
router.post('/premium/voices', async (req: Request, res: Response): Promise<void> => {
  if (!requireEleven(res)) return;
  const { ownerId, voiceId, name } = req.body ?? {};
  if (![ownerId, voiceId].every(id => typeof id === 'string' && ELEVEN_ID_PATTERN.test(id)) || typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'ownerId, voiceId and name are required' });
    return;
  }
  try {
    res.json({ id: await addElevenVoice(ownerId, voiceId, name.trim()) });
  } catch (err) {
    sendError(res, err, 'premium add');
  }
});

function requireEleven(res: Response): boolean {
  if (elevenConfigured()) return true;
  res.status(503).json({ error: 'Premium voices aren\'t set up on this server.' });
  return false;
}

/** Premium speech: from the paragraph cache when it has been spoken before. */
async function sendPremiumAudio(res: Response, text: unknown, voiceId: string): Promise<void> {
  if (!requireEleven(res)) return;
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_ELEVEN_CHARS) {
    res.status(400).json({ error: `text is required, at most ${MAX_ELEVEN_CHARS} characters` });
    return;
  }
  if (!ELEVEN_ID_PATTERN.test(voiceId)) {
    res.status(400).json({ error: 'voice is invalid' });
    return;
  }
  try {
    const audio = await synthesizeEleven(text, voiceId);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(audio);
  } catch (err) {
    sendError(res, err, 'premium synthesize');
  }
}

// POST /api/speech/synthesize { text, voice?, rate? } — MP3 audio of the text.
// An "eleven:<id>" voice is a premium one, always spoken at normal speed (rate
// is ignored): the player speeds it up, so one cached recording serves every speed.
router.post('/synthesize', async (req: Request, res: Response): Promise<void> => {
  const requested: unknown = req.body?.voice;
  if (typeof requested === 'string' && requested.startsWith(ELEVEN_VOICE_PREFIX)) {
    await sendPremiumAudio(res, req.body.text, requested.slice(ELEVEN_VOICE_PREFIX.length));
    return;
  }
  if (!speechConfigured()) {
    res.status(503).json({ error: 'Microsoft voices aren\'t set up on this server.' });
    return;
  }
  const { text, voice = DEFAULT_AZURE_VOICE, rate = 1 } = req.body ?? {};
  if (typeof text !== 'string' || !text.trim()) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  if (text.length > MAX_SYNTHESIS_CHARS) {
    res.status(400).json({ error: `text must be at most ${MAX_SYNTHESIS_CHARS} characters` });
    return;
  }
  if (typeof voice !== 'string' || !VOICE_PATTERN.test(voice)) {
    res.status(400).json({ error: 'voice is invalid' });
    return;
  }
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0.5 || rate > 3) {
    res.status(400).json({ error: 'rate must be between 0.5 and 3' });
    return;
  }
  try {
    const audio = await synthesize(text, voice, rate);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(audio);
  } catch (err) {
    sendError(res, err, 'synthesize');
  }
});

export default router;
