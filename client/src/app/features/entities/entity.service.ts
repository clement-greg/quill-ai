import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Observable, Subject, defer, map, retry, switchMap, tap, throwError, timeout, timer } from 'rxjs';
import { Entity, EntityPhoto } from '@shared/models/entity.model';
import { TrackedGenerationJob } from '@shared/models/generation-job.model';

/**
 * Backstop for a receiver request (video or images). The server waits up to 60s
 * on the receiver before answering, so this only fires when the request itself
 * is stuck.
 */
const GENERATION_REQUEST_TIMEOUT_MS = 75_000;

/** Extra attempts a receiver request gets after a 502 before the failure is reported. */
const GENERATION_BAD_GATEWAY_RETRIES = 2;
const GENERATION_RETRY_DELAY_MS = 1_500;

/**
 * Re-sends a receiver request that came back 502. The tunnel to the receiver
 * drops requests now and then and a second try usually gets through. Only 502
 * is retried: a timeout may already have queued the job on the far side, and
 * anything else is either the request being wrong or a reason worth showing.
 */
function retryBadGateway<T>() {
  return retry<T>({
    count: GENERATION_BAD_GATEWAY_RETRIES,
    delay: (err: unknown) =>
      err instanceof HttpErrorResponse && err.status === 502
        ? timer(GENERATION_RETRY_DELAY_MS)
        : throwError(() => err),
  });
}

/** The queued ComfyUI job the receiver reports back for an image-to-video request. */
export interface VideoGenJob {
  promptId: string | null;
  seed: number | null;
  queueNumber: number | null;
  /** Frame count the duration was snapped to, or null when none was requested. */
  frames: number | null;
  /**
   * True when the server is now watching this job and will attach the finished
   * clip to the entity by itself. False means it ran but nobody is waiting.
   */
  tracked: boolean;
}

/** What a batch of receiver-generated stills is asked for; see PhotoGenResult. */
export interface PhotoGenRequest {
  prompt: string;
  count: number;
  negativePrompt?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  seed?: number;
}

/** The queued ComfyUI job the receiver reports back for an image batch. */
export interface PhotoGenJob {
  promptId: string | null;
  seed: number | null;
  queueNumber: number | null;
  /**
   * Images actually queued. Each is its own ComfyUI job, so this can be fewer
   * than asked for when the receiver failed partway — see `error`.
   */
  count: number;
  /** See VideoGenJob.tracked. True when any of the jobs is being collected. */
  tracked: boolean;
  /** Why the remaining images were not queued, when some were. */
  error?: string;
}

/** What a clothes-swap edit is asked for; see ClothesSwapResult. */
export interface ClothesSwapRequest {
  prompt: string;
  count: number;
}

export interface ChapterAppearance {
  id: string;
  title: string;
  sortOrder?: number;
  bookId: string;
  bookTitle: string;
  imageUrl?: string;
  imageThumbnailUrl?: string;
}

@Injectable({ providedIn: 'root' })
export class EntityService {
  private http = inject(HttpClient);
  private readonly apiUrl = '/api/entities';

  private readonly updatedSubject = new Subject<Entity>();
  /** Every entity saved through update(), so open text can follow a rename. */
  readonly updated$ = this.updatedSubject.asObservable();

  getAll(): Observable<Entity[]> {
    return this.http.get<Entity[]>(this.apiUrl);
  }

  getBySeries(seriesId: string): Observable<Entity[]> {
    return this.http.get<Entity[]>(`${this.apiUrl}/series/${seriesId}`);
  }

  getArchivedBySeries(seriesId: string): Observable<Entity[]> {
    return this.http.get<Entity[]>(`${this.apiUrl}/series/${seriesId}/archived`);
  }

  getById(id: string): Observable<Entity> {
    return this.http.get<Entity>(`${this.apiUrl}/${id}`);
  }

  create(entity: Entity): Observable<Entity> {
    return this.http.post<Entity>(this.apiUrl, entity);
  }

  update(entity: Entity): Observable<Entity> {
    return this.http.put<Entity>(`${this.apiUrl}/${entity.id}`, entity)
      .pipe(tap(saved => this.updatedSubject.next(saved)));
  }

  delete(id: string): Observable<void> {
    return this.http.delete<void>(`${this.apiUrl}/${id}`);
  }

