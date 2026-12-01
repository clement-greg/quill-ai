import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import sharp from 'sharp';
import { decrypt } from '../services/crypto';
import { deleteBlob, downloadBlobRaw, uploadFileToBlob } from '../services/storage';
import { getContainer } from '../services/cosmos';
import { readOwnedItem } from '../middleware/owner-guard';
import { Entity, isVideoUrl } from '../../shared/models/entity.model';
import {
  DEFAULT_THUMBNAIL_SIZE,
  KNOWN_EXTS,
  resolveExt,
  storeMedia,
} from '../services/media-store';
import { RECEIVER_HEADERS, receiverError, receiverUrl } from '../services/receiver';
import {
  forgetFinishedJobsForOwner,
  forgetJob,
  listJobsForOwner,
  listOutstandingJobsForEntity,
  readJob,
  trackJob,
} from '../services/generation-jobs';
import { collectJobNow } from '../services/generation-collector';
import {
  GenerationCancelResult,
  GenerationJob,
  GenerationJobProgress,
  GenerationQueueStatus,
} from '../../shared/models/generation-queue.model';
import { TrackedGenerationJob } from '../../shared/models/generation-job.model';

const router = Router();
const entitiesContainer = getContainer('entities');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB (videos are larger than images)
  fileFilter: (_req, file, cb) => {
    // Judge on the MIME type as well as the extension: a photo picked on iOS can
    // arrive with an unhelpful filename, and an extension-only test drops it.
    const mime = file.mimetype.toLowerCase();
    const ext = path.extname(file.originalname).toLowerCase();
    if (KNOWN_EXTS.includes(ext) || mime.startsWith('image/') || mime.startsWith('video/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image and video files are allowed'));
    }
  },
});

// POST /api/upload  — multipart/form-data with field name "file"
// Optional query param: ?thumbSize=N overrides the default 400px max dimension (e.g. 1600 for map previews)
/**
 * Multer rejects (wrong type, over the size limit) surface as thrown errors. Without
 * this they reach Express's default handler, which answers with an HTML 500 that the
 * client can only report as a generic failure — so the upload appears to do nothing.
 */
function handleUploadErrors(req: Request, res: Response, next: NextFunction): void {
  upload.single('file')(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'That file is larger than the 50 MB limit' });
      return;
    }
    // Busboy's "Unexpected end of form" means the multipart body stopped arriving
    // before its closing boundary — the request died in flight rather than the
    // file being wrong. iOS does this when Safari cannot finish reading a photo
    // that is still in iCloud. It is worth retrying, so say so and flag it.
    if (err instanceof Error && /unexpected end of form/i.test(err.message)) {
      console.error('Upload truncated in transit:', err.message);
      res.status(400).json({
        code: 'TRUNCATED_UPLOAD',
        error: 'The photo did not finish uploading. If it is stored in iCloud, open it in Photos first, then try again.',
      });
      return;
    }
    console.error('Upload rejected:', err);
    res.status(400).json({ error: err instanceof Error ? err.message : 'Upload rejected' });
  });
}

router.post('/', handleUploadErrors, async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'No file provided' });
      return;
    }

    const thumbSize = Math.min(
      Math.max(parseInt(String(req.query['thumbSize'] ?? ''), 10) || DEFAULT_THUMBNAIL_SIZE, 100),
      4096
    );

    const { url, thumbnailUrl } = await storeMedia(req.file.buffer, {
      ext: resolveExt(req.file.originalname, req.file.mimetype),
      mimeType: req.file.mimetype,
      thumbSize,
    });

    res.json({ url, thumbnailUrl });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// --- Captured video frames -------------------------------------------------
// A frame grabbed off a video in the gallery is scratch, not gallery media: it
// exists only long enough to be handed to a generator as a start image. One
// user has at most one at a time — capturing another discards the last, and
// both abandoning the dialog and queueing the job clear it.

/**
 * Each owner's outstanding captured frame, by blob name.
 *
 * Kept in memory on purpose. The blob is disposable and short-lived, so the
 * worst a restart can do is strand one image — which the storage backfill
 * sweeps up as an unreferenced blob — and that is not worth a Cosmos write on
 * every capture.
 */
const capturedFrames = new Map<string, string>();

/**
 * Drops an owner's captured frame if they still have one. Deleting is
 * best-effort: a frame that cannot be removed is a stray blob, which must not
 * fail the request that was trying to tidy it up.
 */
async function discardCapturedFrame(owner: string): Promise<void> {
  const filename = capturedFrames.get(owner);
  if (!filename) return;
  // Forgotten before the delete is attempted, so a failure cannot leave a name
  // behind that a later capture would try — and fail — to delete again.
  capturedFrames.delete(owner);
  try {
    await deleteBlob(filename);
  } catch (err) {
    console.error('Could not delete captured frame', filename, err);
  }
}

/**
 * Clears the captured frame a job was just queued from. The bytes have already
 * been relayed to the receiver by then, and nothing downstream reads the blob
 * again — the collector only keeps its name as a label — so once the job is
 * accepted the frame has done its job.
 */
