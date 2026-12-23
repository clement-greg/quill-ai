import request from 'supertest';

jest.mock('../services/cosmos', () => {
  const { createFakeCosmos } = jest.requireActual('../testing/fake-cosmos');
  const fake = createFakeCosmos();
  return { getContainer: fake.getContainer, __fake: fake };
});
jest.mock('openai', () => ({
  AzureOpenAI: jest.fn(() => ({ chat: { completions: { create: jest.fn() } } })),
}));
jest.mock('../services/storage', () => ({ deleteBlob: jest.fn() }));
jest.mock('../services/chapter-chunks', () => ({ searchChapterChunks: jest.fn(), reindexChapterChunks: jest.fn(async () => []) }));
jest.mock('../services/chapter-summary', () => ({ refreshChapterSummary: jest.fn(async () => null) }));
jest.mock('../services/timeline-event-chunks', () => ({ deleteTimelineEventChunksForEntity: jest.fn() }));

import entityRoutes from './entity.routes';
import { makeTestApp, USER_A, USER_B } from '../testing/test-app';
import { FakeCosmos } from '../testing/fake-cosmos';

const fake = jest.requireMock('../services/cosmos').__fake as FakeCosmos;
const app = makeTestApp('/api/entities', entityRoutes);

function seed(): void {
  fake.reset();
  fake.container('entities').seed(
    {
      id: 'e-a',
      name: 'Arthur',
      type: 'PERSON',
      seriesId: 's-a',
      owner: USER_A,
      photos: [{ url: 'https://blob/x.png', thumbnailUrl: 'https://blob/x-thumb.png' }],
    },
    { id: 'e-a-archived', name: 'Old Arthur', type: 'PERSON', seriesId: 's-a', owner: USER_A, archived: true },
    { id: 'e-narrator', name: 'Narrator', type: 'PERSON', seriesId: 's-a', owner: USER_A, isNarrator: true },
    { id: 'e-b', name: 'Bobette', type: 'PERSON', seriesId: 's-b', owner: USER_B },
  );
}

beforeEach(seed);

