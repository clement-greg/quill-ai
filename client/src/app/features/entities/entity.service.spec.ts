import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting, HttpTestingController } from '@angular/common/http/testing';
import { EntityService, PhotoGenJob } from './entity.service';

describe('EntityService', () => {
  let service: EntityService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(EntityService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  describe('setProfilePhoto()', () => {
    it('patches just the photo urls onto the entity', () => {
      service.setProfilePhoto('e-1', 'https://blob.test/a.png', 'https://blob.test/a-thumb.png').subscribe();
      const req = httpMock.expectOne('/api/entities/e-1/profile-photo');
      expect(req.request.method).toBe('PATCH');
      expect(req.request.body).toEqual({ url: 'https://blob.test/a.png', thumbnailUrl: 'https://blob.test/a-thumb.png' });
      req.flush({});
    });
  });

  describe('replacePhoto()', () => {
    it('patches the old url and the new media urls', () => {
      service.replacePhoto('e-1', 'https://blob.test/a.png', 'https://blob.test/b.jpg', 'https://blob.test/b-thumb.jpg').subscribe();
      const req = httpMock.expectOne('/api/entities/e-1/photos/replace');
      expect(req.request.method).toBe('PATCH');
      expect(req.request.body).toEqual({
        oldUrl: 'https://blob.test/a.png', url: 'https://blob.test/b.jpg', thumbnailUrl: 'https://blob.test/b-thumb.jpg',
      });
      req.flush({});
    });
  });

  describe('saveCroppedPhoto()', () => {
    const photo = { url: 'https://blob.test/a.png', thumbnailUrl: 't', caption: 'Cap', hidden: true, folderId: 'f1' };
    const uploaded = { url: 'https://blob.test/c.webp', thumbnailUrl: 'https://blob.test/c-t.webp' };

    it('uploads the crop with a matching extension, then adds it as a copy with the original’s metadata', () => {
      let result: unknown;
      service.saveCroppedPhoto('e-1', photo, new Blob(['x'], { type: 'image/webp' }), 'copy').subscribe(r => (result = r));
      const upload = httpMock.expectOne('/api/upload');
      expect((upload.request.body as FormData).get('file')).toBeInstanceOf(File);
      expect(((upload.request.body as FormData).get('file') as File).name).toMatch(/^cropped-\d+\.webp$/);
      upload.flush(uploaded);
      const add = httpMock.expectOne('/api/entities/e-1/photos');
      expect(add.request.body).toEqual({ ...uploaded, hidden: true, folderId: 'f1', caption: 'Cap' });
      add.flush({ id: 'e-1' });
      expect(result).toEqual({ entity: { id: 'e-1' }, url: uploaded.url });
    });

    it('replaces the original in place', () => {
      service.saveCroppedPhoto('e-1', photo, new Blob(['x'], { type: 'image/jpeg' }), 'replace').subscribe();
      const upload = httpMock.expectOne('/api/upload');
      expect(((upload.request.body as FormData).get('file') as File).name).toMatch(/\.jpg$/);
      upload.flush(uploaded);
      const replace = httpMock.expectOne('/api/entities/e-1/photos/replace');
      expect(replace.request.body).toEqual({ oldUrl: photo.url, ...uploaded });
      replace.flush({ id: 'e-1' });
    });
  });

  describe('addPhoto()', () => {
    it('sends the caption and folder only when given', () => {
      service.addPhoto('e-1', 'u', 't').subscribe();
      expect(httpMock.expectOne('/api/entities/e-1/photos').request.body).toEqual({ url: 'u', thumbnailUrl: 't', hidden: false });

      service.addPhoto('e-1', 'u', 't', true, 'f-1', 'Hello').subscribe();
      expect(httpMock.expectOne('/api/entities/e-1/photos').request.body)
        .toEqual({ url: 'u', thumbnailUrl: 't', hidden: true, folderId: 'f-1', caption: 'Hello' });
    });
  });

  describe('clothesSwap()', () => {
    const JOB: PhotoGenJob = { promptId: 'swap-1', seed: 11, queueNumber: 2, count: 2, tracked: true };

    it('posts the photo, the request and the entity to /api/upload/clothes-swap', () => {
      let result: PhotoGenJob | undefined;
      service
        .clothesSwap('https://blob.test/abc.jpg', { prompt: 'a hat', count: 2 }, 'e-1')
        .subscribe(r => (result = r));

      const req = httpMock.expectOne('/api/upload/clothes-swap');
      expect(req.request.method).toBe('POST');
      expect(req.request.body).toEqual({
        url: 'https://blob.test/abc.jpg',
        prompt: 'a hat',
        count: 2,
        entityId: 'e-1',
      });
      req.flush(JOB);
      expect(result).toEqual(JOB);
    });

    it('retries a 502 twice, then passes the server error through to the caller', () => {
      vi.useFakeTimers();
      try {
        let status: number | undefined;
        service
          .clothesSwap('https://blob.test/abc.jpg', { prompt: 'a hat', count: 1 })
          .subscribe({ error: err => (status = err.status) });

        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) vi.advanceTimersByTime(1_500);
          httpMock
            .expectOne('/api/upload/clothes-swap')
            .flush({ error: 'Receiver returned 404' }, { status: 502, statusText: 'Bad Gateway' });
        }
        expect(status).toBe(502);
      } finally {
        vi.useRealTimers();
      }
    });

    it('succeeds when a retry after a 502 gets through', () => {
      vi.useFakeTimers();
      try {
        let result: PhotoGenJob | undefined;
        service
          .clothesSwap('https://blob.test/abc.jpg', { prompt: 'a hat', count: 2 })
          .subscribe(r => (result = r));

        httpMock
          .expectOne('/api/upload/clothes-swap')
          .flush(null, { status: 502, statusText: 'Bad Gateway' });
        vi.advanceTimersByTime(1_500);
        httpMock.expectOne('/api/upload/clothes-swap').flush(JOB);
        expect(result).toEqual(JOB);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not retry other failures', () => {
      let status: number | undefined;
      service
        .clothesSwap('https://blob.test/abc.jpg', { prompt: 'a hat', count: 1 })
        .subscribe({ error: err => (status = err.status) });

      httpMock
        .expectOne('/api/upload/clothes-swap')
        .flush({ error: 'Receiver offline' }, { status: 504, statusText: 'Gateway Timeout' });
      expect(status).toBe(504);
    });
  });
});