  archive(id: string): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${id}/archive`, {});
  }

  unarchive(id: string): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${id}/unarchive`, {});
  }

  softDelete(id: string): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${id}/soft-delete`, {});
  }

  restoreDelete(id: string): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${id}/restore-delete`, {});
  }

  getAllArchived(): Observable<Entity[]> {
    return this.http.get<Entity[]>(`${this.apiUrl}/archived`);
  }

  /**
   * Uploads one file, retrying once if the request dies in transit. A body that
   * arrives truncated (server code TRUNCATED_UPLOAD) or a request that never
   * reached the server at all usually succeeds on a second attempt — on iOS the
   * first try is often what forces an iCloud-backed photo to materialise.
   */
  uploadThumbnail(file: File): Observable<{ url: string; thumbnailUrl: string }> {
    return defer(() => {
      const formData = new FormData();
      formData.append('file', file);
      return this.http.post<{ url: string; thumbnailUrl: string }>('/api/upload', formData);
    }).pipe(
      retry({
        count: 1,
        delay: (err: HttpErrorResponse) => {
          const retryable = err.status === 0 || err.error?.code === 'TRUNCATED_UPLOAD';
          if (!retryable) return throwError(() => err);
          return timer(600);
        },
      })
    );
  }

  /**
   * Stores one frame captured from a video so a generator can be pointed at it,
   * and answers with its url. Scratch storage, not gallery media: the server
   * keeps only the caller's newest frame, so this also discards the last one.
   * See POST /api/upload/frame.
   */
  uploadFrame(file: File): Observable<{ url: string }> {
    const formData = new FormData();
    formData.append('file', file);
    return this.http.post<{ url: string }>('/api/upload/frame', formData);
  }

  /**
   * Throws away the captured frame, for when the user closes the generate
   * dialog without queueing anything. A queued job clears its own frame
   * server-side, so this is only the abandoned path.
   */
  discardFrame(): Observable<void> {
    return this.http.delete<void>('/api/upload/frame');
  }

  /**
   * Queues an image-to-video job on the external receiver, using one stored
   * photo as the start frame. The photo is relayed exactly as stored — still
   * encrypted — so the receiver decrypts it. See POST /api/upload/generate-video.
   */
  generateVideo(
    url: string,
    prompt: string,
    durationSeconds: number,
    entityId?: string
  ): Observable<VideoGenJob> {
    return this.http
      .post<VideoGenJob>('/api/upload/generate-video', { url, prompt, durationSeconds, entityId })
      .pipe(
        // The server gives the receiver 60s and then answers, so anything past
        // this is the request itself hanging. Without it a stalled connection
        // leaves the UI waiting with no toast either way.
        timeout(GENERATION_REQUEST_TIMEOUT_MS),
        retryBadGateway()
      );
  }

  /**
   * Queues a batch of stills on the external receiver, keeping the face from one
   * stored photo. Relayed for the same reasons as generateVideo() — the photo
   * goes over still encrypted and the receiver sends no CORS headers.
   * See POST /api/upload/generate-images.
   */
  generateImagesFromPhoto(
    url: string,
    request: PhotoGenRequest,
    entityId?: string
  ): Observable<PhotoGenJob> {
    return this.http
      .post<PhotoGenJob>('/api/upload/generate-images', { url, ...request, entityId })
      .pipe(timeout(GENERATION_REQUEST_TIMEOUT_MS), retryBadGateway());
  }

  /**
   * Queues a clothes-swap edit of one stored photo on the external receiver —
   * the prompt changes clothing, pose or background and the person stays.
   * Relayed like generateImagesFromPhoto(). See POST /api/upload/clothes-swap.
   */
  clothesSwap(url: string, request: ClothesSwapRequest, entityId?: string): Observable<PhotoGenJob> {
    return this.http
      .post<PhotoGenJob>('/api/upload/clothes-swap', { url, ...request, entityId })
      .pipe(timeout(GENERATION_REQUEST_TIMEOUT_MS), retryBadGateway());
  }

  /**
   * The generation jobs still outstanding for one entity. Asking also prompts the
   * server to check them, so a job that has just finished is collected and its
   * assets are on the entity by the time the next reload runs.
   */
  getOutstandingJobs(entityId: string): Observable<{ jobs: TrackedGenerationJob[] }> {
    return this.http.get<{ jobs: TrackedGenerationJob[] }>('/api/upload/generation-jobs', {
      params: { entityId },
    });
  }

  generatePersonality(entityId: string, basicDescription: string): Observable<{ personality: string }> {
    return this.http.post<{ personality: string }>(`${this.apiUrl}/${entityId}/generate-personality`, { basicDescription });
  }

  generateBiography(entityId: string): Observable<{ biography: string }> {
    return this.http.post<{ biography: string }>(`${this.apiUrl}/${entityId}/generate-biography`, {});
  }

  generateImage(
    prompt: string,
    referenceImageUrl?: string,
  ): Observable<{ url: string; thumbnailUrl: string }> {
    return this.http.post<{ url: string; thumbnailUrl: string }>('/api/image/generate', {
      prompt,
      referenceImageUrl,
    });
  }

  getOrCreateNarrator(seriesId: string): Observable<Entity> {
    return this.http.get<Entity>(`${this.apiUrl}/narrator/${seriesId}`);
  }

  reorder(ids: string[]): Observable<void> {
    return this.http.patch<void>(`${this.apiUrl}/reorder`, { ids });
  }

  addPhoto(
    entityId: string, url: string, thumbnailUrl: string, hidden = false, folderId?: string | null, caption?: string,
  ): Observable<Entity> {
    return this.http.post<Entity>(`${this.apiUrl}/${entityId}/photos`, {
      url, thumbnailUrl, hidden, ...(folderId ? { folderId } : {}), ...(caption ? { caption } : {}),
    });
  }

  /**
   * Uploads a cropped image and stores it for `photo`: as a copy beside it
   * (same folder, visibility and caption) or in its place. Answers with the
   * updated entity and the URL the cropped image now has.
   */
  saveCroppedPhoto(
    entityId: string, photo: EntityPhoto, blob: Blob, mode: 'copy' | 'replace',
  ): Observable<{ entity: Entity; url: string }> {
    const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
    const file = new File([blob], `cropped-${Date.now()}.${ext}`, { type: blob.type });
    return this.uploadThumbnail(file).pipe(
      switchMap(({ url, thumbnailUrl }) => (mode === 'copy'
        ? this.addPhoto(entityId, url, thumbnailUrl, !!photo.hidden, photo.folderId, photo.caption)
        : this.replacePhoto(entityId, photo.url, url, thumbnailUrl)
      ).pipe(map(entity => ({ entity, url })))),
    );
  }

  /**
   * Swaps a photo's media for an edited version (e.g. a crop), addressed by its
   * current URL. Caption, visibility and folder are kept; the old blobs go.
   */
  replacePhoto(entityId: string, oldUrl: string, url: string, thumbnailUrl: string): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${entityId}/photos/replace`, { oldUrl, url, thumbnailUrl });
  }

  createPhotoFolder(entityId: string, name: string, parentId: string | null): Observable<Entity> {
    return this.http.post<Entity>(`${this.apiUrl}/${entityId}/photo-folders`, { name, parentId });
  }

  /** Renames a folder and/or moves it (`parentId: null` = top level). */
  updatePhotoFolder(
    entityId: string,
    folderId: string,
    changes: { name?: string; parentId?: string | null },
  ): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${entityId}/photo-folders/${folderId}`, changes);
  }

  /** Deletes a folder; what was in it moves up a level — no photo is deleted. */
  deletePhotoFolder(entityId: string, folderId: string): Observable<Entity> {
    return this.http.delete<Entity>(`${this.apiUrl}/${entityId}/photo-folders/${folderId}`);
  }

  /** Files photos (by URL) into a folder; `null` moves them to the top level. */
  movePhotosToFolder(entityId: string, urls: string[], folderId: string | null): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${entityId}/photos/folder`, { urls, folderId });
  }

  setProfilePhoto(entityId: string, url: string, thumbnailUrl: string): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${entityId}/profile-photo`, { url, thumbnailUrl });
  }

  removePhoto(entityId: string, index: number): Observable<Entity> {
    return this.http.delete<Entity>(`${this.apiUrl}/${entityId}/photos/${index}`);
  }

  setPhotosHidden(entityId: string, indices: number[], hidden: boolean): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${entityId}/photos/visibility`, { indices, hidden });
  }

  /**
   * Moves one photo to another entity. The blob is untouched — only the two
   * `photos` arrays change — so both updated entities come back.
   */
  movePhoto(entityId: string, index: number, targetEntityId: string): Observable<{ source: Entity; target: Entity }> {
    return this.http.post<{ source: Entity; target: Entity }>(
      `${this.apiUrl}/${entityId}/photos/${index}/move`,
      { targetEntityId }
    );
  }

  reorderPhotos(entityId: string, order: number[]): Observable<Entity> {
    return this.http.patch<Entity>(`${this.apiUrl}/${entityId}/photos/reorder`, { order });
  }

  getChapterAppearances(entityId: string): Observable<ChapterAppearance[]> {
    return this.http.get<ChapterAppearance[]>(`${this.apiUrl}/${entityId}/chapters`);
  }

  getMentionCounts(seriesId: string): Observable<{ counts: Record<string, number> }> {
    return this.http.get<{ counts: Record<string, number> }>(`${this.apiUrl}/series/${seriesId}/mention-counts`);
  }
}
