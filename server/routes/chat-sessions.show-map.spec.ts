import request from 'supertest';

jest.mock('../config');
jest.mock('../services/cosmos', () => {
  const { createFakeCosmos } = jest.requireActual('../testing/fake-cosmos');
  const fake = createFakeCosmos();
  return { getContainer: fake.getContainer, __fake: fake };
});
jest.mock('../services/chapter-chunks', () => ({
  searchChapterChunks: jest.fn(async () => []),
  hybridSearchChapterChunks: jest.fn(async () => []),
  reindexChapterChunks: jest.fn(async () => undefined),
}));
jest.mock('../services/timeline-event-chunks', () => ({ searchTimelineEvents: jest.fn(async () => []) }));
jest.mock('../services/image-generation', () => ({ generateImage: jest.fn() }));
jest.mock('../services/chapter-ai-context', () => ({ buildChapterContextPrompt: jest.fn() }));
jest.mock('../services/chapter-drafting-context', () => ({
  buildChapterDraftingContext: jest.fn(),
  generateChapterBeatSheet: jest.fn(),
}));
jest.mock('openai', () => {
  const create = jest.fn();
  return { AzureOpenAI: jest.fn(() => ({ responses: { create } })), __create: create };
});

import chatSessionRoutes from './chat-sessions.routes';
import { makeTestApp, USER_A, USER_B } from '../testing/test-app';
import { FakeCosmos } from '../testing/fake-cosmos';

const fake = jest.requireMock('../services/cosmos').__fake as FakeCosmos;
const create = jest.requireMock('openai').__create as jest.Mock;
const app = makeTestApp('/api/chat-sessions', chatSessionRoutes);

async function* textStream(text: string) {
  yield { type: 'response.output_text.delta', delta: text };
  yield { type: 'response.completed', response: { output: [{ type: 'message' }] } };
}

async function* toolCallStream(args: Record<string, unknown>) {
  yield {
    type: 'response.completed',
    response: { output: [{ type: 'function_call', call_id: 'c1', name: 'show_map', arguments: JSON.stringify(args) }] },
  };
}

/** Has the model call show_map; returns the streamed events and what the model was told. */
async function showMap(args: Record<string, unknown>, seriesId?: string) {
  create.mockResolvedValueOnce(toolCallStream(args)).mockResolvedValueOnce(textStream('Here it is.'));
  const res = await request(app)
    .post('/api/chat-sessions/quick-chat')
    .set('x-test-user', USER_A)
    .send({ messages: [{ role: 'user', content: 'show me the map' }], seriesId });
  const events = res.text.split('\n')
    .filter(l => l.startsWith('data: {'))
    .map(l => JSON.parse(l.slice(6)) as Record<string, any>);
  const output = (create.mock.calls[1][0].input as { type?: string; output?: string }[])
    .find(i => i.type === 'function_call_output');
  return { events, toolResult: JSON.parse(output!.output!) };
}

beforeEach(() => {
  fake.reset();
  create.mockReset();
  fake.container('maps').seed(
    { id: 'north', owner: USER_A, seriesId: 's1', title: 'Northern Kingdoms', thumbnailUrl: 'https://x/n.webp' },
    { id: 'city-1', owner: USER_A, seriesId: 's1', title: 'The City' },
    { id: 'city-2', owner: USER_A, seriesId: 's2', title: 'The City' },
    { id: 'old', owner: USER_A, seriesId: 's2', title: 'Old draft', archived: true },
    { id: 'theirs', owner: USER_B, seriesId: 's3', title: 'Secret Isles' },
  );
});

describe('show_map', () => {
  it('opens the map the author named', async () => {
    const { events } = await showMap({ name: 'northern kingdoms' }, 's1');
    expect(events).toContainEqual({
      map: { id: 'north', seriesId: 's1', title: 'Northern Kingdoms', thumbnailUrl: 'https://x/n.webp' },
    });
  });

  it('prefers the series in view when titles clash', async () => {
    const { events } = await showMap({ name: 'the city' }, 's2');
    expect(events.find(e => e['map'])?.['map'].id).toBe('city-2');
  });

  it('opens the only map of the series when none is named', async () => {
    const { events } = await showMap({}, 's2');
    expect(events.find(e => e['map'])?.['map'].id).toBe('city-2');
  });

  it('opens the panel on the last-viewed map when the series has several', async () => {
    const { events, toolResult } = await showMap({}, 's1');
    expect(events).toContainEqual({ openMapPanel: true });
    expect(toolResult.availableMaps.sort()).toEqual(['Northern Kingdoms', 'The City']);
  });

  it("never offers another author's or an archived map", async () => {
    const { events, toolResult } = await showMap({ name: 'secret isles' }, 's1');
    expect(events.some(e => e['map'] || e['openMapPanel'])).toBe(false);
    expect(toolResult.shown).toBe(false);
    expect(toolResult.availableMaps).toHaveLength(3);
  });
});