async function releaseFrameToJob(owner: string, filename: string): Promise<void> {
  if (capturedFrames.get(owner) !== filename) return;
  await discardCapturedFrame(owner);
}

/**
 * POST /api/upload/frame  — multipart/form-data with field name "file"
 *   →  { url }
 *
 * Stores one frame captured from a video being viewed, replacing whatever the
 * caller captured before it. No thumbnail is made: nothing browses these, and
 * the page previews the frame from the copy it still holds in memory.
 */
router.post('/frame', handleUploadErrors, async (req: Request, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: 'No frame provided' });
    return;
  }
  if (!req.file.mimetype.toLowerCase().startsWith('image/')) {
    res.status(400).json({ error: 'A frame must be an image' });
    return;
  }

  const owner = req.user!.email;
  await discardCapturedFrame(owner);

  try {
    const ext = resolveExt(req.file.originalname, req.file.mimetype);
    const filename = `${uuidv4()}${ext}`;
    const url = await uploadFileToBlob(req.file.buffer, filename, req.file.mimetype);
    capturedFrames.set(owner, filename);
    res.json({ url });
  } catch (err) {
    console.error('Could not store captured frame:', err);
    res.status(500).json({ error: 'Could not save that frame' });
  }
});

/**
 * DELETE /api/upload/frame  →  204
 *
 * Throws away the caller's captured frame — what the page asks for when the
 * user closes the generate dialog without queueing anything.
 */
router.delete('/frame', async (req: Request, res: Response) => {
  await discardCapturedFrame(req.user!.email);
  res.status(204).end();
});

/** The longest motion prompt accepted; it travels to the receiver in a query string. */
const MAX_VIDEO_PROMPT_LENGTH = 2000;

/**
 * Frame rate of the receiver's workflow (the CreateVideo node in
 * workflow_i2v.json). Duration is chosen in the UI in seconds; frames are what
 * the generator actually takes, so the conversion happens here.
 */
const VIDEO_FPS = 16;
const MIN_VIDEO_SECONDS = 0.5;
const MAX_VIDEO_SECONDS = 8;

/**
 * Frames for a requested duration. Wan's temporal compression only accepts
 * 4n+1 frame counts (81, 121, 161, ...), so the raw count is snapped to the
 * nearest one — at 16 fps every half-second step lands on one exactly.
 */
function framesForSeconds(seconds: number): number {
  const raw = Math.round(seconds * VIDEO_FPS);
  return Math.max(5, Math.round((raw - 1) / 4) * 4 + 1);
}

/**
 * The pixel area of the receiver workflow's own frame (480x832, the WanImageToVideo
 * node in workflow_i2v.json). Wan's 14B models are tuned for roughly this many
 * pixels, so a resized frame keeps the area and changes only the shape.
 */
const VIDEO_PIXEL_BUDGET = 480 * 832;

/**
 * The widest and tallest shape asked for. Past these, a panorama or a phone
 * screenshot would make a strip too thin for Wan to animate sensibly, so the
 * extreme ends are still cropped, just far less than before.
 */
const MAX_VIDEO_ASPECT = 21 / 9;
const MIN_VIDEO_ASPECT = 9 / 21;

/**
 * A video frame the same shape as the photo, at the workflow's pixel budget,
 * with both sides snapped to the multiple of 16 Wan's VAE requires.
 *
 * WanImageToVideo scales the start image to fill its frame and center-crops the
 * rest. With the workflow's fixed 480x832 portrait frame, a landscape photo lost
 * its sides and a tall one its top, and Wan invented whatever was cut off (a
 * face, typically). Matching the frame to the photo leaves nothing to crop.
 */
export function videoSizeForImage(imageWidth: number, imageHeight: number): { width: number; height: number } {
  const aspect = Math.min(MAX_VIDEO_ASPECT, Math.max(MIN_VIDEO_ASPECT, imageWidth / imageHeight));
  const snap = (n: number) => Math.max(16, Math.round(n / 16) * 16);
  const height = Math.sqrt(VIDEO_PIXEL_BUDGET / aspect);
  return { width: snap(height * aspect), height: snap(height) };
}

/**
 * The upright size of the stored photo, or null when it cannot be read. Phone
 * photos are often stored sideways with an EXIF orientation that ComfyUI's
 * LoadImage applies, so orientations 5-8 (the quarter turns) swap the sides.
 */
async function storedPhotoSize(raw: Buffer): Promise<{ width: number; height: number } | null> {
  try {
    const meta = await sharp(decrypt(raw)).metadata();
    if (!meta.width || !meta.height) return null;
    const turned = (meta.orientation ?? 1) >= 5;
    return turned ? { width: meta.height, height: meta.width } : { width: meta.width, height: meta.height };
  } catch (err) {
    console.error('Could not measure the start frame; using the workflow size:', err);
    return null;
  }
}

/**
 * The receiver's image-to-video endpoint — `photoExportUrl` in config. It takes
 * the raw image bytes as the POST body with the prompt and start-frame name in
 * the query string, and answers with the queued ComfyUI job.
 */
