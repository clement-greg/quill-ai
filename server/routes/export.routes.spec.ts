import { inflateSync } from 'zlib';
import JSZip from 'jszip';
import request from 'supertest';

jest.mock('../services/cosmos', () => {
  const { createFakeCosmos } = jest.requireActual('../testing/fake-cosmos');
  const fake = createFakeCosmos();
  return { getContainer: fake.getContainer, __fake: fake };
});
jest.mock('../services/storage', () => ({ downloadBlob: jest.fn() }));

import exportRoutes from './export.routes';
import { makeTestApp, USER_A } from '../testing/test-app';
import { FakeCosmos } from '../testing/fake-cosmos';

const fake = jest.requireMock('../services/cosmos').__fake as FakeCosmos;
const app = makeTestApp('/api/export', exportRoutes);

const download = (format: string) =>
  request(app).get(`/api/export/books/book-1/${format}`).set('x-test-user', USER_A).buffer(true)
    .parse((res, done) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('end', () => done(null, Buffer.concat(parts)));
    });

/** The text a PDF made by pdfkit draws, from its compressed page streams. */
function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  let text = '';
  for (const m of raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    let page: string;
    try { page = inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1'); } catch { continue; }
    for (const hex of page.matchAll(/<([0-9a-f]+)>/g)) text += Buffer.from(hex[1]!, 'hex').toString('latin1');
  }
  return text;
}

beforeEach(() => {
  fake.reset();
  fake.container('books').seed({ id: 'book-1', title: 'Book', owner: USER_A });
  fake.container('chapters').seed({
    id: 'ch-1', title: 'One', bookId: 'book-1', owner: USER_A,
    content: '<p>Orla came in <del class="commented-out">and hid the compass</del> before dark.</p>'
      + '<p><del class="commented-out">A gull screamed.</del></p><p>Dawn broke.</p>',
  });
});

describe('book exports leave out commented-out text', () => {
  const expectClean = (text: string): void => {
    expect(text).toContain('Orla came in before dark.');
    expect(text).toContain('Dawn broke.');
    expect(text).not.toMatch(/compass|gull|COMMENTED/i);
  };

  it('Word', async () => {
    const res = await download('docx').expect(200);
    const zip = await JSZip.loadAsync(res.body as Buffer);
    expectClean((await zip.file('word/document.xml')!.async('string')).replace(/<[^>]+>/g, ''));
  });

  it('PDF', async () => {
    const res = await download('pdf').expect(200);
    expectClean(pdfText(res.body as Buffer));
  });

  it('HTML', async () => {
    const res = await download('html').expect(200);
    expectClean((res.body as Buffer).toString('utf8'));
  });
});