describe('entity routes — owner guard', () => {
  it('GET / returns only the requesting user’s active entities', async () => {
    const res = await request(app).get('/api/entities').set('x-test-user', USER_A);
    expect(res.status).toBe(200);
    expect(res.body.map((e: { id: string }) => e.id).sort()).toEqual(['e-a', 'e-narrator']);
  });

  it('GET /archived returns only the requesting user’s archived entities', async () => {
    const res = await request(app).get('/api/entities/archived').set('x-test-user', USER_A);
    expect(res.body.map((e: { id: string }) => e.id)).toEqual(['e-a-archived']);
  });

  it('GET /:id hides another user’s entity behind a 404', async () => {
    expect((await request(app).get('/api/entities/e-a').set('x-test-user', USER_A)).status).toBe(200);
    expect((await request(app).get('/api/entities/e-b').set('x-test-user', USER_A)).status).toBe(404);
  });

  it('POST / validates the type and stamps the owner', async () => {
    const invalid = await request(app)
      .post('/api/entities')
      .set('x-test-user', USER_A)
      .send({ id: 'e-x', name: 'X', seriesId: 's-a', type: 'DRAGON' });
    expect(invalid.status).toBe(400);

    const created = await request(app)
      .post('/api/entities')
      .set('x-test-user', USER_A)
      .send({ id: 'e-new', name: 'New', seriesId: 's-a', type: 'PLACE' });
    expect(created.status).toBe(201);
    expect(created.body.owner).toBe(USER_A);
  });

  describe('PUT /:id', () => {
    it('rejects updates to another user’s entity', async () => {
      const res = await request(app)
        .put('/api/entities/e-b')
        .set('x-test-user', USER_A)
        .send({ name: 'Hijacked', type: 'PERSON', seriesId: 's-b' });
      expect(res.status).toBe(404);
      expect(fake.container('entities').get('e-b')!.name).toBe('Bobette');
    });

    it('preserves the stored owner and photos regardless of the request body', async () => {
      const res = await request(app)
        .put('/api/entities/e-a')
        .set('x-test-user', USER_A)
        .send({ name: 'Arthur II', type: 'PERSON', seriesId: 's-a', owner: USER_B, photos: [] });
      expect(res.status).toBe(200);
      expect(res.body.owner).toBe(USER_A);
      expect(res.body.photos).toHaveLength(1);
      expect(res.body.name).toBe('Arthur II');
    });

    it('keeps the narrator’s name immutable', async () => {
      const res = await request(app)
        .put('/api/entities/e-narrator')
        .set('x-test-user', USER_A)
        .send({ name: 'Not The Narrator', type: 'PERSON', seriesId: 's-a', personality: 'wry' });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('Narrator');
      expect(res.body.isNarrator).toBe(true);
      expect(res.body.personality).toBe('wry');
    });

    describe('carrying a rename into the text', () => {
      const ref = (id: string, type: string, text: string) =>
        `<span data-id="${id}" data-reference-type="${type}" class="entity-reference">${text}</span>`;
      const rename = (body: object) =>
        request(app).put('/api/entities/e-a').set('x-test-user', USER_A).send({ type: 'PERSON', seriesId: 's-a', ...body });

      beforeEach(() => {
        fake.container('books').seed(
          { id: 'b-a', seriesId: 's-a', owner: USER_A },
          { id: 'b-other', seriesId: 's-other', owner: USER_A },
        );
        fake.container('chapters').seed(
          { id: 'c1', bookId: 'b-a', owner: USER_A, modifiedAt: 'then', content: `<p>${ref('e-a', 'full-name', 'Arthur')} sat.</p>` },
          { id: 'c2', bookId: 'b-a', owner: USER_A, content: `<p>${ref('e-z', 'full-name', 'Arthur')} sat.</p>` },
          { id: 'c3', bookId: 'b-other', owner: USER_A, content: ref('e-a', 'full-name', 'Arthur') },
          { id: 'c4', bookId: 'b-a', owner: USER_B, content: ref('e-a', 'full-name', 'Arthur') },
        );
        fake.container('book-notes').seed({ id: 'n1', bookId: 'b-a', owner: USER_A, content: ref('e-a', 'full-name', 'Arthur') });
      });

      it('updates the series’ chapters and notes, and nothing else', async () => {
        expect((await rename({ name: 'Artur' })).status).toBe(200);
        const content = (c: string, id: string) => fake.container(c).get(id)!['content'];
        expect(content('chapters', 'c1')).toBe(`<p>${ref('e-a', 'full-name', 'Artur')} sat.</p>`);
        expect(content('book-notes', 'n1')).toBe(ref('e-a', 'full-name', 'Artur'));
        expect(content('chapters', 'c2')).toContain('Arthur');
        expect(content('chapters', 'c3')).toContain('Arthur');
        expect(content('chapters', 'c4')).toContain('Arthur');
      });

      it('leaves modifiedAt alone so an unsaved local draft is not discarded', async () => {
        await rename({ name: 'Artur' });
        expect(fake.container('chapters').get('c1')!['modifiedAt']).toBe('then');
      });

      it('repairs text an earlier rename missed when the entity is saved again', async () => {
        fake.container('chapters').seed({ id: 'c1', bookId: 'b-a', owner: USER_A, content: ref('e-a', 'full-name', 'Arturo') });
        await rename({ name: 'Arthur' });
        expect(fake.container('chapters').get('c1')!['content']).toBe(ref('e-a', 'full-name', 'Arthur'));
      });
    });
  });

  it('PATCH /reorder silently skips entities the user does not own', async () => {
    const res = await request(app)
      .patch('/api/entities/reorder')
      .set('x-test-user', USER_A)
      .send({ ids: ['e-b', 'e-a'] });
    expect(res.status).toBe(204);
    expect(fake.container('entities').get('e-a')!.sortOrder).toBe(1);
    expect(fake.container('entities').get('e-b')!.sortOrder).toBeUndefined();
  });

  describe('PATCH /:id/profile-photo', () => {
    it('sets only the profile photo fields', async () => {
      const res = await request(app)
        .patch('/api/entities/e-a/profile-photo')
        .set('x-test-user', USER_A)
        .send({ url: 'https://blob/new.png', thumbnailUrl: 'https://blob/new-thumb.png', name: 'Ignored' });
      expect(res.status).toBe(200);
      const stored = fake.container('entities').get('e-a')!;
      expect(stored.originalUrl).toBe('https://blob/new.png');
      expect(stored.thumbnailUrl).toBe('https://blob/new-thumb.png');
      expect(stored.name).toBe('Arthur');
      expect(stored.photos).toHaveLength(1);
    });

    it('requires both urls', async () => {
      const res = await request(app)
        .patch('/api/entities/e-a/profile-photo')
        .set('x-test-user', USER_A)
        .send({ url: 'https://blob/new.png' });
      expect(res.status).toBe(400);
    });

    it('rejects a non-owner with 404', async () => {
      const res = await request(app)
        .patch('/api/entities/e-b/profile-photo')
        .set('x-test-user', USER_A)
        .send({ url: 'https://blob/new.png', thumbnailUrl: 'https://blob/new-thumb.png' });
      expect(res.status).toBe(404);
      expect(fake.container('entities').get('e-b')!.thumbnailUrl).toBeUndefined();
    });
  });

  it('PATCH /:id/archive rejects a non-owner with 404', async () => {
    const res = await request(app).patch('/api/entities/e-b/archive').set('x-test-user', USER_A);
    expect(res.status).toBe(404);
    expect(fake.container('entities').get('e-b')!.archived).toBeUndefined();
  });

  // Documents a known gap: hard delete does no ownership check today.
  // When the guard is added, this starts failing — remove `.failing` then.
  it.failing('DELETE /:id rejects deleting another user’s entity', async () => {
    const res = await request(app).delete('/api/entities/e-b').set('x-test-user', USER_A);
    expect([403, 404]).toContain(res.status);
  });
});