function videoGenTarget(
  filename: string,
  prompt: string,
  frames: number | null,
  size: { width: number; height: number } | null
): string | null {
  const query: Record<string, string> = { prompt, name: filename };
  // Omitted entirely when no duration was asked for, so the workflow's own
  // default length stands rather than this route inventing one.
  if (frames !== null) query['length'] = String(frames);
  // Likewise the frame size: a photo that could not be measured gets the
  // workflow's own, which is how every job was sized before.
  if (size) {
    query['width'] = String(size.width);
    query['height'] = String(size.height);
  }
  return receiverUrl('/generate', query);
}

/**
 * How long to wait for the receiver to accept a job. It has to take the image
 * bytes and hand them to ComfyUI before it answers, so this is generous — but
 * without it a receiver that accepts the connection and then stalls would hang
 * the request until the OS gives up, leaving the UI with no answer at all.
 */
const RECEIVER_TIMEOUT_MS = 60_000;

/**
 * Turns a failed fetch into something worth showing a user. Node wraps socket
 * failures in a TypeError whose `cause` carries the real code, so the specific
 * problem — host not found, nothing listening, connection dropped — is only
 * visible one level down.
 */
function transportFailure(err: unknown): { status: number; error: string } {
  const e = err as { name?: string; code?: string; cause?: { code?: string; message?: string } };
  const code = e?.cause?.code ?? e?.code ?? '';

  // fetch() rejects with an AbortError when the AbortSignal.timeout fires.
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return {
      status: 504,
      error: `The receiver did not answer within ${RECEIVER_TIMEOUT_MS / 1000}s. The job may still have been queued — check ComfyUI before retrying.`,
    };
  }

  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return { status: 502, error: 'Cannot find the receiver — check the tunnel address is still valid.' };
    case 'ECONNREFUSED':
      return { status: 502, error: 'The receiver refused the connection — is it running?' };
    case 'ETIMEDOUT':
      return { status: 504, error: 'Timed out connecting to the receiver — the machine may be asleep or offline.' };
    case 'ECONNRESET':
    case 'EPIPE':
    case 'UND_ERR_SOCKET':
      return { status: 502, error: 'The connection to the receiver dropped mid-request. Try again.' };
    default:
      break;
  }

  if (/certificate|self.signed|CERT_/i.test(code)) {
    return { status: 502, error: 'The receiver rejected the TLS handshake (certificate problem).' };
  }

  const detail = code || e?.cause?.message || (err instanceof Error ? err.message : '');
  return {
    status: 502,
    error: detail ? `Could not reach the receiver (${detail})` : 'Could not reach the receiver.',
  };
}

/** What the receiver answers with when it has queued a job. */
interface QueuedJob {
  promptId: string | null;
  seed: number | null;
  queueNumber: number | null;
}

type RelayResult = { ok: true; job: QueuedJob } | { ok: false; status: number; error: string };

/**
 * The stored photo, exactly as stored — still encrypted at rest, no decryption
 * on the way out — so decrypting it is the receiver's job.
 */
async function readStoredPhoto(
  filename: string
): Promise<{ ok: true; data: Buffer; contentType: string } | { ok: false; status: number; error: string }> {
  try {
    // Raw, not downloadBlob(): the stored ciphertext is what goes over the wire.
    const { raw, contentType } = await downloadBlobRaw(filename);
    return { ok: true, data: raw, contentType };
  } catch (err: any) {
    // A storage failure is not a receiver failure — say which one broke.
    if (err?.statusCode === 404) return { ok: false, status: 404, error: 'Photo not found' };
    console.error('Generation could not read the photo:', err);
    return { ok: false, status: 502, error: 'Could not read the photo from storage' };
  }
}

/**
 * Posts the image bytes to one of the receiver's queueing endpoints and reads
 * back the job it queued. Shared by video and image generation — they differ
 * only in which url they address and what they put in its query string.
 *
 * The relay runs on the server rather than in the browser because the receiver
 * sends no CORS headers, so a fetch straight from the page could read neither
 * the blob nor the reply.
 */
async function queueOnReceiver(target: string, data: Buffer, contentType: string): Promise<RelayResult> {
  try {
    const response = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(data.length),
        // Dev tunnels answer an unrecognised client with an interstitial page
        // instead of forwarding the request; this opts out of it.
        'X-Tunnel-Skip-AntiPhishing-Page': 'true',
      },
      body: new Uint8Array(data),
      // A dev tunnel that is not anonymously accessible answers with a redirect
      // to a sign-in page. Following it would return a cheerful 200 of HTML and
      // look like a queued job, so treat any redirect as a failure.
      redirect: 'manual',
      signal: AbortSignal.timeout(RECEIVER_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      console.error('Generation redirected to', response.headers.get('location'));
      return { ok: false, status: 502, error: 'Receiver requires sign-in — make the tunnel public' };
    }

    if (!response.ok) {
      const reason = await receiverError(response);
      console.error('Generation failed:', response.status, reason);
      return { ok: false, status: 502, error: reason };
    }

    // The receiver answers with the queued ComfyUI job; pass the identifiers on
    // so the job can be found in ComfyUI without re-deriving them here.
    const job = (await response.json().catch(() => null)) as
      | { prompt_id?: string; seed?: number; queue_number?: number }
      | null;

    return {
      ok: true,
      job: {
        promptId: job?.prompt_id ?? null,
        seed: job?.seed ?? null,
        queueNumber: job?.queue_number ?? null,
      },
    };
  } catch (err) {
    const failure = transportFailure(err);
    console.error('Generation transport error:', failure.error, err);
    return { ok: false, status: failure.status, error: failure.error };
  }
}

