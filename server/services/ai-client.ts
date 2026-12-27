/**
 * The chat models, with fallback between them when one is over its rate limit.
 *
 * Every text-generation call goes through here. Each deployment has its own
 * token-per-minute quota, which other apps can share, so one tier being
 * exhausted says nothing about the others.
 *
 * Not for embeddings: vectors from different models are not comparable, so
 * those must fail rather than switch (see embeddings.ts).
 */
import { AzureOpenAI } from 'openai';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat/completions';
import config from '../config';

/** What to tell the author when every deployment is over its limit. */
export const AI_BUSY_MESSAGE = 'The AI service is busy right now. Wait a minute and try again.';

/**
 * Deployments to try for a call, in order: the one asked for, then the other
 * chat tiers from cheapest up.
 */
export function deploymentsToTry(model: string): string[] {
  const { lowModel, midModel, highModel } = config.foundry;
  return [...new Set([model, ...[lowModel, midModel, highModel].filter(Boolean)])];
}

/** Whether an AI error is the deployment being over its rate limit. */
export function isRateLimitError(err: unknown): boolean {
  const { status, code } = (err ?? {}) as { status?: number; code?: string | null };
  return status === 429 || code === 'rate_limit_exceeded' || code === 'too_many_requests';
}

/**
 * Marks a 429 as not worth retrying. The client otherwise waits out the
 * Retry-After header (up to a minute, twice) before reporting the limit.
 */
export async function fetchWithoutRateLimitRetry(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status !== 429) return response;
  const headers = new Headers(response.headers);
  headers.set('x-should-retry', 'false');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

let patient: AzureOpenAI | null = null;
let eager: AzureOpenAI | null = null;

/**
 * The Azure client. With `hasFallback`, a rate limit is reported at once so the
 * caller can move to another deployment; without, it is retried after a wait.
 */
export function aiClient(hasFallback: boolean): AzureOpenAI {
  const options = {
    endpoint: config.foundry.endpoint,
    apiKey: config.foundry.key,
    apiVersion: config.foundry.apiVersion,
  };
  if (hasFallback) return (eager ??= new AzureOpenAI({ ...options, fetch: fetchWithoutRateLimitRetry }));
  return (patient ??= new AzureOpenAI(options));
}

/** Logs the move from a rate-limited deployment to the next one. */
export function logFallback(from: string, to: string): void {
  console.warn('[ai] %s is rate limited; retrying on %s', from, to);
}

/** A chat completion, from the next deployment when the one asked for is rate limited. */
export async function createChatCompletion(params: ChatCompletionCreateParamsNonStreaming): Promise<ChatCompletion> {
  const deployments = deploymentsToTry(params.model);
  for (let i = 0; ; i++) {
    const hasFallback = i < deployments.length - 1;
    try {
      return await aiClient(hasFallback).chat.completions.create({ ...params, model: deployments[i]! });
    } catch (err) {
      if (!hasFallback || !isRateLimitError(err)) throw err;
      logFallback(deployments[i]!, deployments[i + 1]!);
    }
  }
}

/**
 * Streams a chat completion's text. A rate limit switches deployments only
 * until the first text arrives; after that a retry would repeat it, so the
 * error is thrown.
 */
export async function* streamChatCompletion(
  params: Omit<ChatCompletionCreateParamsStreaming, 'stream'>,
): AsyncGenerator<string> {
  const deployments = deploymentsToTry(params.model);
  for (let i = 0; ; i++) {
    const hasFallback = i < deployments.length - 1;
    let started = false;
    try {
      const stream: AsyncIterable<ChatCompletionChunk> = await aiClient(hasFallback).chat.completions.create({
        ...params,
        model: deployments[i]!,
        stream: true,
      });
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta?.content;
        if (!text) continue;
        started = true;
        yield text;
      }
      return;
    } catch (err) {
      if (started || !hasFallback || !isRateLimitError(err)) throw err;
      logFallback(deployments[i]!, deployments[i + 1]!);
    }
  }
}