describe('POST /:id/photos/:index/move', () => {
  it('moves the photo onto the target and off the source', async () => {
    const res = await request(app)
      .post('/api/entities/e-a/photos/0/move')
      .set('x-test-user', USER_A)
      .send({ targetEntityId: 'e-narrator' });

    expect(res.status).toBe(200);
    expect(res.body.source.photos).toEqual([]);
    expect(res.body.target.photos).toEqual([
      { url: 'https://blob/x.png', thumbnailUrl: 'https://blob/x-thumb.png' },
    ]);
    expect(fake.container('entities').get('e-a')!.photos).toEqual([]);
    expect(fake.container('entities').get('e-narrator')!.photos).toHaveLength(1);
  });

  it('leaves the blob alone — a move is not a delete', async () => {
    const { deleteBlob } = jest.requireMock('../services/storage');
    await request(app)
      .post('/api/entities/e-a/photos/0/move')
      .set('x-test-user', USER_A)
      .send({ targetEntityId: 'e-narrator' });
    expect(deleteBlob).not.toHaveBeenCalled();
  });

  it('rejects a move to another user’s entity with a 404', async () => {
    const res = await request(app)
      .post('/api/entities/e-a/photos/0/move')
      .set('x-test-user', USER_A)
      .send({ targetEntityId: 'e-b' });
    expect(res.status).toBe(404);
    expect(fake.container('entities').get('e-a')!.photos).toHaveLength(1);
  });

  it('rejects a missing target, the same entity, and an out-of-range index', async () => {
    const noTarget = await request(app)
      .post('/api/entities/e-a/photos/0/move').set('x-test-user', USER_A).send({});
    expect(noTarget.status).toBe(400);

    const sameEntity = await request(app)
      .post('/api/entities/e-a/photos/0/move').set('x-test-user', USER_A)
      .send({ targetEntityId: 'e-a' });
    expect(sameEntity.status).toBe(400);

    const badIndex = await request(app)
      .post('/api/entities/e-a/photos/7/move').set('x-test-user', USER_A)
      .send({ targetEntityId: 'e-narrator' });
    expect(badIndex.status).toBe(404);

    expect(fake.container('entities').get('e-a')!.photos).toHaveLength(1);
  });
});