/**
 * The entity a job's finished assets will be attached to. Optional: a job queued
 * without one still runs, it just isn't collected automatically — so a missing
 * entityId is not an error, but one that isn't the caller's is.
 */
async function resolveTargetEntity(
  req: Request
): Promise<{ ok: true; entity: Entity | null } | { ok: false; error: string }> {
  const entityId = typeof req.body?.entityId === 'string' ? req.body.entityId.trim() : '';
  if (!entityId) return { ok: true, entity: null };
  const entity = await readOwnedItem<Entity>(entitiesContainer, entityId, entityId, req);
  if (!entity) return { ok: false, error: 'Entity not found' };
  return { ok: true, entity };
}

/**
 * Records a queued job so the collector can pull its output back onto the
 * entity. A failure here leaves the generation running but uncollected, which is
 * worth saying in the log and not worth failing the request over.
 */
async function trackQueuedJob(
  promptId: string | null,
  kind: 'video' | 'images',
  entity: Entity | null,
  req: Request,
  extra: { startImage: string; requestedCount?: number; frames?: number | null }
): Promise<boolean> {
  if (!promptId || !entity) return false;
  try {
    await trackJob({
      promptId,
      kind,
      entityId: entity.id,
      entityName: entity.name,
      seriesId: entity.seriesId,
      owner: req.user!.email,
      ...extra,
    });
    return true;
  } catch (err) {
    console.error('Could not track generation job', promptId, err);
    return false;
  }
}

/**
 * The stored photo this job starts from, or the reason it cannot be used. Both
 * generators take one gallery photo by its stored url; blobs are named
 * `<uuid><ext>`, so anything with a path separator in it did not come from us.
 */
function startFrameName(url: unknown): { ok: true; filename: string } | { ok: false; error: string } {
  const filename = (typeof url === 'string' ? url : '').split('/').pop() ?? '';
  if (!/^[A-Za-z0-9._-]+$/.test(filename)) return { ok: false, error: 'Invalid photo url' };
  if (isVideoUrl(filename)) return { ok: false, error: 'Only photos can be used as a start frame' };
  return { ok: true, filename };
}

/**
 * POST /api/upload/generate-video  { url, prompt, durationSeconds? }
 *   →  { promptId, seed, queueNumber, frames }
 *
 * Queues an image-to-video job on the external receiver, using one stored photo
 * as the start frame. See queueOnReceiver() for how the bytes get there.
 */
router.post('/generate-video', async (req: Request, res: Response) => {
  const source = startFrameName(req.body?.url);
  if (!source.ok) {
    res.status(400).json({ error: source.error });
    return;
  }
  const filename = source.filename;

  const destination = await resolveTargetEntity(req);
  if (!destination.ok) {
    res.status(404).json({ error: destination.error });
    return;
  }
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';

  if (!prompt) {
    res.status(400).json({ error: 'A prompt is required' });
    return;
  }
  if (prompt.length > MAX_VIDEO_PROMPT_LENGTH) {
    res.status(400).json({ error: `Prompt must be ${MAX_VIDEO_PROMPT_LENGTH} characters or fewer` });
    return;
  }

  const rawSeconds = req.body?.durationSeconds;
  let frames: number | null = null;
  if (rawSeconds !== undefined && rawSeconds !== null && rawSeconds !== '') {
    const seconds = Number(rawSeconds);
    if (!Number.isFinite(seconds) || seconds < MIN_VIDEO_SECONDS || seconds > MAX_VIDEO_SECONDS) {
      res.status(400).json({
        error: `Duration must be between ${MIN_VIDEO_SECONDS} and ${MAX_VIDEO_SECONDS} seconds`,
      });
      return;
    }
    frames = framesForSeconds(seconds);
  }

  // Checked before storage is touched, so a missing receiver costs no download.
  if (!videoGenTarget(filename, prompt, frames, null)) {
    res.status(503).json({ error: 'No video receiver configured (photoExportUrl)' });
    return;
  }

  const photo = await readStoredPhoto(filename);
  if (!photo.ok) {
    res.status(photo.status).json({ error: photo.error });
    return;
  }

  const imageSize = await storedPhotoSize(photo.data);
  const size = imageSize && videoSizeForImage(imageSize.width, imageSize.height);
  const target = videoGenTarget(filename, prompt, frames, size)!;

  const result = await queueOnReceiver(target, photo.data, photo.contentType);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  // The frame has been relayed; if it was a scratch capture it is done with.
  await releaseFrameToJob(req.user!.email, filename);

  const tracked = await trackQueuedJob(result.job.promptId, 'video', destination.entity, req, {
    startImage: filename,
    frames,
  });

  res.json({ ...result.job, frames, tracked });
});


