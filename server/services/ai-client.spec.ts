/**
 * Runs the real OpenAI client against a local server that answers the way Azure
 * does, so its own retry behaviour is part of what is tested.
 */
import http from 'http';
import { AddressInfo } from 'net';

jest.mock('../config');

import config from '../config';
import { createChatCompletion, isRateLimitError, streamChatCompletion } from './ai-client';

type Reply = 'ok' | 'limited' | 'limited-in-stream' | 'limited-after-text' | 'broken';
let replies: Record<string, Reply>;
let calls: string[];
let server: http.Server;

const limit = { error: { code: 'rate_limit_exceeded', message: 'exceeded token rate limit' } };
const messages = [{ role: 'user' as const, content: 'hi' }];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw) as { model: string; stream?: boolean };
      calls.push(body.model);
      const reply = replies[body.model]!;
      if (reply === 'limited') {
        // The last tier is retried by the client, so keep its wait short.
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': body.model === 'dep-sol' ? '0.01' : '30' });
        res.end(JSON.stringify(limit));
      } else if (reply === 'broken') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'content_filter', message: 'filtered' } }));
      } else if (body.stream) {
        const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        send({ choices: [], prompt_filter_results: [] });
        send({ choices: [{ delta: { role: 'assistant', content: '' } }] });
        if (reply !== 'limited-in-stream') send({ choices: [{ delta: { content: `from ${body.model}` } }] });
        if (reply === 'ok') res.write('data: [DONE]\n\n');
        else send(limit);
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: `from ${body.model}` } }] }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  Object.assign(config.foundry, {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key: 'test-key',
    lowModel: 'dep-luna',
    midModel: 'dep-terra',
    highModel: 'dep-sol',
  });
});

afterAll(() => new Promise(resolve => server.close(resolve)));

beforeEach(() => {
  calls = [];
  replies = { 'dep-luna': 'ok', 'dep-terra': 'ok', 'dep-sol': 'ok' };
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

const complete = async (model: string) =>
  (await createChatCompletion({ model, messages })).choices[0]?.message.content;

async function streamed(model: string): Promise<{ text: string; error?: unknown }> {
  let text = '';
  try {
    for await (const delta of streamChatCompletion({ model, messages })) text += delta;
    return { text };
  } catch (error) {
    return { text, error };
  }
}

describe('createChatCompletion', () => {
  it('uses only the requested deployment when it answers', async () => {
    expect(await complete('dep-terra')).toBe('from dep-terra');
    expect(calls).toEqual(['dep-terra']);
  });

  it('moves on from a 429 at once, without waiting out Retry-After', async () => {
    replies['dep-luna'] = 'limited';
    const start = Date.now();
    expect(await complete('dep-luna')).toBe('from dep-terra');
    expect(calls).toEqual(['dep-luna', 'dep-terra']);
    expect(Date.now() - start).toBeLessThan(4000);
  });

  it('starts with the cheapest other tier when a higher one is limited', async () => {
    replies['dep-sol'] = 'limited';
    expect(await complete('dep-sol')).toBe('from dep-luna');
  });

  it('retries the last tier, then reports the rate limit', async () => {
    replies = { 'dep-luna': 'limited', 'dep-terra': 'limited', 'dep-sol': 'limited' };
    const error = await complete('dep-luna').catch(e => e);
    expect(isRateLimitError(error)).toBe(true);
    expect(calls).toEqual(['dep-luna', 'dep-terra', 'dep-sol', 'dep-sol', 'dep-sol']);
  });

  it('does not switch for other errors, such as the content filter', async () => {
    replies['dep-luna'] = 'broken';
    await expect(complete('dep-luna')).rejects.toMatchObject({ code: 'content_filter' });
    expect(calls).toEqual(['dep-luna']);
  });
});

describe('streamChatCompletion', () => {
  it.each(['limited', 'limited-in-stream'] as const)('streams from the next deployment when %s', async reply => {
    replies['dep-luna'] = reply;
    expect(await streamed('dep-luna')).toEqual({ text: 'from dep-terra' });
    expect(calls).toEqual(['dep-luna', 'dep-terra']);
  });

  it('reports a limit that arrives after text instead of repeating it', async () => {
    replies['dep-luna'] = 'limited-after-text';
    const { text, error } = await streamed('dep-luna');
    expect(text).toBe('from dep-luna');
    expect(isRateLimitError(error)).toBe(true);
    expect(calls).toEqual(['dep-luna']);
  });
});