describe('PATCH /:id/photos/replace', () => {
  const { deleteBlob } = jest.requireMock('../services/storage') as { deleteBlob: jest.Mock };
  beforeEach(() => deleteBlob.mockClear());

  it('swaps the media in place, keeps the photo’s other fields, and deletes the old blobs', async () => {
    const e = fake.container('entities').get('e-a')!;
    e.photos = [{ url: 'https://blob/x.png', thumbnailUrl: 'https://blob/x-thumb.png', caption: 'Hi', hidden: true }];
    fake.container('entities').seed(e);
    const res = await request(app)
      .patch('/api/entities/e-a/photos/replace')
      .set('x-test-user', USER_A)
      .send({ oldUrl: 'https://blob/x.png', url: 'https://blob/y.jpg', thumbnailUrl: 'https://blob/y-thumb.jpg' });

    expect(res.status).toBe(200);
    expect(res.body.photos).toEqual([
      { url: 'https://blob/y.jpg', thumbnailUrl: 'https://blob/y-thumb.jpg', caption: 'Hi', hidden: true },
    ]);
    expect(deleteBlob.mock.calls.map(c => c[0]).sort()).toEqual(['x-thumb.png', 'x.png']);
  });

  it('repoints timeline events that showed the old photo', async () => {
    fake.container('timeline-events').seed(
      { id: 't1', entityId: 'e-a', owner: USER_A, name: 'Uses it', photo: { url: 'https://blob/x.png', thumbnailUrl: 'https://blob/x-thumb.png' } },
      { id: 't2', entityId: 'e-a', owner: USER_A, name: 'Other', photo: { url: 'https://blob/z.png', thumbnailUrl: 'https://blob/z-thumb.png' } },
      { id: 't3', entityId: 'e-a', owner: USER_A, name: 'No photo' },
    );
    const res = await request(app)
      .patch('/api/entities/e-a/photos/replace')
      .set('x-test-user', USER_A)
      .send({ oldUrl: 'https://blob/x.png', url: 'https://blob/y.jpg', thumbnailUrl: 'https://blob/y-thumb.jpg' });
    expect(res.status).toBe(200);
    const events = fake.container('timeline-events');
    expect(events.get('t1')!.photo).toEqual({ url: 'https://blob/y.jpg', thumbnailUrl: 'https://blob/y-thumb.jpg' });
    expect(events.get('t2')!.photo).toEqual({ url: 'https://blob/z.png', thumbnailUrl: 'https://blob/z-thumb.png' });
    expect(events.get('t3')!.photo).toBeUndefined();
  });

  it('keeps old blobs that the profile photo still uses', async () => {
    const e = fake.container('entities').get('e-a')!;
    e.originalUrl = 'https://blob/x.png';
    e.thumbnailUrl = 'https://blob/x-thumb.png';
    fake.container('entities').seed(e);
    await request(app)
      .patch('/api/entities/e-a/photos/replace')
      .set('x-test-user', USER_A)
      .send({ oldUrl: 'https://blob/x.png', url: 'https://blob/y.jpg', thumbnailUrl: 'https://blob/y-thumb.jpg' });
    expect(deleteBlob).not.toHaveBeenCalled();
  });

  it('404s for an unknown photo or another user’s entity, and 400s without urls', async () => {
    const body = { oldUrl: 'https://blob/x.png', url: 'https://blob/y.jpg', thumbnailUrl: 'https://blob/y-thumb.jpg' };
    const unknown = await request(app).patch('/api/entities/e-a/photos/replace').set('x-test-user', USER_A)
      .send({ ...body, oldUrl: 'https://blob/nope.png' });
    expect(unknown.status).toBe(404);
    const other = await request(app).patch('/api/entities/e-b/photos/replace').set('x-test-user', USER_A).send(body);
    expect(other.status).toBe(404);
    const missing = await request(app).patch('/api/entities/e-a/photos/replace').set('x-test-user', USER_A)
      .send({ oldUrl: 'https://blob/x.png' });
    expect(missing.status).toBe(400);
    expect((fake.container('entities').get('e-a')!.photos as { url: string }[])[0].url).toBe('https://blob/x.png');
    expect(deleteBlob).not.toHaveBeenCalled();
  });
});