/** Prompts travel to the receiver in a query string, so both are bounded. */
const MAX_IMAGE_PROMPT_LENGTH = 2000;

/** Images per run. The receiver's own default is 3; its ceiling is 12. */
const DEFAULT_IMAGE_COUNT = 3;
const MAX_IMAGE_COUNT = 12;

/**
 * The advanced settings the receiver's /faceid workflow will take, and the range
 * each is accepted in. Everything here is optional: a field left out keeps the
 * workflow's own value rather than this route inventing one. Keyed by the name
 * the request body uses, valued by the receiver's snake_case query parameter.
 */
const IMAGE_GEN_NUMBERS: Record<string, { param: string; min: number; max: number; integer: boolean }> = {
  width: { param: 'width', min: 64, max: 2048, integer: true },
  height: { param: 'height', min: 64, max: 2048, integer: true },
  steps: { param: 'steps', min: 1, max: 150, integer: true },
  cfg: { param: 'cfg', min: 0, max: 30, integer: false },
  seed: { param: 'seed', min: 0, max: 4294967295, integer: true },
};

/** Treats an absent, null, or empty value as "not asked for" rather than as 0. */
function omitted(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * The receiver's IPAdapter FaceID endpoint — the same `photoExportUrl` base as
 * /generate. It takes the raw image bytes as the POST body with the prompt and
 * every setting in the query string, and answers with the queued ComfyUI job.
 */
function imageGenTarget(query: URLSearchParams): string | null {
  return receiverUrl('/faceid', Object.fromEntries(query));
}

/**
 * Queues `count` single-image jobs on the receiver and answers the request.
 *
 * Each image is its own ComfyUI job with a batch size of 1. One job with a large
 * batch_size holds every latent in VRAM at once and runs the GPU out of memory;
 * separate jobs run one after another and only ever need room for one image.
 * The top-level promptId/seed/queueNumber are the first job's, and `count` is
 * how many were actually queued — if the receiver fails partway, the jobs it
 * already accepted are reported with `error` rather than failing the request,
 * since retrying would queue those again.
 */
async function queueEachImage(
  req: Request,
  res: Response,
  opts: {
    count: number;
    filename: string;
    photo: { data: Buffer; contentType: string };
    entity: Entity | null;
    /** The receiver url for the i-th job, already carrying batch_size=1. */
    target: (i: number) => string;
  }
): Promise<void> {
  const jobs: { promptId: string | null; seed: number | null; queueNumber: number | null; tracked: boolean }[] = [];
  let failure: { status: number; error: string } | null = null;

  for (let i = 0; i < opts.count; i++) {
    const result = await queueOnReceiver(opts.target(i), opts.photo.data, opts.photo.contentType);
    if (!result.ok) {
      failure = { status: result.status, error: result.error };
      break;
    }
    const tracked = await trackQueuedJob(result.job.promptId, 'images', opts.entity, req, {
      startImage: opts.filename,
      requestedCount: 1,
    });
    jobs.push({ ...result.job, tracked });
  }

  if (jobs.length === 0) {
    res.status(failure!.status).json({ error: failure!.error });
    return;
  }

  await releaseFrameToJob(req.user!.email, opts.filename);

  const { promptId, seed, queueNumber } = jobs[0];
  res.json({
    promptId,
    seed,
    queueNumber,
    count: jobs.length,
    tracked: jobs.some(j => j.tracked),
    jobs,
    ...(failure && { error: failure.error }),
  });
}

/**
 * POST /api/upload/generate-images
 *   { url, prompt, count?, negativePrompt?, width?, height?, steps?, cfg?, seed? }
 *   →  { promptId, seed, queueNumber, count, tracked, jobs, error? }
 *
 * Queues a batch of stills on the external receiver, keeping the face from one
 * stored photo (IPAdapter FaceID) and following the prompt for everything else.
 * The same relay as /generate-video, addressed at the receiver's /faceid.
 *
 * Each image is its own job; see queueEachImage().
 */
router.post('/generate-images', async (req: Request, res: Response) => {
  const source = startFrameName(req.body?.url);
  if (!source.ok) {
    res.status(400).json({ error: source.error });
    return;
  }
  const filename = source.filename;

  const destination = await resolveTargetEntity(req);
  if (!destination.ok) {
    res.status(404).json({ error: destination.error });
    return;
  }
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';

  if (!prompt) {
    res.status(400).json({ error: 'A prompt is required' });
    return;
  }
  if (prompt.length > MAX_IMAGE_PROMPT_LENGTH) {
    res.status(400).json({ error: `Prompt must be ${MAX_IMAGE_PROMPT_LENGTH} characters or fewer` });
    return;
  }

  const negativePrompt =
    typeof req.body?.negativePrompt === 'string' ? req.body.negativePrompt.trim() : '';
  if (negativePrompt.length > MAX_IMAGE_PROMPT_LENGTH) {
    res.status(400).json({
      error: `Negative prompt must be ${MAX_IMAGE_PROMPT_LENGTH} characters or fewer`,
    });
    return;
  }

  let count = DEFAULT_IMAGE_COUNT;
  if (!omitted(req.body?.count)) {
    count = Number(req.body.count);
    if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGE_COUNT) {
      res.status(400).json({ error: `Number of images must be between 1 and ${MAX_IMAGE_COUNT}` });
      return;
    }
  }

  const query = new URLSearchParams({ prompt, name: filename, batch_size: '1' });
  // Sent only when it has something in it — an empty one would replace the
  // workflow's own negative prompt with nothing.
  if (negativePrompt) query.set('negative_prompt', negativePrompt);

  for (const [field, spec] of Object.entries(IMAGE_GEN_NUMBERS)) {
    const raw = req.body?.[field];
    if (omitted(raw)) continue;
    const value = Number(raw);
    const valid = spec.integer ? Number.isInteger(value) : Number.isFinite(value);
    if (!valid || value < spec.min || value > spec.max) {
      res.status(400).json({ error: `${field} must be between ${spec.min} and ${spec.max}` });
      return;
    }
    query.set(spec.param, String(value));
  }

  if (!imageGenTarget(query)) {
    res.status(503).json({ error: 'No image receiver configured (photoExportUrl)' });
    return;
  }

  const photo = await readStoredPhoto(filename);
  if (!photo.ok) {
    res.status(photo.status).json({ error: photo.error });
    return;
  }

  // A fixed seed would make every job draw the same image, so each one after the
  // first steps it on by one — still reproducible, but no longer identical.
  const seedSpec = IMAGE_GEN_NUMBERS['seed'];
  const baseSeed = query.has('seed') ? Number(query.get('seed')) : null;

  await queueEachImage(req, res, {
    count,
    filename,
    photo,
    entity: destination.entity,
    target: i => {
      if (baseSeed !== null) query.set('seed', String((baseSeed + i) % (seedSpec.max + 1)));
      return imageGenTarget(query)!;
    },
  });
});


