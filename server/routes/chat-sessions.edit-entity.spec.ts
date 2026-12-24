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

async function* toolCallStream(args: Record<string, unknown>, tool: string) {
  yield {
    type: 'response.completed',
    response: { output: [{ type: 'function_call', call_id: 'c1', name: tool, arguments: JSON.stringify(args) }] },
  };
}

/** Has the model call edit_entity, or another tool; returns the streamed events and what the model was told. */
async function editEntity(name: string, tool = 'edit_entity') {
  create.mockResolvedValueOnce(toolCallStream({ name }, tool)).mockResolvedValueOnce(textStream('It is open.'));
  const res = await request(app)
    .post('/api/chat-sessions/quick-chat')
    .set('x-test-user', USER_A)
    .send({ messages: [{ role: 'user', content: `edit ${name}` }] });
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
  fake.container('entities').seed(
    { id: 'dale', owner: USER_A, seriesId: 's1', name: 'Dale Cooper', type: 'PERSON', nickname: 'Coop' },
    { id: 'theirs', owner: USER_B, seriesId: 's3', name: 'Laura', type: 'PERSON' },
  );
});

describe('edit_entity', () => {
  it('opens the form of the entity the author named, by any of its names', async () => {
    const { events, toolResult } = await editEntity('coop');
    expect(events).toContainEqual({ editEntity: { id: 'dale' } });
    expect(toolResult.opened).toBe(true);
  });

  it("never opens another author's entity", async () => {
    const { events, toolResult } = await editEntity('Laura');
    expect(events.some(e => e['editEntity'])).toBe(false);
    expect(toolResult.opened).toBe(false);
  });

  it('tells the model to open the form rather than leave the page', async () => {
    await editEntity('coop');
    const [system] = create.mock.calls[0][0].input as { role: string; content: string }[];
    expect(system!.content).toContain('EDITING ENTITIES');
  });

  it('is suggested when the model took the name for a chapter', async () => {
    const { toolResult } = await editEntity('Dale Cooper', 'edit_chapter');
    expect(toolResult).toMatchObject({ started: false, message: expect.stringContaining('call edit_entity') });
  });
});