describe('photo folders', () => {
  const A = 'https://blob/x.png';

  async function createFolder(name: string, parentId?: string) {
    const res = await request(app)
      .post('/api/entities/e-a/photo-folders')
      .set('x-test-user', USER_A)
      .send({ name, parentId });
    expect(res.status).toBe(201);
    return res.body.photoFolders.at(-1) as { id: string; name: string; parentId?: string };
  }

  it('creates a folder with a trimmed name, nested under a parent', async () => {
    const trips = await createFolder('  Trips  ');
    const yellowstone = await createFolder('Yellowstone', trips.id);
    expect(trips.name).toBe('Trips');
    expect(trips.parentId).toBeUndefined();
    expect(yellowstone.parentId).toBe(trips.id);
  });

  it('rejects a blank name, an unknown parent, and another user’s entity', async () => {
    const post = (id: string, body: object) =>
      request(app).post(`/api/entities/${id}/photo-folders`).set('x-test-user', USER_A).send(body);
    expect((await post('e-a', { name: '   ' })).status).toBe(400);
    expect((await post('e-a', { name: 'X', parentId: 'nope' })).status).toBe(400);
    expect((await post('e-b', { name: 'X' })).status).toBe(404);
  });

  it('files photos into a folder by URL and back out to the top level', async () => {
    const trips = await createFolder('Trips');
    const into = await request(app)
      .patch('/api/entities/e-a/photos/folder')
      .set('x-test-user', USER_A)
      .send({ urls: [A], folderId: trips.id });
    expect(into.status).toBe(200);
    expect(into.body.photos[0].folderId).toBe(trips.id);

    const out = await request(app)
      .patch('/api/entities/e-a/photos/folder')
      .set('x-test-user', USER_A)
      .send({ urls: [A], folderId: null });
    expect(out.body.photos[0]).not.toHaveProperty('folderId');
  });

  it('refuses to file photos into a folder that does not exist', async () => {
    const res = await request(app)
      .patch('/api/entities/e-a/photos/folder')
      .set('x-test-user', USER_A)
      .send({ urls: [A], folderId: 'nope' });
    expect(res.status).toBe(400);
  });

  it('renames and re-parents a folder, but never inside itself', async () => {
    const a = await createFolder('A');
    const b = await createFolder('B', a.id);
    const patch = (folderId: string, body: object) =>
      request(app).patch(`/api/entities/e-a/photo-folders/${folderId}`).set('x-test-user', USER_A).send(body);

    const renamed = await patch(a.id, { name: 'Alpha' });
    expect(renamed.body.photoFolders.find((f: { id: string }) => f.id === a.id).name).toBe('Alpha');

    expect((await patch(a.id, { parentId: b.id })).status).toBe(400);
    expect((await patch(a.id, { parentId: a.id })).status).toBe(400);

    const lifted = await patch(b.id, { parentId: null });
    expect(lifted.body.photoFolders.find((f: { id: string }) => f.id === b.id).parentId).toBeUndefined();
  });

  it('deleting a folder moves its photos and subfolders up a level and keeps the blobs', async () => {
    const { deleteBlob } = jest.requireMock('../services/storage');
    const outer = await createFolder('Outer');
    const inner = await createFolder('Inner', outer.id);
    const child = await createFolder('Child', inner.id);
    await request(app)
      .patch('/api/entities/e-a/photos/folder')
      .set('x-test-user', USER_A)
      .send({ urls: [A], folderId: inner.id });

    const res = await request(app)
      .delete(`/api/entities/e-a/photo-folders/${inner.id}`)
      .set('x-test-user', USER_A);
    expect(res.status).toBe(200);
    expect(res.body.photos).toHaveLength(1);
    expect(res.body.photos[0].folderId).toBe(outer.id);
    expect(res.body.photoFolders.map((f: { id: string }) => f.id)).toEqual([outer.id, child.id]);
    expect(res.body.photoFolders[1].parentId).toBe(outer.id);
    expect(deleteBlob).not.toHaveBeenCalled();
  });

  it('PUT /:id cannot clobber folders', async () => {
    await createFolder('Keep me');
    const res = await request(app)
      .put('/api/entities/e-a')
      .set('x-test-user', USER_A)
      .send({ name: 'Arthur', type: 'PERSON', seriesId: 's-a', photoFolders: [] });
    expect(res.body.photoFolders).toHaveLength(1);
  });

  it('a photo moved to another entity drops its folder', async () => {
    const trips = await createFolder('Trips');
    await request(app)
      .patch('/api/entities/e-a/photos/folder')
      .set('x-test-user', USER_A)
      .send({ urls: [A], folderId: trips.id });
    const res = await request(app)
      .post('/api/entities/e-a/photos/0/move')
      .set('x-test-user', USER_A)
      .send({ targetEntityId: 'e-narrator' });
    expect(res.body.target.photos[0]).not.toHaveProperty('folderId');
  });

  it('POST /:id/photos files a new upload into an existing folder only', async () => {
    const trips = await createFolder('Trips');
    const add = (folderId: string) =>
      request(app).post('/api/entities/e-a/photos').set('x-test-user', USER_A)
        .send({ url: `https://blob/${folderId}.png`, thumbnailUrl: 'https://blob/t.png', folderId });
    expect((await add(trips.id)).body.photos.at(-1).folderId).toBe(trips.id);
    expect((await add('gone')).body.photos.at(-1)).not.toHaveProperty('folderId');
  });
});