/**
 * Edits per clothes-swap run. Each one is a full Flux.2 sampling pass at about a
 * megapixel, queued as its own job so only one is on the GPU at a time.
 */
const DEFAULT_SWAP_COUNT = 8;
const MAX_SWAP_COUNT = 8;

/**
 * POST /api/upload/clothes-swap  { url, prompt, count? }
 *   →  { promptId, seed, queueNumber, count, tracked, jobs, error? }
 *
 * Queues an instruction edit of one stored photo on the receiver's
 * /clothes-swap: the prompt says what to change — clothing, pose, background —
 * and the person stays. The same relay as /generate-images; the edits come back
 * through the collector like any other batch of stills. Each edit is its own
 * job; see queueEachImage().
 */
router.post('/clothes-swap', async (req: Request, res: Response) => {
  const source = startFrameName(req.body?.url);
  if (!source.ok) {
    res.status(400).json({ error: source.error });
    return;
  }
  const filename = source.filename;

  const destination = await resolveTargetEntity(req);
  if (!destination.ok) {
    res.status(404).json({ error: destination.error });
    return;
  }
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';

  if (!prompt) {
    res.status(400).json({ error: 'A prompt is required' });
    return;
  }
  if (prompt.length > MAX_IMAGE_PROMPT_LENGTH) {
    res.status(400).json({ error: `Prompt must be ${MAX_IMAGE_PROMPT_LENGTH} characters or fewer` });
    return;
  }

  let count = DEFAULT_SWAP_COUNT;
  if (!omitted(req.body?.count)) {
    count = Number(req.body.count);
    if (!Number.isInteger(count) || count < 1 || count > MAX_SWAP_COUNT) {
      res.status(400).json({ error: `Number of images must be between 1 and ${MAX_SWAP_COUNT}` });
      return;
    }
  }

  const target = receiverUrl('/clothes-swap', { prompt, name: filename, batch_size: '1' });
  if (!target) {
    res.status(503).json({ error: 'No image receiver configured (photoExportUrl)' });
    return;
  }

  const photo = await readStoredPhoto(filename);
  if (!photo.ok) {
    res.status(photo.status).json({ error: photo.error });
    return;
  }

  await queueEachImage(req, res, {
    count,
    filename,
    photo,
    entity: destination.entity,
    target: () => target,
  });
});


/** Reading or cancelling a queue entry is a small call — no image bytes move. */
const QUEUE_TIMEOUT_MS = 30_000;

/** One queue entry as the receiver reports it (receiver/server.py). */
interface ReceiverJob {
  prompt_id?: string;
  queue_number?: number | null;
  start_image?: string | null;
  mine?: boolean;
  queued_at?: string | null;
  started_at?: string | null;
  position?: number;
  elapsed_seconds?: number;
  percent_complete?: number | null;
  estimated_total_seconds?: number | null;
  eta_seconds?: number | null;
  starts_in_seconds?: number | null;
  settings?: Record<string, number>;
  progress_source?: string;
  progress?: {
    source?: string;
    percent_complete?: number;
    steps_done?: number;
    steps_total?: number;
    updated_seconds_ago?: number | null;
    current_node?: {
      id?: string;
      class_type?: string | null;
      value?: number | null;
      max?: number | null;
    };
  };
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Step-level progress off the receiver's websocket feed. Absent for a job the
 * receiver did not queue — ComfyUI addresses progress to the submitting client
 * — so a job with no counts is normal, not an error.
 */
function toProgress(raw: ReceiverJob['progress']): GenerationJobProgress | null {
  if (!raw) return null;
  const total = num(raw.steps_total);
  if (total === null || total <= 0) return null;
  const node = raw.current_node;
  return {
    source: typeof raw.source === 'string' ? raw.source : 'websocket',
    percentComplete: num(raw.percent_complete) ?? 0,
    stepsDone: num(raw.steps_done) ?? 0,
    stepsTotal: total,
    updatedSecondsAgo: num(raw.updated_seconds_ago),
    currentNode: node?.id
      ? {
          id: String(node.id),
          classType: typeof node.class_type === 'string' ? node.class_type : null,
          value: num(node.value),
          max: num(node.max),
        }
      : null,
  };
}

/** The receiver's own word on where a percentage came from. */
function toProgressSource(raw: string | undefined): GenerationJob['progressSource'] {
  return raw === 'websocket' || raw === 'elapsed-estimate' || raw === 'unknown' ? raw : null;
}

function toJob(raw: ReceiverJob, state: 'running' | 'pending'): GenerationJob {
  const s = raw.settings ?? {};
  return {
    promptId: raw.prompt_id ?? '',
    queueNumber: num(raw.queue_number),
    state,
    startImage: raw.start_image ?? null,
    // The receiver echoes a prompt back for its own jobs; it is dropped here so
    // it never reaches the queue screen.
    mine: raw.mine === true,
    queuedAt: raw.queued_at ?? null,
    startedAt: raw.started_at ?? null,
    settings: {
      ...(num(s['width']) !== null && { width: s['width'] }),
      ...(num(s['height']) !== null && { height: s['height'] }),
      ...(num(s['length']) !== null && { length: s['length'] }),
      ...(num(s['fps']) !== null && { fps: s['fps'] }),
      ...(num(s['steps']) !== null && { steps: s['steps'] }),
      ...(num(s['cfg']) !== null && { cfg: s['cfg'] }),
      ...(num(s['seed']) !== null && { seed: s['seed'] }),
      ...(num(s['batch_size']) !== null && { batchSize: s['batch_size'] }),
    },
    position: num(raw.position),
    elapsedSeconds: num(raw.elapsed_seconds),
    percentComplete: num(raw.percent_complete),
    progress: toProgress(raw.progress),
    progressSource: state === 'running' ? toProgressSource(raw.progress_source) : null,
    estimatedTotalSeconds: num(raw.estimated_total_seconds),
    etaSeconds: num(raw.eta_seconds),
    startsInSeconds: num(raw.starts_in_seconds),
  };
}

/**
 * GET /api/upload/generation-jobs           ->  { jobs: TrackedGenerationJob[] }
 * GET /api/upload/generation-jobs?entityId= ->  the outstanding ones for one entity
 *
 * The jobs this server queued for the caller and is waiting on, with what
 * became of each. Unlike /generation-queue this is our own record rather than
 * the receiver's: it survives the receiver restarting, and it says whether the
 * finished assets made it onto an entity.
 *
 * Passing `entityId` also nudges the collector to check those jobs immediately,
 * so an entity screen that polls this sees its new photos as soon as they exist
 * rather than at the next poll interval.
 */
router.get('/generation-jobs', async (req: Request, res: Response) => {
  try {
    const owner = req.user!.email;
    const entityId = typeof req.query['entityId'] === 'string' ? req.query['entityId'].trim() : '';

    if (!entityId) {
      res.json({ jobs: await listJobsForOwner(owner) });
      return;
    }

    const outstanding = await listOutstandingJobsForEntity(owner, entityId);
    const jobs: TrackedGenerationJob[] = [];
    for (const job of outstanding) {
      // Collected in the request so the answer reflects what is on the entity
      // now, not what was true one poll interval ago.
      jobs.push(await collectJobNow(job).catch(() => job));
    }
    res.json({ jobs });
  } catch (err) {
    console.error('Error reading generation jobs:', err);
    res.status(500).json({ error: 'Failed to read generation jobs' });
  }
});

/**
 * DELETE /api/upload/generation-jobs  ->  { cleared: number }
 *
 * Forgets all of the caller's finished jobs (collected, failed or gone), not
 * only the ones the queue screen has loaded. Outstanding jobs are untouched.
 */
router.delete('/generation-jobs', async (req: Request, res: Response) => {
  try {
    const cleared = await forgetFinishedJobsForOwner(req.user!.email);
    res.json({ cleared });
  } catch (err) {
    console.error('Error clearing finished generation jobs:', err);
    res.status(500).json({ error: 'Failed to clear finished jobs' });
  }
});

/**
 * DELETE /api/upload/generation-jobs/:promptId
 *
 * Stops waiting on a job. This only forgets our own record — anything already
 * running on the receiver keeps running (cancel that with /generation-queue).
 */
router.delete('/generation-jobs/:promptId', async (req: Request, res: Response) => {
  const promptId = String(req.params['promptId'] ?? '').trim();
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(promptId)) {
    res.status(400).json({ error: 'Invalid prompt id' });
    return;
  }
  try {
    const job = await readJob(promptId);
    if (!job || job.owner !== req.user!.email) {
      res.status(404).json({ error: 'No such job' });
      return;
    }
    await forgetJob(promptId);
    res.status(204).send();
  } catch (err) {
    console.error('Error dismissing generation job:', err);
    res.status(500).json({ error: 'Failed to dismiss the job' });
  }
});

/**
 * GET /api/upload/generation-queue  ->  GenerationQueueStatus
 *
 * What the receiver has queued right now: the running job with a progress
 * estimate, then everything waiting behind it. Relayed through the server for
 * the same reason /generate-video is — the receiver sends no CORS headers.
 */
router.get('/generation-queue', async (_req: Request, res: Response) => {
  const target = receiverUrl('/queue');
  if (!target) {
    res.status(503).json({ error: 'No video receiver configured (photoExportUrl)' });
    return;
  }

  try {
    const response = await fetch(target, {
      headers: RECEIVER_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(QUEUE_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      res.status(502).json({ error: 'Receiver requires sign-in — make the tunnel public' });
      return;
    }
    if (!response.ok) {
      const reason = await receiverError(response);
      console.error('Queue status failed:', response.status, reason);
      res.status(502).json({ error: reason });
      return;
    }

    const body = (await response.json().catch(() => null)) as any;
    if (!body || typeof body !== 'object') {
      res.status(502).json({ error: 'The receiver sent an unreadable queue status' });
      return;
    }

    // Running first, then the pending items in queue order: one list is what the
    // screen renders, and the running job is always the head of the line.
    const running: ReceiverJob[] = Array.isArray(body.running) ? body.running : [];
    const pending: ReceiverJob[] = Array.isArray(body.pending) ? body.pending : [];
    const jobs = [
      ...running.map((j) => toJob(j, 'running')),
      ...pending.map((j) => toJob(j, 'pending')),
    ].filter((j) => j.promptId);

    const status: GenerationQueueStatus = {
      counts: {
        running: num(body.counts?.running) ?? running.length,
        pending: num(body.counts?.pending) ?? pending.length,
        total: num(body.counts?.total) ?? jobs.length,
      },
      jobs,
      queue: {
        percentComplete: num(body.queue?.percent_complete) ?? 0,
        estimatedSecondsRemaining: num(body.queue?.estimated_seconds_remaining) ?? 0,
        idle: body.queue?.idle === true || jobs.length === 0,
      },
      estimateBasis: {
        secondsPerFrame: num(body.estimate_basis?.seconds_per_frame) ?? 0,
        measured: body.estimate_basis?.measured === true,
        note: typeof body.estimate_basis?.note === 'string' ? body.estimate_basis.note : '',
      },
      progressFeed: {
        connected: body.progress_feed?.connected === true,
        messages: num(body.progress_feed?.messages),
        error: typeof body.progress_feed?.error === 'string' ? body.progress_feed.error : null,
        note: typeof body.progress_feed?.note === 'string' ? body.progress_feed.note : '',
      },
    };

    res.json(status);
  } catch (err) {
    const failure = transportFailure(err);
    console.error('Queue status transport error:', failure.error, err);
    res.status(failure.status).json({ error: failure.error });
  }
});

/**
 * DELETE /api/upload/generation-queue/:promptId  ->  GenerationCancelResult
 *
 * Takes one job out of the queue. The receiver decides how: a job still waiting
 * is deleted, the one running is interrupted. Its 404 (no such job) and 409
 * (already finished) are passed through as they are — both mean "nothing to
 * cancel", and the screen says which.
 */
router.delete('/generation-queue/:promptId', async (req: Request, res: Response) => {
  const promptId = String(req.params['promptId'] ?? '').trim();
  // Prompt ids are ComfyUI uuids; anything else never came from a queue listing.
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(promptId)) {
    res.status(400).json({ error: 'Invalid prompt id' });
    return;
  }

  const target = receiverUrl('/cancel', { prompt_id: promptId });
  if (!target) {
    res.status(503).json({ error: 'No video receiver configured (photoExportUrl)' });
    return;
  }

  try {
    const response = await fetch(target, {
      method: 'POST',
      headers: RECEIVER_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(QUEUE_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      res.status(502).json({ error: 'Receiver requires sign-in — make the tunnel public' });
      return;
    }
    if (!response.ok) {
      const reason = await receiverError(response);
      console.error('Cancel failed:', promptId, response.status, reason);
      // 404/409 are the receiver's verdict on this job, not a relay failure.
      const status = response.status === 404 || response.status === 409 ? response.status : 502;
      res.status(status).json({ error: reason });
      return;
    }

    const body = (await response.json().catch(() => null)) as
      | { prompt_id?: string; cancelled?: boolean; action?: string }
      | null;

    const result: GenerationCancelResult = {
      promptId: body?.prompt_id ?? promptId,
      cancelled: body?.cancelled !== false,
      action: body?.action ?? null,
    };
    res.json(result);
  } catch (err) {
    const failure = transportFailure(err);
    console.error('Cancel transport error:', failure.error, err);
    res.status(failure.status).json({ error: failure.error });
  }
});

export default router;
