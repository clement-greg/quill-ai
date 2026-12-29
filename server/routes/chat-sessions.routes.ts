import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { AI_BUSY_MESSAGE, aiClient, createChatCompletion, deploymentsToTry, isRateLimitError, logFallback } from '../services/ai-client';
import { chatModelFor, modelFor } from '../services/ai-models';
import { getContainer } from '../services/cosmos';
import { withOwnerFilter } from '../middleware/owner-guard';
import {
  searchChapterChunks,
  hybridSearchChapterChunks,
  reindexChapterChunks,
  ChunkSearchResult,
} from '../services/chapter-chunks';
import { searchTimelineEvents, TimelineEventSearchResult } from '../services/timeline-event-chunks';
import { Chapter, ChapterNote, OutlineItem } from '../../shared/models/chapter.model';
import { ChapterCitation, ChatImage, EntityProposal } from '../../shared/models/chat-session.model';
import { BookNote } from '../../shared/models/book-note.model';
import { Thought, normalizeThoughtTags } from '../../shared/models/thought.model';
import { searchThoughts, thoughtEmbeddingText } from '../services/thought-search';
import { generateEmbedding } from '../services/embeddings';
import { Book } from '../../shared/models/book.model';
import { Entity, EntityReference, isVideoUrl } from '../../shared/models/entity.model';
import { TimelineEvent } from '../../shared/models/timeline-event.model';
import { EntityRelationship } from '../../shared/models/entity-relationship.model';
import { annotateCommentedText, commentedOutGuidanceFor, stripCommentedText } from '../../shared/models/commented-text';
import sharp from 'sharp';
import { generateImage } from '../services/image-generation';
import { downloadBlob } from '../services/storage';
import { IncomingChatMessage, ModelChatMessage, toModelMessages } from '../services/chat-image-input';
import { sanitizeForModeration } from '../services/content-sanitize';
import { buildChapterContextPrompt } from '../services/chapter-ai-context';
import { buildChapterDraftingContext, generateChapterBeatSheet } from '../services/chapter-drafting-context';
import { taskChatTools, taskGuidance } from './task-chat-tools';
import { addChapterNote, currentPlayhead, Playhead, playheadAnchor, playheadGuidance, spokenNoteText } from '../services/playhead-notes';

/** True when the author is asking to draft a whole chapter (vs. a small inline
 * edit/insert), e.g. "write the chapter based on the outline and notes" or
 * "give me a first draft". Routes the request to the rich drafting context. */
function isWholeChapterDraftRequest(text: string): boolean {
  const t = (text ?? '').toLowerCase();
  if (/\b(first|rough|initial)\s+draft\b/.test(t)) return true;
  return /\b(write|draft|generate|compose|create|flesh out|expand)\b[^.?!]{0,60}\bchapter\b/.test(t);
}

/** A tool the model may call. `execute` returns the result fed back to the
 * model, plus an optional `sse` payload streamed to the client as a side effect
 * (e.g. a client-side navigation instruction). `pending`, when set, is streamed
 * to the client immediately before `execute` runs — useful for long-running
 * tools (e.g. image generation) so the UI can show progress. */
interface ChatTool {
  definition: unknown;
  pending?: object;
  /** Lottie animation URL to emit after the model's final text response when this tool succeeds. */
  successLottie?: string;
  execute: (args: Record<string, unknown>) => Promise<{ toolResult: unknown; sse?: object; success?: boolean }>;
}

const router = Router();

const BASE_SYSTEM_PROMPT =
  'You are Quill Assistant, a helpful writing assistant. If the user asks your name, respond that you are Quill Assistant. Help the author with their creative writing, worldbuilding, character development, plot structure, dialogue, and any other writing-related questions. Format responses using markdown where appropriate.';

// Appended whenever the image tool is available. gpt-4.1-mini will happily
// answer "draw me X" with prose unless told, unambiguously, to use the tool.
const IMAGE_TOOL_GUIDANCE =
  '\n\nIMAGE GENERATION: You can create images with the generate_image tool. ' +
  'Whenever the user asks you to draw, sketch, paint, illustrate, render, design, or otherwise ' +
  'create/generate a picture, image, drawing, illustration, or artwork of something, you MUST call ' +
  'generate_image — never reply with a text description instead, and never echo the request back. ' +
  'Treat the verb "draw" (and "sketch"/"illustrate"/"paint") as an explicit request to generate an ' +
  'image. Build the tool\'s "prompt" from the user\'s description, enriching it with helpful visual ' +
  'detail while staying faithful to what they asked for.';

// Appended whenever the link_entity_references tool is available (chapter edit).
const LINK_REFERENCES_GUIDANCE =
  '\n\nLINKING ENTITY REFERENCES: When the author asks you to link, tag, mark, connect, or "make ' +
  'references" to a character/place/thing in the chapter they are editing (e.g. "link references to ' +
  'Mark Johnson", "tag every mention of John", "mark where Johnson appears"), you MUST call ' +
  'link_entity_references. Pass "entityName" as the name or alias the author used. Only pass "terms" ' +
  'when the author restricts it to a specific word or phrase (e.g. "only link \'John Markson\'", "just ' +
  'the mentions of \'the Captain\'"); otherwise omit "terms" so every name form and alias is offered. ' +
  'If the tool reports the name is ambiguous (matches more than one entity), do not guess — ask the ' +
  'author which one they mean and call the tool again with the clarified name. If it reports no match, ' +
  'tell the author and ask for the correct name. After a successful call, briefly tell the author you ' +
  'are scanning the chapter and they will be asked to confirm each set of matches.';

// Appended whenever the propose_chapter_edit tool is available (chapter edit).
const SMART_EDIT_GUIDANCE =
  '\n\nSMART EDITING: When the author asks you to add/insert, change/rewrite/reword, or remove/delete ' +
  'some content in the chapter they are editing (e.g. "add a sentence about the storm after they leave", ' +
  '"make the second paragraph more tense", "cut the line about the dog"), you MUST call ' +
  'propose_chapter_edit rather than just describing the change or returning prose. First call ' +
  'get_chapter_text so your "anchorText" is copied verbatim from the current wording. Propose ONE edit ' +
  'per turn. After a successful call, briefly tell the author the proposed edit is ready below to review, ' +
  'refine, or apply — do not repeat the full new text in your message. If the author then asks for ' +
  'changes to placement or wording, call propose_chapter_edit again with the revised edit.';

// Appended whenever the save_thought tool is available (always).
const SAVE_THOUGHT_GUIDANCE =
  '\n\nSAVING THOUGHTS: The author can save a general thought, idea, or note (not tied to any specific ' +
  'series, book, or chapter) to their Thoughts list. When the author uses the /thought command, or asks ' +
  'you to "save a thought", "add a thought", "remember this", "jot this down", or "save this idea", you ' +
  'MUST call save_thought with "content" set to the text of the thought. You may infer a short "title" ' +
  'from the content if it\'s not explicitly provided. If the author names tags for it, pass them in "tags". ' +
  'After saving, briefly confirm the thought was saved.';

// Appended whenever the find_thoughts tool is available (always).
const FIND_THOUGHTS_GUIDANCE =
  '\n\nFINDING THOUGHTS: When the author asks you to find, look up, recall, or open something they saved ' +
  'as a thought, idea, or note (e.g. "find my thought about bandaids", "what was that quote I saved about ' +
  'war?", "show my thoughts tagged funny"), call find_thoughts. Pass the distinctive words or the gist of ' +
  'what they remember as "query", and "tags" only when they name tags. Search matches by meaning as well as ' +
  'by exact words, so a paraphrase works; if nothing relevant comes back, try once more with different ' +
  'wording before saying you could not find it. Results are ranked but not all are relevant: show only the ' +
  'ones that fit what the author described. Present each as a markdown link using the "link" field exactly ' +
  '(e.g. [Character Quirk](/thoughts?open=abc)) followed by a one-line summary, so the author can click to ' +
  'open it. Never invent a thought or a link.';

// Appended for /voice turns, whose answer Siri or the iPhone app's voice mode reads aloud.
const VOICE_GUIDANCE =
  '\n\nVOICE REPLY: This conversation is happening by voice, and your answer will be spoken aloud ' +
  'with nothing shown on screen. This overrides the formatting rules above: reply in one to three short, ' +
  'plain sentences that sound natural read aloud. No markdown, lists, links, bracketed citation numbers, ' +
  'or emoji. When naming several things, join them in a sentence (e.g. "You have two: Character Quirk, ' +
  'and one about a French perfume commercial."). Say a thought\'s title, or describe an untitled one in ' +
  'a few words, instead of linking it. The author may ask follow-up questions; read them in the context of ' +
  'the conversation so far. Keep facts ' +
  'grounded in your tools exactly as in a typed chat.';

/** Collects a chat turn's SSE stream into the final answer text, for callers that don't stream. */
export function createAnswerCollector(): { sink: ChatSink; answer(): string; error(): string | null } {
  let buffer = '';
  let answer = '';
  let error: string | null = null;
  const consume = (line: string) => {
    if (!line.startsWith('data: ')) return;
    const data = line.slice(6);
    if (data === '[DONE]') return;
    try {
      const event = JSON.parse(data) as { content?: string; error?: string };
      if (typeof event.content === 'string') answer += event.content;
      if (typeof event.error === 'string') error = event.error;
    } catch {
      // Ignore events that aren't JSON.
    }
  };
  return {
    sink: {
      write(chunk: string) {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          consume(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
        }
        return true;
      },
      end() {
        if (buffer) consume(buffer.trim());
        buffer = '';
      },
    },
    answer: () => answer,
    error: () => error,
  };
}

/** Turns a chat answer into text suitable for speech: no markdown, links, or citation numbers. */
export function toSpokenText(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links → their text
    .replace(/\[\d+(?:\s*,\s*\d+)*\]/g, '') // citation markers
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/(\*\*|__|\*|_)(\S(?:.*?\S)?)\1/g, '$2') // bold / italic
    .replace(/^\s{0,3}#{1,6}\s+/gm, '') // headings
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '') // list markers
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Appended whenever the research_entity tool is available (always).
const ENTITY_RESEARCH_GUIDANCE =
  '\n\nRESEARCHING ENTITIES: The author keeps a story bible of characters, places, and things (entities), ' +
  'each with a biography, personality, aliases, location, a timeline of events, and relationships to other ' +
  'entities. When the author asks a question about a specific character/place/thing and the answer is NOT ' +
  'already in the conversation or the story passages you were given (e.g. "what is Elara\'s backstory?", ' +
  '"who is Mara related to?", "where does the Duke live?", "what happened to Tomas before the war?"), call ' +
  'research_entity with "entityName" set to the name, nickname, or alias the author used, then answer from ' +
  'what it returns. Prefer this tool over guessing. If it reports the name is ambiguous (matches more than ' +
  'one entity), ask the author which one they mean and call it again. If it reports no match, tell the ' +
  'author you have no record of that entity. Do not invent biography, timeline, or relationship details ' +
  'that the tool did not return.';

// Appended whenever the describe_entity tool is available (always, alongside research_entity).
const ENTITY_DESCRIPTION_GUIDANCE =
  '\n\nDESCRIBING ENTITIES: When the author asks you to describe, write a description of, or write a ' +
  'character sketch / profile / portrait of a specific character, place, or thing (e.g. "write me a ' +
  'description of Elara", "describe the Duke", "what does Mara look like?"), you MUST call describe_entity ' +
  'rather than research_entity. It reads the entity\'s story-bible record AND looks at its profile picture, ' +
  'then writes the description. Pass any length, tone, point of view, or focus the author asked for in ' +
  '"instructions". Reply with the returned description as-is (no preamble, no follow-up questions) so the ' +
  'author can insert it into their chapter. If it reports an ambiguous name or no match, handle it as you ' +
  'would for research_entity.';

// Appended whenever the propose_entity tool is available (quick chat).
const ENTITY_CREATION_GUIDANCE =
  '\n\nCREATING ENTITIES: When the author asks you to create, add, or make a new character, place, or thing ' +
  '(entity) for their story bible — including follow-ups like "create an entity with that name" that refer ' +
  'to something discussed earlier — you MUST call propose_entity. Never tell the author you cannot create ' +
  'entities: the tool opens the entity form prefilled for them to review and save. Before calling it, gather ' +
  'as much as you can: resolve references like "that name" or "him" from the conversation, and if the entity ' +
  'already appears in the story, call search_chapter_text for its name to collect what the prose establishes. ' +
  'Then fill every field those sources support (name parts, title, nickname, aliases, preferred reference, a ' +
  '2–4 sentence biography, personality, gender, ...) and leave the rest out — do not invent details. After a ' +
  'successful call, tell the author in one short sentence that the form is open for them to review and save; ' +
  'never say the entity has been created or saved.';

// Appended whenever the edit_entity tool is available (quick chat).
const ENTITY_EDITING_GUIDANCE =
  '\n\nEDITING ENTITIES: When the author wants to edit, update, or change an existing character, place, or ' +
  'thing, or asks for its form or the entity editor, call edit_entity. It opens the form beside the page they ' +
  'are on; navigate would take them away from their work. If they do not name the entity ("edit it", "open the ' +
  'entity editor", "edit it inline"), use the one most recently discussed. This holds even if you answered an ' +
  'earlier request by opening the entity\'s page: "inline" or "here" means they want the form, not a change ' +
  'to the chapter\'s text.';

// Appended whenever the search_chapter_text tool is available (always, alongside research_entity).
const SEARCH_CHAPTER_TEXT_GUIDANCE =
  '\n\nSEARCHING THE PROSE: Most of what the author asks about lives in the chapter prose, not in the ' +
  'story-bible entity records. Whenever a question is about something that happened, was said, or was ' +
  'decided in the story (a duration, a place, a plan, who said what, which chapter something appeared ' +
  'in) and the story passages already provided do not clearly answer it, call search_chapter_text ' +
  'BEFORE answering, and before concluding you do not have the information. Prefer it over ' +
  'research_entity for anything that is not biographical. Never tell the author you could search the ' +
  'chapters and ask whether you should - just search.\n' +
  '- Search for the distinctive words that would appear in the passage itself, NOT the question. For ' +
  '\'how long is Dale staying at Site D?\', search \'Site D\' or \'two weeks\', not the whole sentence.\n' +
  '- If the first search comes back empty or unhelpful, try again with a different term (a first name ' +
  'alone, a place, an object, a likely phrase) before giving up. Two or three attempts are expected.\n' +
  '- Cite its results using the bracketed number it returns, like the story passages.';


/**
 * Builds a RAG-grounded system prompt for a chat turn. Embeds the last user
 * message (and the one before it, for elliptical follow-ups), retrieves the
 * most relevant story passages within `scope` (omit
 * `seriesId` to search every chapter the user owns), and appends numbered,
 * citable excerpts. Returns the base prompt unchanged when nothing is retrieved.
 */
async function buildRagSystemPrompt(
  messages: { role: 'user' | 'assistant'; content: string }[],
  scope: { seriesId?: string; bookId?: string; chapterId?: string },
  req: Request,
): Promise<{ systemPrompt: string; citations: ChapterCitation[] }> {
  let systemPrompt = BASE_SYSTEM_PROMPT;
  let citations: ChapterCitation[] = [];

  // Retrieve for the current question, and separately for the one before it.
  // Follow-ups are usually elliptical ("and how long did that last?") and embed
  // to nothing on their own; the previous question carries the nouns. They are
  // kept as separate queries rather than concatenated so neither dilutes the
  // other's embedding.
  const userMessages = messages.filter(m => m.role === 'user');
  const retrievalQuery = (userMessages.at(-1)?.content ?? '').trim();
  if (!retrievalQuery) return { systemPrompt, citations };
  const priorQuery = (userMessages.at(-2)?.content ?? '').trim();

  // Search both the prose chunks and the structured timeline events (the LLM-built
  // "key events" on entities). Events capture plot-defining facts — deaths,
  // betrayals, revelations — that the prose often only alludes to, so they ground
  // questions ("what was Jim's fate") the prose alone answers incompletely.
  const [primaryChunks, priorChunks, timelineHits] = await Promise.all([
    hybridSearchChapterChunks(retrievalQuery, { ...scope, topK: 8 }, req),
    priorQuery
      ? hybridSearchChapterChunks(priorQuery, { ...scope, topK: 3 }, req)
      : Promise.resolve([] as ChunkSearchResult[]),
    searchTimelineEvents(retrievalQuery, { seriesId: scope.seriesId, topK: 5 }, req),
  ]);

  // Current-question hits lead; the follow-up context fills in behind them.
  const seenContent = new Set<string>();
  const chunks = [...primaryChunks, ...priorChunks].filter(c => {
    const key = `${c.chapterId}::${c.content}`;
    if (seenContent.has(key)) return false;
    seenContent.add(key);
    return true;
  });
  if (chunks.length === 0 && timelineHits.length === 0) return { systemPrompt, citations };

  // Chapter-extracted events carry a chapterId, so they share the prose's chapter
  // citations. Manual events have none and are surfaced as un-cited story-bible facts.
  const citedTimelineHits = timelineHits.filter((t): t is TimelineEventSearchResult & { chapterId: string } => !!t.chapterId);
  const uncitedTimelineHits = timelineHits.filter(t => !t.chapterId);

  // Number the distinct source chapters (from both prose chunks and chapter-sourced
  // events) and resolve their titles so the model can cite them inline.
  const distinctChapterIds: string[] = [];
  for (const c of chunks) {
    if (!distinctChapterIds.includes(c.chapterId)) distinctChapterIds.push(c.chapterId);
  }
  for (const t of citedTimelineHits) {
    if (!distinctChapterIds.includes(t.chapterId)) distinctChapterIds.push(t.chapterId);
  }
  const chaptersContainer = getContainer('chapters');
  const titleById = new Map<string, string>();
  await Promise.all(
    distinctChapterIds.map(async cid => {
      try {
        const { resource } = await chaptersContainer.item(cid, cid).read<Chapter>();
        if (resource?.title) titleById.set(cid, resource.title);
      } catch {
        // Leave untitled if the chapter can't be read.
      }
    })
  );
  const numberById = new Map<string, number>();
  distinctChapterIds.forEach((cid, i) => numberById.set(cid, i + 1));
  citations = distinctChapterIds.map(cid => ({
    n: numberById.get(cid)!,
    chapterId: cid,
    title: titleById.get(cid) ?? 'Untitled chapter',
  }));

  // Prose excerpts and chapter-sourced events are both citable by chapter number.
  const proseExcerpts = chunks
    .map(c => `[${numberById.get(c.chapterId)}] (from "${titleById.get(c.chapterId) ?? 'Untitled chapter'}")\n${c.content}`);
  const citedEventExcerpts = citedTimelineHits
    .map(t => `[${numberById.get(t.chapterId)}] (from "${titleById.get(t.chapterId) ?? 'Untitled chapter'}", from ${t.entityName}'s timeline)\n${t.content}`);
  const labeledExcerpts = [...proseExcerpts, ...citedEventExcerpts].join('\n\n---\n\n');
  const commentedOut = commentedOutGuidanceFor(labeledExcerpts);

  systemPrompt +=
    `\n\nThe following are the most relevant excerpts from the author's story, ` +
    `each prefixed with a numbered source tag. Use them to ground your answer.\n\n` +
    `CITATION RULES (follow exactly):\n` +
    `- When a sentence uses information from a source, append that source's citation at the END of the ` +
    `sentence as a bracketed number, written EXACTLY like [1] or [2].\n` +
    `- For multiple sources on one sentence, write them together like [1][2].\n` +
    `- ALWAYS use this exact bracketed-number format. NEVER cite by chapter name, and never use ` +
    `parentheses, footnotes, or superscripts.\n` +
    `- Only cite numbers that appear in the list below.\n` +
    `- If the excerpts don't contain the answer, do NOT invent details and do NOT immediately give up. ` +
    `First consider whether one of your tools could find it — in particular, if the question is about a ` +
    `specific character, place, or thing, call research_entity to look up its story-bible record before ` +
    `telling the author you don't have the information.\n\n` +
    (commentedOut ? `${commentedOut}\n\n` : '') +
    `${labeledExcerpts}`;

  // Un-chaptered (manually authored) events carry no citation number; offer them as
  // background facts the model may use but must not cite with a bracketed number.
  if (uncitedTimelineHits.length > 0) {
    const facts = uncitedTimelineHits.map(t => `- ${t.content}`).join('\n');
    systemPrompt +=
      `\n\nAdditional facts from the author's story bible (character timelines). ` +
      `You may use these to inform your answer, but they have NO citation number — do not attach a ` +
      `bracketed citation to information drawn only from them:\n${facts}`;
  }

  return { systemPrompt, citations };
}

/**
 * Where a chat turn's SSE events go: normally the HTTP response, or a
 * collector when the caller wants the finished answer (see /voice).
 */
interface ChatSink {
  write(chunk: string): unknown;
  end(): unknown;
}

/** Writes the `{sources}` SSE event for the citations the answer actually used. */
function emitUsedCitations(res: ChatSink, answer: string, citations: ChapterCitation[]): void {
  if (citations.length === 0) return;
  const citedNumbers = new Set<number>();
  for (const match of answer.matchAll(/\[([\d,\s]+)\]/g)) {
    for (const num of match[1].split(/[,\s]+/).filter(Boolean)) citedNumbers.add(Number(num));
  }
  const usedCitations = citations.filter(c => citedNumbers.has(c.n));
  if (usedCitations.length > 0) {
    // The answer drew on retrieved chapters — surface the up-front RAG retrieval
    // as a "Used: …" chip, since from the author's view the assistant searched
    // their chapters (the retrieval runs before the agent loop, not as a tool).
    res.write(`data: ${JSON.stringify({ tool: 'search-chapters' })}\n\n`);
    res.write(`data: ${JSON.stringify({ sources: usedCitations })}\n\n`);
  }
}

/** A tool definition in the Chat Completions shape (how every tool here is declared). */
interface FunctionToolDefinition {
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

/**
 * Converts a Chat Completions tool definition to the Responses API shape, which
 * flattens `function` into the tool itself. `strict` stays off: the existing
 * schemas use optional properties that strict mode would reject.
 */
function toResponsesTool(definition: unknown) {
  const { name, description, parameters } = (definition as FunctionToolDefinition).function;
  return {
    type: 'function' as const,
    name,
    description: description ?? null,
    parameters: parameters ?? { type: 'object', properties: {} },
    strict: false,
  };
}

/** The parts of a Responses API output item this loop reads. */
interface ResponseOutputItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
}

/**
 * The conversation so far in a form another deployment accepts: reasoning items
 * belong to the model that produced them, and item ids tie a tool call to that
 * reasoning, so both are dropped.
 */
function withoutModelState(input: unknown[]): unknown[] {
  return input
    .filter(item => (item as ResponseOutputItem).type !== 'reasoning')
    .map(item => {
      const { id: _id, ...rest } = item as Record<string, unknown>;
      return rest;
    });
}

/**
 * Streams a chat turn as SSE: `{content}` deltas, then a `{sources}` event for
 * any cited chapters, then `[DONE]`. Assumes SSE headers are flushed.
 *
 * Runs on the Responses API rather than Chat Completions because some models
 * (gpt-6.1-sol) refuse function tools on /chat/completions.
 *
 * When `tools` are supplied, runs a small agent loop: if the model calls a
 * tool, its result is fed back and the model is re-invoked until it produces a
 * final text answer. Tools may also stream side-effect events to the client
 * (e.g. a navigation instruction). Without tools this is a plain streamed turn.
 *
 * A turn that is rate limited before producing any text is retried on the next
 * chat deployment. The limit often arrives as an event inside a 200 stream, which
 * the OpenAI client's own retries never see.
 */
async function streamChatResponse(
  res: ChatSink,
  systemPrompt: string,
  messages: ModelChatMessage[],
  citations: ChapterCitation[],
  tools: Record<string, ChatTool> | undefined,
  model: string,
): Promise<void> {
  // The running conversation; grows as each turn's output items (reasoning and
  // tool calls) and the tool results are appended.
  let input: unknown[] = [{ role: 'system', content: systemPrompt }, ...messages];
  // Deployments still available to this reply; the first is the one in use.
  const deployments = deploymentsToTry(model);
  const toolDefinitions = tools ? Object.values(tools).map(t => toResponsesTool(t.definition)) : undefined;
  // Lottie URL to emit after the model's final text response (set when a tool with successLottie succeeds).
  let pendingLottie: string | null = null;

  // Factual questions about the story routinely need several rounds -- look up an
  // entity, search the prose for the name it surfaced, search again with a
  // different term when the first misses -- and each round costs a turn. On the
  // final turn tools are withheld so the model must produce text: without that,
  // a question that used its whole budget searching ends as an empty reply.
  const MAX_TURNS = 7;

  try {
    // Bounded loop: model turn → optional tool calls → model turn → … → answer.
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const isFinalTurn = turn === MAX_TURNS - 1;
      if (isFinalTurn && toolDefinitions) {
        input.push({
          role: 'system',
          content:
            'You have no more searches available. Answer now from what you have already found. If it ' +
            'is not enough, say plainly what you could not confirm and name the terms you searched, ' +
            'so the author can point you somewhere better. Do not invent details.',
        });
      }
      let answer = '';
      let output: ResponseOutputItem[] = [];
      for (;;) {
        try {
          const stream = await aiClient(deployments.length > 1).responses.create({
            model: deployments[0],
            input: input as never,
            ...(toolDefinitions && !isFinalTurn ? { tools: toolDefinitions } : {}),
            stream: true,
          });
          for await (const event of stream) {
            if (event.type === 'response.output_text.delta') {
              answer += event.delta;
              res.write(`data: ${JSON.stringify({ content: event.delta })}\n\n`);
            } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
              output = event.response.output as ResponseOutputItem[];
            } else if (event.type === 'response.failed') {
              throw Object.assign(new Error(event.response.error?.message ?? 'Response failed'), {
                code: event.response.error?.code,
              });
            } else if (event.type === 'error') {
              throw Object.assign(new Error(event.message), { code: event.code });
            }
          }
          break;
        } catch (err) {
          // Once text has reached the author a retry would repeat it.
          if (!isRateLimitError(err) || answer || deployments.length === 1) throw err;
          logFallback(deployments[0]!, deployments[1]!);
          deployments.shift();
          input = withoutModelState(input);
        }
      }

      const calls = output.filter(item => item.type === 'function_call');
      if (calls.length === 0 || !tools || isFinalTurn) {
        if (pendingLottie) res.write(`data: ${JSON.stringify({ lottie: pendingLottie })}\n\n`);
        emitUsedCitations(res, answer, citations);
        res.write('data: [DONE]\n\n');
        return;
      }

      // Carry the whole turn forward -- reasoning models need their reasoning
      // items alongside the tool calls they produced -- then run each tool.
      input.push(...output);
      for (const c of calls) {
        const name = c.name ?? '';
        const tool = tools[name];
        // Tell the client which tool ran so it can surface a "Used: …" chip.
        if (name) res.write(`data: ${JSON.stringify({ tool: name })}\n\n`);
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = c.arguments ? JSON.parse(c.arguments) : {};
        } catch {
          // Leave args empty if the model produced invalid JSON.
        }
        // Long-running tools announce themselves before executing so the UI can
        // show progress (e.g. a "generating image" spinner).
        if (tool?.pending) res.write(`data: ${JSON.stringify(tool.pending)}\n\n`);
        const { toolResult, sse, success } = tool
          ? await tool.execute(parsedArgs)
          : { toolResult: { error: `Unknown tool ${name}` }, sse: undefined, success: false };
        if (sse) res.write(`data: ${JSON.stringify(sse)}\n\n`);
        if (success && tool?.successLottie) pendingLottie = tool.successLottie;
        input.push({ type: 'function_call_output', call_id: c.call_id, output: JSON.stringify(toolResult) });
      }
    }
    // Unreachable in practice: the final turn runs without tools and always
    // returns above. Kept so the stream is closed cleanly regardless.
    res.write('data: [DONE]\n\n');
  } catch (err) {
    console.error('Chat session streaming error:', err);
    const isContentFilter = (err as { code?: string })?.code === 'content_filter';
    const errorMessage = isContentFilter
      ? 'Your request was blocked by the content filter. Try rephrasing.'
      : isRateLimitError(err)
        ? AI_BUSY_MESSAGE
        : 'AI error occurred';
    res.write(`data: ${JSON.stringify({ error: errorMessage })}\n\n`);
  } finally {
    res.end();
  }
}

type TitledRecord = { id: string; title?: string };
type NavTarget = 'chapter' | 'book' | 'series' | 'entity';
type TitleMatch = { id: string; title: string; score: number };

/** Scores the best title match (score ≥ 0.5) from a set of titled records. */
function bestTitleMatch(resources: TitledRecord[], title: string): TitleMatch | null {
  const query = title.trim().toLowerCase();
  if (!query) return null;
  const tokens = (s: string) => new Set(s.split(/\W+/).filter(Boolean));
  const queryTokens = tokens(query);
  let best: TitleMatch | null = null;
  for (const r of resources) {
    const t = (r.title ?? '').trim().toLowerCase();
    if (!t) continue;
    let score: number;
    if (t === query) score = 1;
    else if (t.includes(query) || query.includes(t)) score = 0.85;
    else {
      const tt = tokens(t);
      let inter = 0;
      for (const x of queryTokens) if (tt.has(x)) inter++;
      score = tt.size && queryTokens.size ? inter / Math.max(tt.size, queryTokens.size) : 0;
    }
    if (score > (best?.score ?? 0)) best = { id: r.id, title: r.title ?? '', score };
  }
  return best && best.score >= 0.5 ? best : null;
}

const NOT_HIDDEN = '(NOT IS_DEFINED(c.archived) OR c.archived = false) AND (NOT IS_DEFINED(c.deleted) OR c.deleted = false)';

/** Finds the best title match for a given resource kind among the user's items. */
async function resolveByTitle(target: NavTarget, title: string, req: Request): Promise<TitleMatch | null> {
  if (target === 'series') {
    // Series may be owned or shared, so match the series route's access rule.
    const email = req.user!.email;
    const { resources } = await getContainer('series').items
      .query<TitledRecord>({
        query: `SELECT c.id, c.title FROM c WHERE (c.owner = @owner OR ARRAY_CONTAINS(c.collaborators, @email)) AND ${NOT_HIDDEN}`,
        parameters: [{ name: '@owner', value: email }, { name: '@email', value: email }],
      })
      .fetchAll();
    return bestTitleMatch(resources, title);
  }
  const container = target === 'book' ? 'books' : 'chapters';
  const { resources } = await getContainer(container).items
    .query<TitledRecord>(withOwnerFilter(req, `SELECT c.id, c.title FROM c WHERE ${NOT_HIDDEN}`))
    .fetchAll();
  return bestTitleMatch(resources, title);
}

type EntityNameRecord = { id: string; name?: string; title?: string; firstName?: string; lastName?: string; nickname?: string; aliases?: string[] };

/** A concrete string to search the chapter for, plus the reference type to stamp
 *  on the wrapping span. Mirrors the editor's own variant/refType resolution so
 *  the client never has to re-derive forms from its (possibly incomplete) copy
 *  of the entity. */
type EntitySearchTerm = { text: string; refType: string };

/** Builds every name form (and alias) the entity can be referred to by, each
 *  paired with its reference type. Aliases have no dedicated form, so 'other'. */
function buildEntitySearchTerms(e: EntityNameRecord): EntitySearchTerm[] {
  const name = (e.name ?? '').trim();
  const title = (e.title ?? '').trim();
  const parts = name.split(/\s+/).filter(Boolean);
  const first = (e.firstName ?? '').trim() || (parts.length >= 2 ? parts[0]! : '');
  const last = (e.lastName ?? '').trim() || (parts.length >= 2 ? parts[parts.length - 1]! : '');
  const nick = (e.nickname ?? '').trim();
  const out: EntitySearchTerm[] = [];
  const seen = new Set<string>();
  const add = (text: string, refType: string) => {
    const t = text.trim();
    if (!t || seen.has(t.toLowerCase())) return;
    seen.add(t.toLowerCase());
    out.push({ text: t, refType });
  };
  if (title && name) add(`${title} ${name}`, 'title-full-name');
  if (title && last) add(`${title} ${last}`, 'title-last-name');
  if (name) add(name, 'full-name');
  if (first && last) add(`${first} ${last}`, 'full-name');
  add(nick, 'nickname');
  add(first, 'first-name');
  add(last, 'last-name');
  // Aliases are full reference phrases (e.g. "Mark Amherst"), but the prose often
  // uses just one part of them ("Mark"). Offer the whole alias AND its first/last
  // word, mirroring how the primary name is decomposed. Skip articles and
  // one-character tokens so we don't search for "the"/"of"/etc.
  for (const a of e.aliases ?? []) {
    const alias = (a ?? '').trim();
    if (!alias) continue;
    add(alias, 'other');
    const parts = alias.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      for (const part of [parts[0]!, parts[parts.length - 1]!]) {
        if (part.length >= 2 && !ALIAS_STOPWORDS.has(part.toLowerCase())) add(part, 'other');
      }
    }
  }
  return out;
}

/** Tokens skipped when decomposing a multi-word alias into searchable parts. */
const ALIAS_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'at', 'de', 'la', 'le', 'el', 'von', 'van']);

/** True when a name form and a user-named term refer to the same thing, by
 *  whole-word containment in either direction (so "John Markson" matches the
 *  alias form, and "Mark" matches "Mark Johnson"). */
function termMatchesUserPhrase(formText: string, userTerm: string): boolean {
  const f = formText.trim().toLowerCase();
  const u = userTerm.trim().toLowerCase();
  if (!f || !u) return false;
  if (f === u) return true;
  const wb = (hay: string, needle: string) => new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(hay);
  return wb(f, u) || wb(u, f);
}

/** The best human-readable label for an entity, preferring its explicit name. */
function entityDisplayName(e: EntityNameRecord): string {
  return (e.name?.trim() || [e.firstName, e.lastName].filter(Boolean).join(' ').trim() || e.nickname?.trim() || '');
}

/**
 * Finds the best entity (person/place/thing) match for a name, scoring against
 * every name form the user might say (full name, first/last, nickname).
 */
async function resolveEntityByName(name: string, req: Request): Promise<TitleMatch | null> {
  const { resources } = await getContainer('entities').items
    .query<EntityNameRecord>(withOwnerFilter(req, `SELECT c.id, c.name, c.firstName, c.lastName, c.nickname, c.aliases FROM c WHERE ${NOT_HIDDEN}`))
    .fetchAll();
  let best: TitleMatch | null = null;
  for (const e of resources) {
    const aliases = [e.name, e.firstName, e.lastName, e.nickname, [e.firstName, e.lastName].filter(Boolean).join(' '), ...(e.aliases ?? [])]
      .map(a => (a ?? '').trim())
      .filter(Boolean);
    // Reuse the title scorer by treating each alias as a candidate title.
    const match = bestTitleMatch(aliases.map(a => ({ id: e.id, title: a })), name);
    if (match && match.score > (best?.score ?? 0)) {
      best = { id: e.id, title: entityDisplayName(e) || match.title, score: match.score };
    }
  }
  return best;
}

/**
 * Scores how well a queried name matches an entity's name forms, using strict
 * whole-word matching so "Mark" matches the entity "Mark Johnson" (or an alias
 * "Mark") but NOT an unrelated alias that merely contains those letters (e.g.
 * "Markon"). Returns 1 for an exact form, 0.9 when the query is a whole word
 * within a form, and 0 otherwise. Loose substring scoring is deliberately
 * avoided here — wrapping the wrong character's mentions is worse than a miss.
 */
function entityNameMatchScore(forms: string[], query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const wholeWord = new RegExp(`\\b${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  let best = 0;
  for (const form of forms) {
    const f = form.trim().toLowerCase();
    if (!f) continue;
    if (f === q) return 1;
    if (wholeWord.test(f)) best = Math.max(best, 0.9);
  }
  return best;
}

/**
 * Resolves an entity name/alias to candidate matches, ranked by score. Unlike
 * resolveEntityByName this returns every strong candidate so the caller can
 * detect ambiguity (e.g. a name/alias shared by more than one entity) and ask
 * the user which one they mean.
 */
async function resolveEntityCandidates(name: string, req: Request): Promise<{ id: string; name: string; score: number; record: EntityNameRecord }[]> {
  const { resources } = await getContainer('entities').items
    .query<EntityNameRecord>(withOwnerFilter(req, `SELECT c.id, c.name, c.title, c.firstName, c.lastName, c.nickname, c.aliases FROM c WHERE ${NOT_HIDDEN}`))
    .fetchAll();
  const scored: { id: string; name: string; score: number; record: EntityNameRecord }[] = [];
  for (const e of resources) {
    const forms = [e.name, e.firstName, e.lastName, e.nickname, [e.firstName, e.lastName].filter(Boolean).join(' '), ...(e.aliases ?? [])]
      .map(a => (a ?? '').trim())
      .filter(Boolean);
    const score = entityNameMatchScore(forms, name);
    if (score > 0) scored.push({ id: e.id, name: entityDisplayName(e), score, record: e });
  }
  return scored.sort((a, b) => b.score - a.score);
}

/** Adds a note to the end of a book's notes. */
async function createBookNote(req: Request, bookId: string, content: string): Promise<void> {
  const now = new Date().toISOString();
  const email = req.user!.email;
  const { resources: existing } = await getContainer('book-notes').items
    .query({ query: 'SELECT VALUE MAX(c.sortOrder) FROM c WHERE c.bookId = @bookId', parameters: [{ name: '@bookId', value: bookId }] })
    .fetchAll();
  const maxSort = typeof existing[0] === 'number' ? existing[0] : -1;
  const note: BookNote = {
    id: randomUUID(),
    bookId,
    content,
    sortOrder: maxSort + 1,
    owner: email,
    createdBy: email,
    createdAt: now,
    modifiedBy: email,
    modifiedAt: now,
  };
  await getContainer('book-notes').items.create<BookNote>(note);
}

/** Lists the user's (non-hidden) books as {id, title}. */
async function listBooks(req: Request): Promise<{ id: string; title: string }[]> {
  const { resources } = await getContainer('books').items
    .query<TitledRecord>(withOwnerFilter(req, `SELECT c.id, c.title FROM c WHERE ${NOT_HIDDEN}`))
    .fetchAll();
  return resources.map(r => ({ id: r.id, title: r.title ?? '' })).filter(b => b.title);
}

/** Lists the user's (non-hidden) chapters as {id, title}. */
async function listChapters(req: Request): Promise<{ id: string; title: string }[]> {
  const { resources } = await getContainer('chapters').items
    .query<TitledRecord>(withOwnerFilter(req, `SELECT c.id, c.title FROM c WHERE ${NOT_HIDDEN}`))
    .fetchAll();
  return resources.map(r => ({ id: r.id, title: r.title ?? '' })).filter(c => c.title);
}

// Maps are filtered on `archived` only, mirroring the maps route's access rule.
const MAP_NOT_HIDDEN = '(NOT IS_DEFINED(c.archived) OR c.archived = false)';
type MapRecord = { id: string; seriesId: string; title: string; thumbnailUrl?: string };

/** Lists the user's (non-archived) maps, without their drawing data. */
async function listMaps(req: Request): Promise<MapRecord[]> {
  const { resources } = await getContainer('maps').items
    .query<MapRecord>(withOwnerFilter(req, `SELECT c.id, c.seriesId, c.title, c.thumbnailUrl FROM c WHERE ${MAP_NOT_HIDDEN}`))
    .fetchAll();
  return resources
    .filter(m => m.title)
    .map(({ id, seriesId, title, thumbnailUrl }) => ({ id, seriesId, title, thumbnailUrl }));
}

type ChapterEntityRecord = Pick<Entity, 'id' | 'name' | 'firstName' | 'lastName' | 'nickname' | 'personality' | 'isNarrator'>;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Converts plain generated text (paragraphs separated by double newlines) into
 * chapter HTML. Each paragraph becomes a <p> wrapping a data-ai-generated span.
 * Entity names are annotated inline with entity-reference spans.
 */
function buildAnnotatedChapterHtml(plainText: string, entities: ChapterEntityRecord[]): string {
  type NameEntry = { name: string; entityId: string; refType: string };
  const entries: NameEntry[] = [];
  for (const entity of entities) {
    const fullName = entity.name?.trim();
    const firstName = entity.firstName?.trim();
    const lastName = entity.lastName?.trim();
    const nickname = entity.nickname?.trim();
    if (fullName) entries.push({ name: fullName, entityId: entity.id, refType: 'full-name' });
    if (firstName && firstName !== fullName) entries.push({ name: firstName, entityId: entity.id, refType: 'first-name' });
    if (lastName && lastName !== fullName) entries.push({ name: lastName, entityId: entity.id, refType: 'last-name' });
    if (nickname && nickname !== fullName) entries.push({ name: nickname, entityId: entity.id, refType: 'nickname' });
  }
  entries.sort((a, b) => b.name.length - a.name.length);

  const annotate = (text: string): string => {
    if (entries.length === 0) return escapeHtml(text);
    const escapedNames = entries.map(e => e.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp(`\\b(${escapedNames.join('|')})\\b`, 'g');
    let out = '';
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > lastIndex) out += escapeHtml(text.slice(lastIndex, match.index));
      const entry = entries.find(e => e.name === match![0]);
      if (entry) {
        out += `<span data-id="${escapeHtml(entry.entityId)}" data-reference-type="${entry.refType}" class="entity-reference">${escapeHtml(match![0])}</span>`;
      } else {
        out += escapeHtml(match![0]);
      }
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) out += escapeHtml(text.slice(lastIndex));
    return out;
  };

  return plainText
    .split(/\n\n+/)
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => `<p><span data-ai-generated="true">${annotate(p)}</span></p>`)
    .join('');
}

/**
 * Generates HTML content for a new chapter using the AI, grounded in the
 * book's narrator voice and entity list. Returns empty string on failure.
 */
async function generateChapterContent(bookId: string, title: string, description: string, req: Request): Promise<string> {
  let seriesId: string | undefined;
  try {
    const { resource: book } = await getContainer('books').item(bookId, bookId).read<Book>();
    seriesId = book?.seriesId;
  } catch {
    // proceed without series context
  }

  let entities: ChapterEntityRecord[] = [];
  if (seriesId) {
    const { resources } = await getContainer('entities').items
      .query<ChapterEntityRecord>(withOwnerFilter(req, {
        query:
          'SELECT c.id, c.name, c.firstName, c.lastName, c.nickname, c.personality, c.isNarrator ' +
          'FROM c WHERE c.seriesId = @seriesId ' +
          'AND (NOT IS_DEFINED(c.archived) OR c.archived = false) ' +
          'AND (NOT IS_DEFINED(c.deleted) OR c.deleted = false)',
        parameters: [{ name: '@seriesId', value: seriesId }],
      }))
      .fetchAll();
    entities = resources;
  }

  const narrator = entities.find(e => e.isNarrator);
  const nonNarrators = entities.filter(e => !e.isNarrator);
  const entityNames = nonNarrators
    .map(e => e.name?.trim() || [e.firstName, e.lastName].filter(Boolean).join(' ').trim() || '')
    .filter(Boolean);

  let systemPrompt =
    'You are a creative writing assistant helping an author write chapter content. Write in flowing narrative prose with vivid details.';
  if (narrator?.personality) {
    systemPrompt +=
      '\n\nThe story uses a specific narrative voice. Use the following narrator profile to guide the prose style and tone:\n\n' +
      narrator.personality;
  }
  if (entityNames.length > 0) {
    systemPrompt +=
      '\n\nKnown characters and places in this story (use these exact names when referencing them): ' +
      entityNames.join(', ') + '.';
  }
  systemPrompt +=
    '\n\nReturn ONLY the chapter text as plain paragraphs separated by double newlines. ' +
    'Do not include HTML, markdown, or a chapter title heading — write only narrative content.';

  try {
    const response = await createChatCompletion({
      model: await modelFor(req.user, 'chapterDraft'),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Write the content for a chapter titled "${title}" based on the following description:\n\n${description}` },
      ],
      stream: false,
    });
    const generatedText = response.choices[0]?.message?.content?.trim() ?? '';
    if (!generatedText) return '';
    return buildAnnotatedChapterHtml(generatedText, entities);
  } catch (err) {
    console.error('Error generating chapter content:', err);
    return '';
  }
}

/** Creates a chapter at the end of the given book and indexes it for search. */
async function createChapterInBook(bookId: string, title: string, req: Request, description?: string): Promise<{ id: string; title: string }> {
  const chaptersContainer = getContainer('chapters');
  // New chapters go at the end of the book: next sortOrder after the current max.
  const { resources } = await chaptersContainer.items
    .query<{ sortOrder?: number }>(
      withOwnerFilter(req, {
        query: 'SELECT c.sortOrder FROM c WHERE c.bookId = @bookId',
        parameters: [{ name: '@bookId', value: bookId }],
      }),
    )
    .fetchAll();
  const sortOrder = resources.reduce((max, c) => Math.max(max, (c.sortOrder ?? 0) + 1), 0);

  const now = new Date().toISOString();
  const email = req.user!.email;
  const content = description ? await generateChapterContent(bookId, title, description, req) : '';
  const chapter: Chapter = {
    id: randomUUID(),
    title,
    bookId,
    content,
    sortOrder,
    owner: email,
    createdBy: email,
    createdAt: now,
    modifiedBy: email,
    modifiedAt: now,
  };
  const { resource } = await chaptersContainer.items.create<Chapter>(chapter);
  if (resource) await reindexChapterChunks(resource);
  return { id: chapter.id, title };
}

/** Strips HTML tags and collapses whitespace to plain text. */
function stripHtmlToPlain(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Tool that lets the LLM fetch the full text of the chapter being edited.
 * Only injected when the chat is anchored to a specific chapter (chapter-edit context).
 */
function getChapterTextTool(chapterId: string, req: Request): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'get_chapter_text',
        description:
          'Retrieve the full plain text of the chapter currently being edited. Call this when you need ' +
          'the complete chapter content to write dialog that fits the existing voice, suggest plot points ' +
          'that naturally follow what has been written, analyze narrative arc, identify character moments, ' +
          'or give any other context-aware writing assistance that requires reading the whole chapter. ' +
          'Returns the chapter text as plain prose with word count.',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
        },
      },
    },
    execute: async () => {
      try {
        const { resource } = await getContainer('chapters').item(chapterId, chapterId).read<Chapter>();
        if (!resource || resource.owner !== req.user!.email) {
          console.log('[get_chapter_text] access denied for chapterId=%s', chapterId);
          return { toolResult: { error: 'Chapter not found or access denied.' } };
        }
        const text = stripHtmlToPlain(annotateCommentedText(resource.content));
        const wordCount = stripHtmlToPlain(stripCommentedText(resource.content)).split(/\s+/).filter(Boolean).length;
        const note = commentedOutGuidanceFor(text);
        console.log('[get_chapter_text] invoked — chapter="%s" wordCount=%d', resource.title, wordCount);
        return { toolResult: { title: resource.title, text, wordCount, ...(note ? { note } : {}) } };
      } catch {
        console.log('[get_chapter_text] error reading chapterId=%s', chapterId);
        return { toolResult: { error: 'Failed to retrieve chapter text.' } };
      }
    },
  };
}

/**
 * Tool that finds plain-text mentions of an entity in the chapter being edited
 * and offers to wrap them in entity-reference markup. The heavy lifting (scanning
 * the live editor content, prompting the author one match at a time, and wrapping
 * the spans) happens client-side; this tool only resolves which entity the author
 * meant — handling alias lookup and ambiguity — and hands the id to the client.
 */
function getLinkEntityReferencesTool(req: Request): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'link_entity_references',
        description:
          'Find plain-text mentions of a character, place, or thing in the chapter the author is ' +
          'editing and wrap them in entity-reference markup. Use when the author asks to link, tag, ' +
          'mark, or connect references/mentions of an entity. "entityName" is the name or alias the ' +
          'author used (alias lookup is handled for you). Pass "terms" ONLY when the author limits it ' +
          'to specific word(s)/phrase(s); omit it to offer every name form and alias. The author ' +
          'confirms each match in the editor, so do not ask which mentions to change here.',
        parameters: {
          type: 'object',
          properties: {
            entityName: {
              type: 'string',
              description: 'The entity name or alias the author referred to (e.g. "Mark Johnson", "John Markson").',
            },
            terms: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional specific phrase(s) to search for, only when the author restricts the search to them.',
            },
          },
          required: ['entityName'],
        },
      },
    },
    pending: { linkingReferences: true },
    execute: async args => {
      const entityName = String(args['entityName'] ?? '').trim();
      const terms = Array.isArray(args['terms'])
        ? (args['terms'] as unknown[]).map(t => String(t).trim()).filter(Boolean)
        : undefined;
      if (!entityName) {
        return { toolResult: { found: false, message: 'No entity name was given. Ask the author which entity to link.' } };
      }
      const candidates = await resolveEntityCandidates(entityName, req);
      // Require a strong (exact or whole-word) match — a loose partial match risks
      // wrapping a different character's mentions, which is worse than a miss.
      const strong = candidates.filter(c => c.score >= 0.9);
      if (strong.length === 0) {
        return {
          toolResult: {
            found: false,
            message: `No entity matching "${entityName}" was found. Ask the author for the correct name.`,
          },
        };
      }
      // Treat equally-strong matches (same score) as ambiguous so the author picks.
      const top = strong[0]!;
      const contenders = strong.filter(c => c.score >= top.score - 0.001);
      if (contenders.length > 1) {
        return {
          toolResult: {
            found: false,
            ambiguous: true,
            candidates: contenders.map(c => c.name),
            message: `"${entityName}" could refer to more than one entity. Ask the author which one they mean: ${contenders.map(c => c.name).join(', ')}.`,
          },
        };
      }
      // Build the concrete strings to search for from the resolved entity's own
      // record (so aliases are always included). When the author restricted the
      // search to specific phrases, keep only the matching forms.
      const allTerms = buildEntitySearchTerms(top.record);
      let searchTerms = allTerms;
      if (terms && terms.length) {
        const filtered = allTerms.filter(t => terms.some(u => termMatchesUserPhrase(t.text, u)));
        if (filtered.length) searchTerms = filtered;
      }
      if (searchTerms.length === 0) {
        return {
          toolResult: { found: false, message: `Could not determine what text to search for ${top.name}.` },
        };
      }
      return {
        toolResult: { found: true, entityName: top.name, message: `Scanning the chapter for plain-text references to ${top.name}.` },
        sse: { linkEntityReferences: { entityId: top.id, entityName: top.name, terms: searchTerms } },
      };
    },
  };
}

/** Collapses all whitespace to single spaces and trims, for anchor matching. */
function normalizeForAnchor(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Tool that proposes a single targeted edit (insert/replace/delete) to the
 * chapter being edited, anchored to a verbatim snippet of the current text.
 * The server only validates that the anchor locates the edit unambiguously and
 * hands the proposal to the client; the author reviews a before→after card in
 * the chat, can refine it over multiple turns, and applies it into the live
 * editor when satisfied (mirroring the entity-linking hand-off pattern).
 */
function getProposeChapterEditTool(chapterId: string, req: Request): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'propose_chapter_edit',
        description:
          'Propose a single, specific edit to the chapter the author is editing — adding, changing, or ' +
          'removing content — for the author to review and confirm. Use this whenever the author asks to ' +
          'add/insert, change/rewrite/reword, or remove/delete some content and describes what they want. ' +
          'First call get_chapter_text so you know the exact current wording. "anchorText" MUST be copied ' +
          'VERBATIM from the current chapter (exact characters, within a single paragraph) and must be long ' +
          'enough to occur exactly once — include a few surrounding words if a short phrase is ambiguous. ' +
          'For "insert", anchorText is the existing sentence/phrase you insert next to (set "position" to ' +
          'before/after) and "newText" is the content to add. For "replace", anchorText is the exact text ' +
          'to swap out and "newText" is its replacement. For "delete", anchorText is the exact text to ' +
          'remove ("newText" omitted). Keep "explanation" to one short sentence describing the change. If ' +
          'the tool reports the anchor was not found or is ambiguous, fix anchorText and call again.',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['insert', 'replace', 'delete'], description: 'The kind of edit.' },
            anchorText: {
              type: 'string',
              description: 'Verbatim snippet from the current chapter that locates the edit (single paragraph, unique).',
            },
            position: {
              type: 'string',
              enum: ['before', 'after'],
              description: 'For "insert" only: insert the new text before or after the anchor. Defaults to after.',
            },
            newText: {
              type: 'string',
              description: 'The content to add (insert) or the replacement text (replace). Omit for delete.',
            },
            explanation: {
              type: 'string',
              description: 'One short sentence describing the change, shown to the author.',
            },
          },
          required: ['kind', 'anchorText', 'explanation'],
        },
      },
    },
    execute: async args => {
      const kind = String(args['kind'] ?? '').trim();
      const anchorText = String(args['anchorText'] ?? '');
      const position = args['position'] === 'before' ? 'before' : 'after';
      const newText = args['newText'] != null ? String(args['newText']) : '';
      const explanation = String(args['explanation'] ?? '').trim();

      if (kind !== 'insert' && kind !== 'replace' && kind !== 'delete') {
        return { toolResult: { ok: false, message: 'kind must be one of insert, replace, or delete.' } };
      }
      if (!normalizeForAnchor(anchorText)) {
        return { toolResult: { ok: false, message: 'anchorText is required and must be copied from the chapter.' } };
      }
      if ((kind === 'insert' || kind === 'replace') && !newText.trim()) {
        return { toolResult: { ok: false, message: `newText is required for a ${kind} edit.` } };
      }

      // Validate the anchor against the saved chapter text. The live editor is the
      // authority at apply time, but this catches hallucinated/ambiguous anchors now.
      let plain: string;
      try {
        const { resource } = await getContainer('chapters').item(chapterId, chapterId).read<Chapter>();
        if (!resource || resource.owner !== req.user!.email) {
          return { toolResult: { ok: false, message: 'Chapter not found or access denied.' } };
        }
        plain = normalizeForAnchor(stripHtmlToPlain(resource.content ?? ''));
      } catch {
        return { toolResult: { ok: false, message: 'Failed to read the chapter to validate the edit.' } };
      }

      const needle = normalizeForAnchor(anchorText);
      let count = 0;
      for (let i = plain.indexOf(needle); i !== -1; i = plain.indexOf(needle, i + 1)) count++;
      if (count === 0) {
        return {
          toolResult: {
            ok: false,
            message:
              'anchorText was not found in the chapter. Copy it verbatim from get_chapter_text (exact wording) and try again.',
          },
        };
      }
      if (count > 1) {
        return {
          toolResult: {
            ok: false,
            message: `anchorText matches ${count} places in the chapter. Make it longer / more specific so it occurs exactly once.`,
          },
        };
      }

      const proposal = {
        kind,
        anchorText,
        ...(kind === 'insert' ? { position } : {}),
        ...(kind === 'delete' ? {} : { newText }),
        explanation: explanation || 'Proposed edit',
      };
      return {
        toolResult: {
          ok: true,
          message: 'Proposed the edit. Tell the author it is ready below to review, refine, or apply.',
        },
        sse: { proposeChapterEdit: proposal },
      };
    },
  };
}

/** Lists the series the user owns or collaborates on, as {id, title}. */
async function listSeries(req: Request): Promise<{ id: string; title: string }[]> {
  const email = req.user!.email;
  const { resources } = await getContainer('series').items
    .query<TitledRecord>({
      query: `SELECT c.id, c.title FROM c WHERE (c.owner = @owner OR ARRAY_CONTAINS(c.collaborators, @email)) AND ${NOT_HIDDEN}`,
      parameters: [{ name: '@owner', value: email }, { name: '@email', value: email }],
    })
    .fetchAll();
  return resources.map(r => ({ id: r.id, title: r.title ?? '' }));
}

/** Resolves the series a chapter belongs to (chapter → book → series), or null. */
async function seriesIdForChapter(chapterId: string, req: Request): Promise<string | null> {
  try {
    const { resource: chapter } = await getContainer('chapters').item(chapterId, chapterId).read<Chapter>();
    if (!chapter || chapter.owner !== req.user!.email) return null;
    const { resource: book } = await getContainer('books').item(chapter.bookId, chapter.bookId).read<Book>();
    return book?.seriesId ?? null;
  } catch {
    return null;
  }
}

/** Per-request context for propose_entity: where the author is, plus their
 *  configured gender/race/orientation choices so the draft matches the form. */
interface ProposeEntityContext {
  chapterId?: string;
  /** The series the client last had in view — a hint, not authoritative. */
  seriesIdHint?: string;
  options?: { gender?: string[]; race?: string[]; orientation?: string[] };
  /** Images generated earlier in this chat, numbered from 1 in this order. */
  images?: ChatImage[];
}

/** Generated images are stored as `<uuid>.png` with a `<uuid>_thumb.webp` thumbnail. */
const GENERATED_IMAGE = /^([0-9a-f-]{36})\.png$/i;
const GENERATED_THUMB = /^([0-9a-f-]{36})_thumb\.webp$/i;
const MAX_CHAT_IMAGES = 24;

/** Keeps only well-formed generated-image pairs from the client's list of the
 *  chat's images (oldest first), capped to the most recent MAX_CHAT_IMAGES. */
function sanitizeChatImages(raw: unknown): ChatImage[] {
  if (!Array.isArray(raw)) return [];
  const fileId = (url: unknown, pattern: RegExp) => {
    if (typeof url !== 'string') return null;
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:') return null;
      return u.pathname.split('/').pop()?.match(pattern)?.[1]?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  };
  const out: ChatImage[] = [];
  for (const img of raw as { url?: unknown; thumbnailUrl?: unknown; prompt?: unknown }[]) {
    const id = fileId(img?.url, GENERATED_IMAGE);
    if (!id || fileId(img?.thumbnailUrl, GENERATED_THUMB) !== id) continue;
    const prompt = typeof img.prompt === 'string' ? img.prompt.trim().slice(0, 400) : '';
    out.push({ url: img.url as string, thumbnailUrl: img.thumbnailUrl as string, ...(prompt ? { prompt } : {}) });
  }
  return out.slice(-MAX_CHAT_IMAGES);
}

/** Lists the chat's images for the model so it can pick them by number. */
function chatImagesGuidance(images: ChatImage[]): string {
  if (!images.length) return '';
  const list = images.map((img, i) => `[${i + 1}] ${img.prompt ?? '(no description)'}`).join('\n');
  return (
    '\n\nPICTURES GENERATED IN THIS CHAT (numbered oldest to newest; the author sees them above):\n' + list +
    '\nWhen the author wants any of these as the profile picture or in the gallery of a character, place, or ' +
    'thing (e.g. "use the second one", "use these options", "the one with the scar"), pass their numbers: to ' +
    'propose_entity (profileImage / galleryImages) for an entity being created, or to propose_entity_pictures ' +
    'for one that already exists (including one the author just saved). When the author creates an entity ' +
    'after generating pictures of it, include those pictures even if they did not mention them: the one they ' +
    'preferred (or the first) as profileImage, and all of them in galleryImages. Never include pictures of ' +
    'something else.'
  );
}

/** JSON-schema properties for picking chat images by number. */
function imagePickProperties(count: number): Record<string, unknown> {
  return {
    profileImage: {
      type: 'integer', minimum: 1, maximum: count,
      description: 'Number of the chat picture to use as the profile picture.',
    },
    galleryImages: {
      type: 'array', items: { type: 'integer', minimum: 1, maximum: count },
      description: 'Numbers of the chat pictures to add to the photo gallery (the profile picture is added automatically).',
    },
  };
}

type ImagePicks = Partial<Pick<Entity, 'thumbnailUrl' | 'originalUrl' | 'photos'>>;

/** Resolves the model's picture numbers to a profile picture and gallery photos
 *  (the profile picture first). Numbers outside the list are reported back. */
function pickChatImages(images: ChatImage[], args: Record<string, unknown>): { picks: ImagePicks; invalid: unknown[] } {
  const invalid: unknown[] = [];
  const at = (n: unknown): ChatImage | undefined => {
    const img = typeof n === 'number' && Number.isInteger(n) ? images[n - 1] : undefined;
    if (!img) invalid.push(n);
    return img;
  };
  const profile = args['profileImage'] != null ? at(args['profileImage']) : undefined;
  const requested = Array.isArray(args['galleryImages']) ? args['galleryImages'].map(at) : [];
  const gallery = [profile, ...requested]
    .filter((img, i, all): img is ChatImage => !!img && all.findIndex(o => o?.url === img.url) === i);
  const picks: ImagePicks = {};
  if (profile) Object.assign(picks, { thumbnailUrl: profile.thumbnailUrl, originalUrl: profile.url });
  if (gallery.length) picks.photos = gallery.map(img => ({ url: img.url, thumbnailUrl: img.thumbnailUrl }));
  return { picks, invalid };
}

/** A short, LLM-readable summary of which pictures were picked. */
function describeImagePicks(picks: ImagePicks, invalid: unknown[]): string {
  const parts: string[] = [];
  if (picks.thumbnailUrl) parts.push('a profile picture');
  if (picks.photos?.length) parts.push(`${picks.photos.length} gallery picture${picks.photos.length === 1 ? '' : 's'}`);
  return (
    (parts.length ? ` The draft includes ${parts.join(' and ')} from this chat.` : '') +
    (invalid.length ? ` Picture number(s) ${invalid.join(', ')} do not exist and were ignored.` : '')
  );
}

const ENTITY_REFERENCES = ['full-name', 'first-name', 'last-name', 'nickname', 'title-full-name', 'title-last-name'] as const;

/**
 * Tool that drafts a new story-bible entity from what the conversation and the
 * story establish. It never writes the entity: it resolves the series, guards
 * against duplicates, normalizes the fields, and hands the draft to the client,
 * which opens the entity form prefilled for the author to review and save.
 */
function getProposeEntityTool(req: Request, ctx: ProposeEntityContext): ChatTool {
  const optionList = (key: 'gender' | 'race' | 'orientation') => (ctx.options?.[key] ?? []).filter(o => typeof o === 'string' && o.trim());
  const optionProp = (key: 'gender' | 'race' | 'orientation', label: string) => {
    const opts = optionList(key);
    return opts.length
      ? { type: 'string', enum: opts, description: `PERSON only: ${label}, chosen from the author's options. Omit if unknown.` }
      : { type: 'string', description: `PERSON only: ${label}. Omit if unknown.` };
  };

  return {
    definition: {
      type: 'function',
      function: {
        name: 'propose_entity',
        description:
          'Draft a new character, place, or thing (entity) for the author\'s story bible and open the entity ' +
          'form prefilled with it, for the author to review, adjust, and save. This does NOT save anything. ' +
          'Fill every field the conversation or story supports, and leave out anything that is not supported — ' +
          'never invent details. Omit "seriesName" unless the author named a series; if the tool reports it ' +
          'needs a series, ask the author which one and call again. If it reports a possible duplicate, ask the ' +
          'author and only call again with "confirmedNew": true if they say it is a different entity.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'The full display name, e.g. "Malik Rashid al-Harbi" or "The Silver Oasis".' },
            type: { type: 'string', enum: ['PERSON', 'PLACE', 'THING'], description: 'PERSON for characters (including animals/beings), PLACE for locations, THING for objects, organizations, and concepts.' },
            title: { type: 'string', description: 'PERSON only: an honorific or rank, e.g. "Sheikh", "Dr", "Captain".' },
            firstName: { type: 'string', description: 'PERSON only: given name.' },
            lastName: { type: 'string', description: 'PERSON only: family name / surname / nisba, e.g. "al-Harbi".' },
            nickname: { type: 'string', description: 'A familiar or short name, e.g. "Rashid".' },
            aliases: {
              type: 'array',
              items: { type: 'string' },
              description: 'Other names or forms the entity is referred to by in the story (not repeating name/nickname).',
            },
            preferredReference: {
              type: 'string',
              enum: ENTITY_REFERENCES,
              description: 'How the prose usually refers to the entity. Title-based forms require "title".',
            },
            biography: { type: 'string', description: '2–4 sentences summarizing what is known: role, background, notable facts. Only supported details.' },
            personality: { type: 'string', description: 'PERSON only: temperament and traits, if the story or author established them.' },
            gender: optionProp('gender', 'gender'),
            race: optionProp('race', 'race / ethnicity'),
            orientation: optionProp('orientation', 'sexual orientation'),
            seriesName: { type: 'string', description: 'The series to add it to, only if the author named one.' },
            confirmedNew: { type: 'boolean', description: 'Set true only after the author confirmed this is not the existing entity the tool flagged.' },
            ...(ctx.images?.length ? imagePickProperties(ctx.images.length) : {}),
          },
          required: ['name', 'type'],
        },
      },
    },
    execute: async args => {
      const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string).trim() : '');
      const name = str('name');
      const type = str('type').toUpperCase();
      if (!name) return { toolResult: { ok: false, message: 'name is required.' } };
      if (type !== 'PERSON' && type !== 'PLACE' && type !== 'THING') {
        return { toolResult: { ok: false, message: 'type must be PERSON, PLACE, or THING.' } };
      }

      // Series: an explicitly named series wins, then the chapter being edited,
      // then the series the client last had open, then the author's only series.
      const series = await listSeries(req);
      const seriesName = str('seriesName');
      let target: { id: string; title: string } | undefined;
      if (seriesName) {
        const match = bestTitleMatch(series, seriesName);
        target = match ? series.find(s => s.id === match.id) : undefined;
      } else {
        const fromChapter = ctx.chapterId ? await seriesIdForChapter(ctx.chapterId, req) : null;
        target =
          series.find(s => s.id === fromChapter) ??
          series.find(s => s.id === ctx.seriesIdHint) ??
          (series.length === 1 ? series[0] : undefined);
      }
      if (!target) {
        return {
          toolResult: {
            ok: false,
            needSeries: true,
            availableSeries: series.map(s => s.title),
            message: seriesName
              ? `No series matching "${seriesName}" was found. Ask the author which series to add it to, choosing from availableSeries.`
              : 'Ask the author which series to add this entity to, choosing from availableSeries.',
          },
        };
      }

      // Duplicate guard: an existing entity in the series already answering to this exact name.
      if (args['confirmedNew'] !== true) {
        const { resources } = await getContainer('entities').items
          .query<EntityNameRecord>({
            query: `SELECT c.id, c.name, c.title, c.firstName, c.lastName, c.nickname, c.aliases FROM c WHERE c.seriesId = @seriesId AND ${NOT_HIDDEN}`,
            parameters: [{ name: '@seriesId', value: target.id }],
          })
          .fetchAll();
        const dupe = resources.find(e =>
          entityNameMatchScore([e.name ?? '', [e.firstName, e.lastName].filter(Boolean).join(' '), ...(e.aliases ?? [])], name) === 1,
        );
        if (dupe) {
          return {
            toolResult: {
              ok: false,
              possibleDuplicate: { id: dupe.id, name: entityDisplayName(dupe) },
              message:
                `"${target.title}" already has an entity named "${entityDisplayName(dupe)}". Tell the author and ask ` +
                'whether to open the existing one (navigate) or create a separate entity anyway (call again with confirmedNew: true).',
            },
          };
        }
      }

      const isPerson = type === 'PERSON';
      const pick = (k: string, personOnly = false) => (personOnly && !isPerson ? '' : str(k));
      // Match an option case-insensitively to the author's configured spelling;
      // drop values the form's select can't show rather than silently hiding them.
      const dropped: string[] = [];
      const option = (k: 'gender' | 'race' | 'orientation') => {
        const v = pick(k, true);
        const opts = optionList(k);
        if (!v || !opts.length) return v;
        const hit = opts.find(o => o.toLowerCase() === v.toLowerCase());
        if (!hit) dropped.push(`${k} "${v}"`);
        return hit ?? '';
      };

      const nickname = pick('nickname');
      const seen = new Set([name.toLowerCase(), nickname.toLowerCase()]);
      const aliases = (Array.isArray(args['aliases']) ? args['aliases'] : [])
        .map(a => String(a ?? '').trim())
        .filter(a => a && !seen.has(a.toLowerCase()) && seen.add(a.toLowerCase()));

      const title = pick('title', true);
      const refArg = str('preferredReference');
      const preferredReference = (ENTITY_REFERENCES as readonly string[]).includes(refArg) &&
        (title || !refArg.startsWith('title-')) &&
        (isPerson || refArg === 'full-name' || refArg === 'nickname')
        ? (refArg as EntityReference)
        : undefined;

      const draft: EntityProposal['entity'] = { name, type };
      const fields = {
        title, firstName: pick('firstName', true), lastName: pick('lastName', true), nickname,
        biography: pick('biography'), personality: pick('personality', true),
        gender: option('gender'), race: option('race'), orientation: option('orientation'),
      };
      for (const [k, v] of Object.entries(fields)) if (v) (draft as Record<string, unknown>)[k] = v;
      if (aliases.length) draft.aliases = aliases;
      if (preferredReference) draft.preferredReference = preferredReference;

      const images = ctx.images ?? [];
      const { picks, invalid } = pickChatImages(images, args);
      Object.assign(draft, picks);

      const proposal: EntityProposal = {
        seriesId: target.id,
        seriesTitle: target.title,
        entity: draft,
        ...(images.length ? { chatImages: images } : {}),
      };
      return {
        toolResult: {
          ok: true,
          series: target.title,
          prefilled: Object.keys(draft),
          ...(dropped.length ? { droppedValues: dropped } : {}),
          message:
            'The entity form is now open for the author, prefilled with this draft. It is NOT saved yet — the ' +
            'author reviews and saves it. Tell them so in one short sentence; do not list every field.' +
            describeImagePicks(picks, invalid) +
            (dropped.length ? ` These values did not match the author's options and were left blank: ${dropped.join(', ')}.` : ''),
        },
        sse: { proposeEntity: proposal },
      };
    },
  };
}

/**
 * Tool that proposes pictures generated in this chat as the profile picture
 * and/or gallery photos of an EXISTING entity (e.g. one the author just saved).
 * Like propose_entity it writes nothing: the client opens the entity form with
 * the picks applied for the author to review and save. Only offered when the
 * chat has generated pictures.
 */
function getProposeEntityPicturesTool(req: Request, images: ChatImage[]): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'propose_entity_pictures',
        description:
          'Propose pictures generated in this chat as the profile picture and/or gallery photos of an existing ' +
          'character, place, or thing (entity), including one the author just created. Opens the entity form with ' +
          'the pictures applied for the author to review and save; it does NOT save anything. Use propose_entity ' +
          'instead for an entity that does not exist yet. If the name is ambiguous or not found, ask the author.',
        parameters: {
          type: 'object',
          properties: {
            entityName: { type: 'string', description: 'The name, nickname, or alias of the existing entity.' },
            ...imagePickProperties(images.length),
          },
          required: ['entityName'],
        },
      },
    },
    execute: async args => {
      const entityName = String(args['entityName'] ?? '').trim();
      const { picks, invalid } = pickChatImages(images, args);
      if (!picks.photos?.length) {
        return {
          toolResult: {
            ok: false,
            message: 'No valid picture numbers were given. Pass profileImage and/or galleryImages from the numbered list.' +
              describeImagePicks(picks, invalid),
          },
        };
      }
      const strong = (await resolveEntityCandidates(entityName, req)).filter(c => c.score >= 0.9);
      const top = strong[0];
      if (!top) {
        return {
          toolResult: {
            ok: false,
            message: `No entity matching "${entityName}" was found. Ask the author which entity they mean, or offer to create it.`,
          },
        };
      }
      const contenders = strong.filter(c => c.score >= top.score - 0.001);
      if (contenders.length > 1) {
        return {
          toolResult: {
            ok: false,
            ambiguous: true,
            candidates: contenders.map(c => c.name),
            message: `"${entityName}" could refer to more than one entity. Ask the author which one they mean: ${contenders.map(c => c.name).join(', ')}.`,
          },
        };
      }
      const { resource: entity } = await getContainer('entities').item(top.id, top.id).read<Entity>();
      if (!entity) return { toolResult: { ok: false, message: `Could not load ${top.name}.` } };
      const series = (await listSeries(req)).find(s => s.id === entity.seriesId);

      const proposal: EntityProposal = {
        entityId: entity.id,
        seriesId: entity.seriesId,
        ...(series ? { seriesTitle: series.title } : {}),
        entity: { name: entity.name, type: entity.type, ...picks },
        chatImages: images,
      };
      return {
        toolResult: {
          ok: true,
          entity: entity.name,
          message:
            `The entity form for ${entity.name} is now open with the pictures applied. Nothing is saved until the ` +
            'author saves it; tell them so in one short sentence.' + describeImagePicks(picks, invalid),
        },
        sse: { proposeEntity: proposal },
      };
    },
  };
}

/** A compact, LLM-readable timeline event (only the fields worth reasoning over). */
type ResearchTimelineEvent = { name: string; timeframe?: string; description?: string; location?: string };
/** A compact, LLM-readable relationship: who, how, and any note. */
type ResearchRelationship = { partner: string; type: string; description?: string };

/**
 * Assembles the full story-bible record for one entity — its profile fields, its
 * timeline of events (ordered along the timeline), and its relationships (either
 * direction, enriched with the partner's name) — shaped for the LLM to answer
 * questions from. Returns null when the entity is missing, deleted, or not owned
 * by the requester. Mirrors the queries the entity/timeline/relationship routes use.
 */
async function buildEntityResearch(entityId: string, req: Request): Promise<Record<string, unknown> | null> {
  const { resource: entity } = await getContainer('entities').item(entityId, entityId).read<Entity>();
  if (!entity || entity.owner !== req.user!.email || entity.deleted) return null;

  // Timeline events live in their own container, partitioned by entityId.
  const { resources: rawEvents } = await getContainer('timeline-events').items
    .query<TimelineEvent>(
      withOwnerFilter(req, {
        query: 'SELECT * FROM c WHERE c.entityId = @entityId',
        parameters: [{ name: '@entityId', value: entityId }],
      }),
      { partitionKey: entityId },
    )
    .fetchAll();
  const timelineEvents: ResearchTimelineEvent[] = rawEvents
    .sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity))
    .map(e => ({ name: e.name, timeframe: e.timeframe || undefined, description: e.description || undefined, location: e.location || undefined }));

  // Relationships reference partners only by id, so resolve their names.
  const { resources: rels } = await getContainer('entity-relationships').items
    .query<EntityRelationship>(
      withOwnerFilter(req, {
        query: 'SELECT * FROM c WHERE c.sourceEntityId = @id OR c.targetEntityId = @id',
        parameters: [{ name: '@id', value: entityId }],
      }),
    )
    .fetchAll();
  let relationships: ResearchRelationship[] = [];
  if (rels.length) {
    const partnerIds = [...new Set(rels.map(r => (r.sourceEntityId === entityId ? r.targetEntityId : r.sourceEntityId)))];
    const params = partnerIds.map((id, i) => ({ name: `@p${i}`, value: id }));
    const inClause = params.map(p => p.name).join(', ');
    const { resources: partners } = await getContainer('entities').items
      .query<Pick<Entity, 'id' | 'name' | 'deleted' | 'archived'>>(
        withOwnerFilter(req, {
          query: `SELECT c.id, c.name, c.deleted, c.archived FROM c WHERE c.id IN (${inClause})`,
          parameters: params,
        }),
      )
      .fetchAll();
    const nameById = new Map(partners.filter(p => !p.deleted && !p.archived).map(p => [p.id, p.name]));
    relationships = rels.flatMap(r => {
      const partner = nameById.get(r.sourceEntityId === entityId ? r.targetEntityId : r.sourceEntityId);
      return partner ? [{ partner, type: r.relationshipType, description: r.description || undefined }] : [];
    });
  }

  const loc = entity.location;
  const location =
    loc?.type === 'real-world'
      ? loc.realWorld?.address || (loc.realWorld ? `${loc.realWorld.lat}, ${loc.realWorld.lng}` : undefined)
      : loc?.type === 'fictional'
        ? 'Placed on a fictional map'
        : undefined;

  // Drop empty fields so the model isn't fed a wall of nulls.
  const record: Record<string, unknown> = {
    name: entity.name,
    type: entity.type,
    title: entity.title || undefined,
    nickname: entity.nickname || undefined,
    aliases: entity.aliases?.length ? entity.aliases : undefined,
    isNarrator: entity.isNarrator || undefined,
    gender: entity.gender || undefined,
    race: entity.race || undefined,
    biography: entity.biography || undefined,
    personality: entity.personality || undefined,
    location,
    timelineEvents: timelineEvents.length ? timelineEvents : undefined,
    relationships: relationships.length ? relationships : undefined,
  };
  for (const k of Object.keys(record)) if (record[k] === undefined) delete record[k];
  return record;
}

/** True when the entity exists, isn't deleted, and belongs to the requester. */
async function ownsEntity(entityId: string, req: Request): Promise<boolean> {
  try {
    const { resource } = await getContainer('entities').item(entityId, entityId).read<Entity>();
    return !!resource && !resource.deleted && resource.owner === req.user!.email;
  } catch {
    return false;
  }
}

/**
 * Prompt suffix for a chat attached to an entity: names the entity as the
 * conversation's subject and inlines its story-bible record, so "what's her
 * backstory?" works without the author restating who they mean. Empty when the
 * entity can't be loaded (missing, deleted, or someone else's).
 */
async function buildAttachedEntityPrompt(entityId: string, req: Request): Promise<string> {
  let record: Record<string, unknown> | null = null;
  try {
    record = await buildEntityResearch(entityId, req);
  } catch (err) {
    console.error('[quick-chat] could not load attached entity %s:', entityId, err);
  }
  if (!record) return '';
  return (
    `\n\nATTACHED ENTITY: This conversation is attached to the author's story-bible entry for ` +
    `"${record['name']}". Unless the author clearly means someone or something else, treat questions ` +
    `and pronouns ("she", "it", "this place") as referring to ${record['name']}. Their record:\n` +
    JSON.stringify(record)
  );
}

/**
 * Resolves a name/alias the model passed to exactly one entity, or returns the
 * tool result explaining why it couldn't (missing name, no match, ambiguous).
 */
async function resolveSingleEntity(
  rawName: string,
  verb: string,
  req: Request,
): Promise<{ top: { id: string; name: string } } | { toolResult: unknown }> {
  const entityName = rawName.trim();
  if (!entityName) {
    return { toolResult: { found: false, message: `No entity name was given. Ask the author which entity to ${verb}.` } };
  }
  const candidates = await resolveEntityCandidates(entityName, req);
  // Require a strong (exact or whole-word) match so we don't pick the wrong entity.
  const strong = candidates.filter(c => c.score >= 0.9);
  if (strong.length === 0) {
    return {
      toolResult: { found: false, message: `No entity matching "${entityName}" was found. Tell the author you have no record of that entity.` },
    };
  }
  const top = strong[0]!;
  const contenders = strong.filter(c => c.score >= top.score - 0.001);
  if (contenders.length > 1) {
    return {
      toolResult: {
        found: false,
        ambiguous: true,
        candidates: contenders.map(c => c.name),
        message: `"${entityName}" could refer to more than one entity. Ask the author which one they mean: ${contenders.map(c => c.name).join(', ')}.`,
      },
    };
  }
  return { top };
}

/** Longest edge, in pixels, of a profile picture sent to the model. */
const MODEL_IMAGE_MAX_EDGE = 1024;

/**
 * Loads an entity's profile picture as a JPEG data URL sized for the model, or
 * null when it has none (or only a video). Failures are logged and swallowed so
 * a description can still be written from the record alone.
 */
async function loadEntityProfilePicture(entityId: string, req: Request): Promise<string | null> {
  const { resource: entity } = await getContainer('entities').item(entityId, entityId).read<Entity>();
  if (!entity || entity.owner !== req.user!.email) return null;
  const url = [entity.originalUrl, entity.thumbnailUrl].find(u => u && !isVideoUrl(u));
  const filename = url?.split(/[?#]/)[0].split('/').pop();
  if (!filename) return null;
  try {
    const { data } = await downloadBlob(filename);
    const jpeg = await sharp(data)
      .rotate()
      .resize(MODEL_IMAGE_MAX_EDGE, MODEL_IMAGE_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch (err) {
    console.error('[describe_entity] failed to load profile picture for %s:', entityId, err);
    return null;
  }
}

const DESCRIBE_ENTITY_SYSTEM_PROMPT =
  'You write descriptions of characters, places, and things for a novelist\'s story. You are given the ' +
  'entity\'s story-bible record (JSON) and, when it has one, its profile picture. Write a rich, vivid ' +
  'prose description, ready to drop into the author\'s manuscript or story bible.\n' +
  '- Treat the picture as canon for appearance. Describe what it actually shows in concrete detail: for a ' +
  'person — apparent age, build, face, eyes, hair, skin, expression, clothing, accessories, posture; for a ' +
  'place — architecture, landscape, light, weather, scale; for a thing — shape, materials, colours, wear. ' +
  'Draw mood and presence from it too.\n' +
  '- Weave in everything the record provides (title, nickname, biography, personality, location, ' +
  'relationships, timeline) so the description says who they are, not just how they look.\n' +
  '- Do not invent backstory, events, relationships, or names the record does not state. Do not mention ' +
  'the picture, the record, or the story bible — write as if describing them directly.\n' +
  '- Unless the author\'s instructions say otherwise: two to four paragraphs, third person, present the ' +
  'entity by name, no headings or bullet points.\n' +
  'Return only the description.';

/**
 * The records describe_entity tries, gentlest last: the full record; then one
 * without timeline events and with relationships reduced to partner + type
 * (the descriptions of what happened are what trips the violence filter); then
 * just identity, biography, and personality.
 */
export function describeRecordVariants(record: Record<string, unknown>): Record<string, unknown>[] {
  const { timelineEvents, relationships, ...rest } = record;
  const variants = [record];
  if (timelineEvents || relationships) {
    const rels = Array.isArray(relationships)
      ? (relationships as ResearchRelationship[]).map(r => ({ partner: r.partner, type: r.type }))
      : undefined;
    variants.push(rels?.length ? { ...rest, relationships: rels } : rest);
    if (rels?.length) variants.push(rest);
  }
  return variants;
}

/**
 * The content-filter categories that blocked a request, from either an Azure
 * error body (`innererror.content_filter_result`) or a filtered choice
 * (`content_filter_results`). Empty when Azure didn't say.
 */
export function contentFilterCategories(source: unknown): string[] {
  const s = source as {
    innererror?: { content_filter_result?: Record<string, { filtered?: boolean; severity?: string }> };
    content_filter_results?: Record<string, { filtered?: boolean; severity?: string }>;
  } | null;
  const results = s?.innererror?.content_filter_result ?? s?.content_filter_results ?? {};
  return Object.entries(results)
    .filter(([, r]) => r?.filtered)
    .map(([category, r]) => (r.severity ? `${category} (${r.severity})` : category));
}

/**
 * Tool that writes a description of an entity from its story-bible record and
 * profile picture. The description is generated by a dedicated vision call so
 * the chat model gets finished prose back rather than having to see the image.
 */
export function getDescribeEntityTool(req: Request): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'describe_entity',
        description:
          'Write a rich prose description of a character, place, or thing (entity) from the author\'s story ' +
          'bible, using both its record (biography, personality, relationships, ...) and its profile picture ' +
          'for physical appearance. Call this whenever the author asks you to describe an entity or write a ' +
          'description, sketch, or profile of one. Returns the finished description.',
        parameters: {
          type: 'object',
          properties: {
            entityName: {
              type: 'string',
              description: 'The name, nickname, or alias of the entity to describe (e.g. "Elara", "the Duke").',
            },
            instructions: {
              type: 'string',
              description:
                'Optional length, tone, point of view, or focus the author asked for (e.g. "one paragraph", ' +
                '"first person, from Mara\'s POV", "focus on his clothing").',
            },
          },
          required: ['entityName'],
        },
      },
    },
    pending: { researchingEntity: true },
    execute: async args => {
      const resolved = await resolveSingleEntity(String(args['entityName'] ?? ''), 'describe', req);
      if ('toolResult' in resolved) return resolved;
      const { top } = resolved;
      const [record, picture] = await Promise.all([
        buildEntityResearch(top.id, req),
        loadEntityProfilePicture(top.id, req),
      ]);
      if (!record) {
        return { toolResult: { found: false, message: `Could not load the record for ${top.name}.` } };
      }
      const instructions = String(args['instructions'] ?? '').trim();
      const model = await modelFor(req.user, 'entityWriting');
      // A benign character can still trip Azure's violence filter when their
      // timeline records what happened *to* them (a shopkeeper murdered in a
      // robbery). Try the full record first, then progressively gentler ones.
      const variants = describeRecordVariants(record);
      let filteredCategories: string[] = [];
      for (const [attempt, variant] of variants.entries()) {
        const recordText = await sanitizeForModeration(JSON.stringify(variant, null, 2));
        const userText =
          `Story-bible record:\n${recordText}\n\n` +
          (picture ? 'Profile picture attached.' : 'No profile picture is available — describe from the record only.') +
          (instructions ? `\n\nAuthor's instructions: ${instructions}` : '');
        try {
          const completion = await createChatCompletion({
            model,
            messages: [
              { role: 'system', content: DESCRIBE_ENTITY_SYSTEM_PROMPT },
              {
                role: 'user',
                content: [
                  { type: 'text', text: userText },
                  ...(picture ? [{ type: 'image_url' as const, image_url: { url: picture, detail: 'high' as const } }] : []),
                ],
              },
            ],
          });
          const choice = completion.choices[0];
          // The completion filter cuts the text off mid-sentence rather than
          // throwing, so a truncated description must not count as success.
          if (choice?.finish_reason === 'content_filter') {
            filteredCategories = contentFilterCategories(choice);
            console.warn('[describe_entity] output filtered — entity="%s" attempt=%d categories=%s', top.name, attempt, filteredCategories.join(','));
            continue;
          }
          const description = choice?.message?.content?.trim() ?? '';
          console.log('[describe_entity] invoked — entity="%s" picture=%s attempt=%d', top.name, !!picture, attempt);
          if (!description) {
            return { toolResult: { found: true, message: `Could not write a description of ${top.name}. Tell the author.` } };
          }
          return {
            toolResult: {
              found: true,
              entityName: top.name,
              usedProfilePicture: !!picture,
              description,
              ...(attempt > 0
                ? { note: 'Some violent story events were left out of this description so it would pass the content filter.' }
                : {}),
            },
          };
        } catch (err) {
          if ((err as { code?: string })?.code !== 'content_filter') {
            console.error('[describe_entity] description failed:', err);
            return { toolResult: { found: true, message: `Writing the description of ${top.name} failed. Tell the author to try again.` } };
          }
          filteredCategories = contentFilterCategories((err as { error?: unknown }).error);
          console.warn('[describe_entity] prompt filtered — entity="%s" attempt=%d categories=%s', top.name, attempt, filteredCategories.join(','));
        }
      }
      const reason = filteredCategories.length ? ` (flagged: ${filteredCategories.join(', ')})` : '';
      return {
        toolResult: {
          found: true,
          filtered: true,
          categories: filteredCategories,
          message:
            `Azure's content filter blocked the description of ${top.name}${reason}, even with violent story events ` +
            `left out. The trigger is likely in their biography, personality, or profile picture. Tell the author ` +
            `this, including the flagged categories.`,
        },
      };
    },
  };
}

/**
 * Tool that looks up an entity's full story-bible record (profile, timeline,
 * relationships) so the model can answer questions the story passages don't
 * cover. Resolves the name/alias to a single entity, surfacing ambiguity or a
 * miss back to the model rather than guessing. Available in every chat context.
 */
function getResearchEntityTool(req: Request): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'research_entity',
        description:
          'Look up the author\'s full story-bible record for a character, place, or thing (entity): its ' +
          'biography, personality, aliases, location, timeline of events, and relationships to other entities. ' +
          'Call this when the author asks a question about a specific character/place/thing that the ' +
          'conversation and the story passages already provided cannot answer (e.g. backstory, who someone ' +
          'is related to, where they live, what happened to them and when). "entityName" is the name, ' +
          'nickname, or alias the author used (alias lookup is handled for you). If the result is ambiguous, ' +
          'ask the author which entity they mean and call again; if there is no match, tell the author.',
        parameters: {
          type: 'object',
          properties: {
            entityName: {
              type: 'string',
              description: 'The name, nickname, or alias of the entity to research (e.g. "Elara", "the Duke", "Mara Quinn").',
            },
          },
          required: ['entityName'],
        },
      },
    },
    pending: { researchingEntity: true },
    execute: async args => {
      const resolved = await resolveSingleEntity(String(args['entityName'] ?? ''), 'research', req);
      if ('toolResult' in resolved) return resolved;
      const { top } = resolved;
      const record = await buildEntityResearch(top.id, req);
      if (!record) {
        return { toolResult: { found: false, message: `Could not load the record for ${top.name}.` } };
      }
      console.log('[research_entity] invoked — entity="%s"', top.name);
      return { toolResult: { found: true, entity: record } };
    },
  };
}

/**
 * Tool that searches chapter prose for a specific word or phrase (e.g. an
 * alias surfaced by research_entity) and returns the chapters where it
 * appears. The up-front RAG retrieval in `buildRagSystemPrompt` only embeds
 * the author's raw question, so it can miss a fact the model only learns
 * mid-turn — e.g. it can find that Mara's alias is "Mara Wilson" but never
 * search chapters for that exact phrase to find which one used it. This tool
 * lets the model re-query with the resolved term. Hits are appended to the
 * shared `citations` list (continuing its numbering) so they render as
 * clickable "Used: …" sources exactly like the up-front RAG excerpts.
 */
function getSearchChapterTextTool(
  scope: { seriesId?: string; bookId?: string; chapterId?: string },
  citations: ChapterCitation[],
  req: Request,
): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'search_chapter_text',
        description:
          'Search the full text of the author\'s chapters and return the matching passages, with the ' +
          'chapter each came from. This is the primary way to answer any question about what actually ' +
          'happens in the story (events, dialogue, durations, plans, places, objects), as opposed to ' +
          'the biographical story-bible records research_entity returns. Call it whenever the passages ' +
          'you were already given do not clearly contain the answer, and call it again with a different ' +
          'term if the first attempt misses. Search combines semantic and exact-word matching, so pass ' +
          'the distinctive words you expect to appear in the passage itself (a name, a place, a phrase ' +
          'like "two weeks") rather than the author\'s full question.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The word, phrase, or alias to search the chapter text for.' },
          },
          required: ['query'],
        },
      },
    },
    execute: async args => {
      const query = String(args['query'] ?? '').trim();
      if (!query) {
        return { toolResult: { found: false, message: 'No search text was given. Ask the author what to search for.' } };
      }
      const chunks = await hybridSearchChapterChunks(query, { ...scope, topK: 8 }, req);
      if (chunks.length === 0) {
        return {
          toolResult: {
            found: false,
            message:
              `No chapter passages matched "${query}". This usually means the wording was off, not that ` +
              `the fact is missing. Try again with a different term: a character's first name on its ` +
              `own, a place or object, or a short phrase the passage itself would use. Only tell the ` +
              `author you could not find it after two or three genuinely different attempts.`,
          },
        };
      }

      const chaptersContainer = getContainer('chapters');
      const titleById = new Map<string, string>();
      const distinctChapterIds = [...new Set(chunks.map(c => c.chapterId))];
      await Promise.all(
        distinctChapterIds.map(async cid => {
          try {
            const { resource } = await chaptersContainer.item(cid, cid).read<Chapter>();
            if (resource?.title) titleById.set(cid, resource.title);
          } catch {
            // Leave untitled if the chapter can't be read.
          }
        })
      );

      // Reuse a citation number already assigned to a chapter this turn (e.g. by
      // the up-front RAG retrieval); otherwise append a new one, continuing the
      // numbering the model has already been shown.
      const numberByChapterId = new Map(citations.map(c => [c.chapterId, c.n]));
      let nextNumber = citations.reduce((max, c) => Math.max(max, c.n), 0) + 1;
      const passages = chunks.map(c => {
        let n = numberByChapterId.get(c.chapterId);
        if (n === undefined) {
          n = nextNumber++;
          numberByChapterId.set(c.chapterId, n);
          citations.push({ n, chapterId: c.chapterId, title: titleById.get(c.chapterId) ?? 'Untitled chapter' });
        }
        return { n, chapter: titleById.get(c.chapterId) ?? 'Untitled chapter', excerpt: c.content };
      });

      const commentedOut = commentedOutGuidanceFor(chunks.map(c => c.content).join('\n'));
      console.log('[search_chapter_text] invoked — query="%s" hits=%d', query, passages.length);
      return {
        toolResult: {
          found: true,
          passages,
          message:
            'Cite these using the bracketed number EXACTLY as shown (e.g. [3]), following the same ' +
            'citation rules as the story excerpts already provided.' +
            (commentedOut ? ` ${commentedOut}` : ''),
        },
      };
    },
  };
}

/** Tool that saves a freeform thought to the author's global Thoughts list. */
function getSaveThoughtTool(req: Request): ChatTool {
  return {
    successLottie: 'https://lottie.host/883c202e-9be4-4254-9dba-3fdc86a4ac69/7iuM3NQkyu.json',
    definition: {
      type: 'function',
      function: {
        name: 'save_thought',
        description:
          'Save a general thought, idea, or note to the author\'s Thoughts list. ' +
          'Use this when the author uses the /thought command, or asks to save a thought, idea, ' +
          'reminder, or note that is not tied to any specific series, book, or chapter. ' +
          'Pass "content" as the text of the thought. Optionally pass "title" as a short label and ' +
          '"tags" when the author names tags for it.',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'The text of the thought to save.' },
            title: { type: 'string', description: 'Optional short title or label for the thought.' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags the author named.' },
          },
          required: ['content'],
        },
      },
    },
    execute: async args => {
      const content = String(args['content'] ?? '').trim();
      const title = String(args['title'] ?? '').trim() || undefined;
      if (!content) {
        return { toolResult: { saved: false, message: 'No thought content was provided. Ask the author what they would like to save.' } };
      }
      const now = new Date().toISOString();
      const email = req.user!.email;
      const thought: Thought = {
        id: randomUUID(),
        docType: 'thought',
        title,
        content,
        tags: normalizeThoughtTags(args['tags']),
        owner: email,
        createdBy: email,
        createdAt: now,
        modifiedBy: email,
        modifiedAt: now,
      };
      // Embed it so find_thoughts can locate it by meaning; if this fails, search backfills it later.
      try {
        thought.contentVector = await generateEmbedding(thoughtEmbeddingText(thought));
      } catch (embErr) {
        console.warn('save_thought: embedding generation failed, storing without vector:', embErr);
      }
      try {
        await getContainer('thought-items').items.create<Thought>(thought);
        console.log('[save_thought] saved — owner="%s" title="%s"', email, title ?? '(none)');
        return { toolResult: { saved: true, message: 'Thought saved successfully.' }, success: true };
      } catch (err) {
        console.error('save_thought error:', err);
        return { toolResult: { saved: false, message: 'Failed to save the thought. Please try again.' } };
      }
    },
  };
}

/** Longest excerpt of a thought's content returned to the model. */
const THOUGHT_EXCERPT_CHARS = 400;

/** Tool that searches the author's Thoughts by meaning and by words. */
export function getFindThoughtsTool(req: Request): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'find_thoughts',
        description:
          'Search the author\'s saved Thoughts (freeform ideas, notes, quotes) and return the best matches ' +
          'with a link to open each. Matches by meaning as well as exact words, so pass what the author ' +
          'remembers about it ("a character with bandaids on their hands"). Pass "tags" only when the ' +
          'author names tags; with tags and no query it lists the thoughts carrying those tags.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What the thought is about, or words it contains.' },
            tags: { type: 'array', items: { type: 'string' }, description: 'Only thoughts carrying all of these tags.' },
          },
          required: ['query'],
        },
      },
    },
    execute: async args => {
      const query = String(args['query'] ?? '').trim();
      const tags = normalizeThoughtTags(args['tags']);
      if (!query && !tags.length) {
        return { toolResult: { found: false, message: 'No search text was given. Ask the author what the thought was about.' } };
      }
      try {
        const hits = await searchThoughts(req.user!.email, query, { topK: 8, tags });
        console.log('[find_thoughts] query="%s" tags=%j hits=%d', query, tags, hits.length);
        if (!hits.length) {
          return {
            toolResult: {
              found: false,
              message: tags.length
                ? `No thoughts matched${query ? ` "${query}"` : ''} with tags ${tags.join(', ')}.`
                : `No thoughts matched "${query}". Try different wording once before telling the author.`,
            },
          };
        }
        return {
          toolResult: {
            found: true,
            thoughts: hits.map(h => ({
              title: h.title ?? null,
              excerpt:
                h.content.length > THOUGHT_EXCERPT_CHARS ? `${h.content.slice(0, THOUGHT_EXCERPT_CHARS)}…` : h.content,
              tags: h.tags,
              date: h.modifiedAt ?? null,
              match: h.match,
              link: `/thoughts?open=${encodeURIComponent(h.id)}`,
            })),
            message:
              'Show only the thoughts that fit what the author described, each as a markdown link using ' +
              '"link" exactly, with the title (or a few words of the excerpt when untitled) as the link text.',
          },
        };
      } catch (err) {
        console.error('find_thoughts error:', err);
        return { toolResult: { found: false, message: 'Searching thoughts failed. Apologize briefly and suggest trying again.' } };
      }
    },
  };
}

/**
 * Opens one of the author's maps in the panel beside the page they're working
 * on. `currentSeriesId` is the series in view, whose maps are preferred.
 */
function getShowMapTool(req: Request, currentSeriesId?: string): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'show_map',
        description:
          'Open one of the user\'s maps in a panel beside the page they are working on, so they can look at it ' +
          'while they keep writing. Use this when the user asks to see, show, open, display, or pull up a map ' +
          '(e.g. "show me the map", "show me the map of the Northern Kingdoms"). Pass "name" only when the user ' +
          'said which map; call it WITHOUT name for a plain "show me the map". If it returns availableMaps ' +
          'without showing one, ask the user which they meant. Prefer this over the navigate tool for maps: it ' +
          'does not take the user away from their page. Once a map is shown, confirm in one short sentence.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'The map title or place the user referred to, if they gave one.' },
          },
          required: [],
        },
      },
    },
    execute: async args => {
      const name = String(args['name'] ?? '').trim();
      const maps = await listMaps(req);
      const inSeries = maps.filter(m => m.seriesId === currentSeriesId);
      const match = name ? bestTitleMatch(inSeries, name) ?? bestTitleMatch(maps, name) : null;
      // With no name, the only map there is to show is the one they mean.
      const candidates = inSeries.length ? inSeries : maps;
      const map = match ? maps.find(m => m.id === match.id) : !name && candidates.length === 1 ? candidates[0] : undefined;
      if (map) {
        return {
          toolResult: { shown: true, mapId: map.id, title: map.title },
          sse: { map },
        };
      }
      // Several maps in this series: the panel opens on the last one they viewed.
      if (!name && inSeries.length > 1) {
        return {
          toolResult: {
            shown: true,
            availableMaps: inSeries.map(m => m.title),
            message:
              'The map panel is open on the map they last viewed in this series. Say so briefly, and that they ' +
              'can switch between availableMaps from the panel\'s title or by asking.',
          },
          sse: { openMapPanel: true },
        };
      }
      return {
        toolResult: {
          shown: false,
          availableMaps: maps.map(m => m.title),
          message: !maps.length
            ? 'The user has no maps yet. They can create one from the Maps page.'
            : name
              ? `No map matching "${name}" was found. Ask the user which map they meant, choosing from availableMaps.`
              : 'The current series has no maps. Ask the user which map to show, choosing from availableMaps.',
        },
      };
    },
  };
}

/** Opens an existing entity's form in the panel beside the author's page. */
function getEditEntityTool(req: Request): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'edit_entity',
        description:
          'Open the edit form for one of the user\'s existing entities (a person, place, or thing) in a panel ' +
          'beside the page they are working on. Use this when the user asks to edit, update, change, or fix an ' +
          'entity or its details (e.g. "edit Dale", "let me change Dale\'s nickname", "open the form for the ' +
          'lighthouse"). It only opens the form: the user makes and saves the changes, so never say a change ' +
          'was made. Use navigate instead when they want to go to the entity\'s page, and propose_entity when ' +
          'the entity does not exist yet. Once it is open, confirm in one short sentence.',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: 'The entity name the user referred to.' } },
          required: ['name'],
        },
      },
    },
    execute: async args => {
      const name = String(args['name'] ?? '').trim();
      const match = name ? await resolveEntityByName(name, req) : null;
      if (!match) {
        return { toolResult: { opened: false, message: `No entity matching "${name}" was found. Ask the user which one they meant.` } };
      }
      return {
        toolResult: { opened: true, id: match.id, name: match.title },
        sse: { editEntity: { id: match.id } },
      };
    },
  };
}

/** Tools available to the quick-chat (cross-series) assistant. */
function quickChatTools(
  req: Request,
  scope: { seriesId?: string; bookId?: string; chapterId?: string },
  citations: ChapterCitation[],
  /** Where the read-aloud player is, if it's going: notes default to that spot. */
  playhead: Playhead | null = null,
  /** The series the author is working in, for "show me the map". */
  currentSeriesId?: string,
): Record<string, ChatTool> {
  return {
    research_entity: getResearchEntityTool(req),
    describe_entity: getDescribeEntityTool(req),
    search_chapter_text: getSearchChapterTextTool(scope, citations, req),
    create_chapter: {
      definition: {
        type: 'function',
        function: {
          name: 'create_chapter',
          description:
            'Create a new chapter for the user and open it. Extract details from the user\'s phrasing: pass ' +
            '"title" when they name the chapter (e.g. "create a chapter called \'Joining the Fray\'" → title ' +
            '"Joining the Fray"), "bookName" when they say which book (e.g. "...in Lithium" → bookName ' +
            '"Lithium"), and "description" when the user describes what should happen in the chapter (e.g. ' +
            '"where Dale confronts the mayor about the missing funds" → description "Dale confronts the mayor ' +
            'about the missing funds"). When description is provided the chapter will be pre-populated with ' +
            'AI-generated content based on it. If the user did NOT indicate a book, call this WITHOUT bookName ' +
            '— the tool will return the list of books so you can ask the user which one, then call it again ' +
            'with their choice. Do not invent a title or description the user did not provide.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'The chapter title, if the user provided one.' },
              bookName: { type: 'string', description: 'The book to create the chapter in, if the user indicated one.' },
              description: {
                type: 'string',
                description:
                  'What should happen in the chapter — plot points, events, characters involved — if the user described it. ' +
                  'Used to pre-populate the chapter with AI-generated content.',
              },
            },
            required: [],
          },
        },
      },
      pending: { generatingChapter: true },
      execute: async args => {
        const title = String(args['title'] ?? '').trim();
        const bookName = String(args['bookName'] ?? '').trim();
        const description = String(args['description'] ?? '').trim();

        const book = bookName ? await resolveByTitle('book', bookName, req) : null;
        if (!book) {
          const availableBooks = (await listBooks(req)).map(b => b.title);
          return {
            toolResult: {
              created: false,
              needBook: true,
              availableBooks,
              message: bookName
                ? `No book matching "${bookName}" was found. Ask the user which book to use, choosing from availableBooks.`
                : 'No book was specified. Ask the user which book to create the chapter in, choosing from availableBooks.',
            },
          };
        }

        const created = await createChapterInBook(book.id, title || 'Untitled Chapter', req, description || undefined);
        return {
          toolResult: { created: true, chapterId: created.id, title: created.title, book: book.title, hasContent: !!description },
          sse: { navigate: { target: 'chapter', id: created.id, title: created.title } },
        };
      },
    },
    navigate: {
      definition: {
        type: 'function',
        function: {
          name: 'navigate',
          description:
            'Navigate/open the user to one of their chapters, books, series, or entities when they ask to go to, ' +
            'open, take me to, jump to, or show something by name (e.g. "take me to Lithium" or "show me Dale\'s ' +
            'profile"). Books and series are containers; a chapter is a single document inside a book; an entity is ' +
            'a person, place, or thing in a series (a character, location, or object) — opening it shows its ' +
            'profile. Provide "type" only when the user is explicit about the kind (e.g. "the book Lithium", "the ' +
            'chapter Happy Birthday", or "Dale\'s profile" → entity); otherwise omit it and the best match across ' +
            'all kinds is chosen.',
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'The name/title the user referred to.' },
              type: {
                type: 'string',
                enum: ['chapter', 'book', 'series', 'entity'],
                description: 'Optional kind, only when the user is explicit about it.',
              },
            },
            required: ['name'],
          },
        },
      },
      execute: async args => {
        const name = String(args['name'] ?? '');
        const hint = args['type'] as NavTarget | undefined;
        // When the kind is hinted, search only that; otherwise search broadest
        // (series) to narrowest (chapter) so ties resolve to the container view.
        const targets: NavTarget[] = hint ? [hint] : ['series', 'book', 'chapter', 'entity'];
        const candidates: (TitleMatch & { target: NavTarget })[] = [];
        for (const target of targets) {
          const match = target === 'entity'
            ? await resolveEntityByName(name, req)
            : await resolveByTitle(target, name, req);
          if (match) candidates.push({ ...match, target });
        }
        // Highest score wins; stable order above breaks exact-score ties.
        candidates.sort((a, b) => b.score - a.score);
        const best = candidates[0];
        if (best) {
          return {
            toolResult: { found: true, target: best.target, id: best.id, title: best.title },
            sse: { navigate: { target: best.target, id: best.id, title: best.title } },
          };
        }
        return { toolResult: { found: false, message: `Nothing matching "${name}" was found.` } };
      },
    },
    edit_chapter: {
      definition: {
        type: 'function',
        function: {
          name: 'edit_chapter',
          description:
            'Start an AI editorial pass ("Quill Editor") on one of the user\'s chapters. Use this when the user ' +
            'asks to edit, review, proofread, run the editor on, or get editorial suggestions for a chapter ' +
            '(e.g. "edit Archimedes Fire" or "run the Quill Editor on chapter 3"). This opens the chapter, ' +
            'reveals the Quill Editor panel, and automatically runs the editorial pass. Pass "name" as the ' +
            'chapter title the user referred to. If the user did NOT name a chapter, call this WITHOUT name — ' +
            'the tool returns the list of chapters so you can ask the user which one, then call it again with ' +
            'their choice.',
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'The chapter title the user referred to, if they named one.' },
            },
            required: [],
          },
        },
      },
      execute: async args => {
        const name = String(args['name'] ?? '').trim();
        const chapter = name ? await resolveByTitle('chapter', name, req) : null;
        if (!chapter) {
          // "Edit Pyrite Peak" doesn't say what it names, so the model may guess wrong.
          const entity = name ? await resolveEntityByName(name, req) : null;
          if (entity) {
            return {
              toolResult: {
                started: false,
                message: `"${name}" is not a chapter, but "${entity.title}" is an entity. If that is what the user meant, call edit_entity now.`,
              },
            };
          }
          const availableChapters = (await listChapters(req)).map(c => c.title);
          return {
            toolResult: {
              started: false,
              availableChapters,
              message: name
                ? `No chapter matching "${name}" was found. Ask the user which chapter they meant, choosing from availableChapters.`
                : 'No chapter was specified. Ask the user which chapter to edit, choosing from availableChapters.',
            },
          };
        }
        return {
          toolResult: { started: true, chapterId: chapter.id, title: chapter.title },
          sse: { navigate: { target: 'chapter', id: chapter.id, title: chapter.title }, runEditor: true },
        };
      },
    },
    show_map: getShowMapTool(req, currentSeriesId),
    edit_entity: getEditEntityTool(req),
    add_book_note: {
      successLottie: 'https://lottie.host/883c202e-9be4-4254-9dba-3fdc86a4ac69/7iuM3NQkyu.json',
      definition: {
        type: 'function',
        function: {
          name: 'add_book_note',
          description:
            'Add a note to one of the user\'s books (book-level notes, NOT chapter notes). Use this ONLY when ' +
            'the user explicitly refers to a book title (e.g. "add a note to the book Lithium"). If the user ' +
            'mentions a chapter name, use add_chapter_note instead. Extract "bookName" from the book they ' +
            'mention and "note" from the content they want to save. If the book is not specified, call WITHOUT ' +
            'bookName to get the list of books and ask the user which one. If the note content is not specified, ' +
            'ask for it before calling.',
          parameters: {
            type: 'object',
            properties: {
              bookName: { type: 'string', description: 'The book to add the note to, if the user specified one.' },
              note: { type: 'string', description: 'The note content to add.' },
            },
            required: [],
          },
        },
      },
      execute: async args => {
        const bookName = String(args['bookName'] ?? '').trim();
        const noteContent = String(args['note'] ?? '').trim();

        if (!noteContent) {
          return {
            toolResult: {
              added: false,
              needNote: true,
              message: 'No note content was provided. Ask the user what they would like the note to say.',
            },
          };
        }

        const book = bookName ? await resolveByTitle('book', bookName, req) : null;
        if (!book) {
          const availableBooks = (await listBooks(req)).map(b => b.title);
          return {
            toolResult: {
              added: false,
              needBook: true,
              availableBooks,
              message: bookName
                ? `No book matching "${bookName}" was found. Ask the user which book to use, choosing from availableBooks.`
                : 'No book was specified. Ask the user which book to add the note to, choosing from availableBooks.',
            },
          };
        }

        await createBookNote(req, book.id, noteContent);

        return {
          toolResult: { added: true, book: book.title, message: `Note added to "${book.title}" successfully.` },
          success: true,
        };
      },
    },
    add_chapter_note: {
      successLottie: 'https://lottie.host/883c202e-9be4-4254-9dba-3fdc86a4ac69/7iuM3NQkyu.json',
      definition: {
        type: 'function',
        function: {
          name: 'add_chapter_note',
          description:
            'Add a note to one of the user\'s chapters. Use this when the user mentions a chapter name — ' +
            'e.g. "add a note to the chapter Archimedes Fire that says tacos are the best", or when they ' +
            'clarify that a name they gave is a chapter (not a book). Extract "chapterName" from the chapter ' +
            'they mention and "note" from the content they want to save. If the chapter is not specified, ask ' +
            'the user which chapter — unless the read-aloud player is going (see READ-ALOUD PLAYER), in which ' +
            'case call WITHOUT chapterName and the note is pinned to the spot being read. If the note content ' +
            'is not specified, ask for it before calling.',
          parameters: {
            type: 'object',
            properties: {
              chapterName: { type: 'string', description: 'The chapter to add the note to, if specified.' },
              note: { type: 'string', description: 'The note content to add.' },
            },
            required: [],
          },
        },
      },
      execute: async args => {
        const chapterName = String(args['chapterName'] ?? '').trim();
        const noteContent = String(args['note'] ?? '').trim();

        if (!noteContent) {
          return {
            toolResult: {
              added: false,
              needNote: true,
              message: 'No note content was provided. Ask the user what they would like the note to say.',
            },
          };
        }

        // No chapter named: the one being listened to. A named chapter that is the
        // one being listened to still gets pinned to the play head.
        const named = chapterName ? await resolveByTitle('chapter', chapterName, req) : null;
        const chapterId = named?.id ?? (chapterName ? undefined : playhead?.chapterId);
        if (!chapterId) {
          return {
            toolResult: {
              added: false,
              needChapter: true,
              message: chapterName
                ? `No chapter matching "${chapterName}" was found. Ask the user which chapter to use.`
                : 'No chapter was specified. Ask the user which chapter to add the note to.',
            },
          };
        }
        const atPlayhead = !!playhead && playhead.chapterId === chapterId;
        const anchor = atPlayhead ? playheadAnchor(playhead!) : undefined;

        let saved;
        try {
          saved = await addChapterNote(req, chapterId, noteContent, anchor);
        } catch (err) {
          console.error('add_chapter_note replace failed:', err);
          return { toolResult: { added: false, message: 'Failed to save the note. Please try again.' } };
        }
        if (!saved) {
          return { toolResult: { added: false, message: 'Could not load the chapter.' } };
        }

        return {
          toolResult: {
            added: true,
            chapter: saved.title,
            ...(atPlayhead ? { atPlayhead: true } : {}),
            message: atPlayhead
              ? `Note added to "${saved.title}" where the author is listening.`
              : `Note added to "${saved.title}" successfully.`,
          },
          sse: { chapterUpdated: { id: saved.chapterId, notes: saved.notes } },
          success: true,
        };
      },
    },
    add_book_outline_item: {
      successLottie: 'https://lottie.host/883c202e-9be4-4254-9dba-3fdc86a4ac69/7iuM3NQkyu.json',
      definition: {
        type: 'function',
        function: {
          name: 'add_book_outline_item',
          description:
            'Add an outline item to one of the user\'s books. Use this when the user says "add to the outline ' +
            'of <book>" or "add <item> to the <book> outline". Extract "bookName" from the book they mention, ' +
            '"item" from the text they want to add, and "level" (0 for a section heading, 1 for a sub-point — ' +
            'default 0). If the book is not specified, call WITHOUT bookName to get the list of books and ask ' +
            'the user which one. If the item text is not specified, ask for it before calling.',
          parameters: {
            type: 'object',
            properties: {
              bookName: { type: 'string', description: 'The book to add the outline item to, if specified.' },
              item: { type: 'string', description: 'The outline item text to add.' },
              level: { type: 'number', description: '0 for a section heading, 1 for a sub-point. Defaults to 0.' },
            },
            required: [],
          },
        },
      },
      execute: async args => {
        const bookName = String(args['bookName'] ?? '').trim();
        const itemText = String(args['item'] ?? '').trim();
        const level = args['level'] === 1 ? 1 : 0;

        if (!itemText) {
          return {
            toolResult: {
              added: false,
              needItem: true,
              message: 'No outline item text was provided. Ask the user what text to add to the outline.',
            },
          };
        }

        const book = bookName ? await resolveByTitle('book', bookName, req) : null;
        if (!book) {
          const availableBooks = (await listBooks(req)).map(b => b.title);
          return {
            toolResult: {
              added: false,
              needBook: true,
              availableBooks,
              message: bookName
                ? `No book matching "${bookName}" was found. Ask the user which book to use, choosing from availableBooks.`
                : 'No book was specified. Ask the user which book to add the outline item to, choosing from availableBooks.',
            },
          };
        }

        const { resource: fullBook } = await getContainer('books').item(book.id, book.id).read<Book>();
        if (!fullBook) {
          return { toolResult: { added: false, message: 'Could not load the book.' } };
        }

        const now = new Date().toISOString();
        const email = req.user!.email;
        const newItem: OutlineItem = { id: randomUUID(), text: itemText, level };
        const updated: Book = {
          ...fullBook,
          outline: [...(fullBook.outline ?? []), newItem],
          modifiedBy: email,
          modifiedAt: now,
        };
        await getContainer('books').item(book.id, book.id).replace<Book>(updated);

        return {
          toolResult: { added: true, book: book.title, item: itemText, level, message: `Outline item added to "${book.title}" successfully.` },
          success: true,
        };
      },
    },
    add_chapter_outline_item: {
      successLottie: 'https://lottie.host/883c202e-9be4-4254-9dba-3fdc86a4ac69/7iuM3NQkyu.json',
      definition: {
        type: 'function',
        function: {
          name: 'add_chapter_outline_item',
          description:
            'Add an outline item to one of the user\'s chapters. Use this when the user says "add to the outline ' +
            'of <chapter>" or "add <item> to the <chapter> outline". Extract "chapterName" from the chapter they ' +
            'mention, "item" from the text they want to add, and "level" (0 for a section heading, 1 for a ' +
            'sub-point — default 1). If the chapter is not specified, ask the user which chapter. If the item ' +
            'text is not specified, ask for it before calling.',
          parameters: {
            type: 'object',
            properties: {
              chapterName: { type: 'string', description: 'The chapter to add the outline item to, if specified.' },
              item: { type: 'string', description: 'The outline item text to add.' },
              level: { type: 'number', description: '0 for a section heading, 1 for a sub-point. Defaults to 0.' },
            },
            required: [],
          },
        },
      },
      execute: async args => {
        const chapterName = String(args['chapterName'] ?? '').trim();
        const itemText = String(args['item'] ?? '').trim();
        const level = args['level'] === 1 ? 1 : 0;

        if (!itemText) {
          return {
            toolResult: {
              added: false,
              needItem: true,
              message: 'No outline item text was provided. Ask the user what text to add to the outline.',
            },
          };
        }

        const chapter = chapterName ? await resolveByTitle('chapter', chapterName, req) : null;
        if (!chapter) {
          return {
            toolResult: {
              added: false,
              needChapter: true,
              message: chapterName
                ? `No chapter matching "${chapterName}" was found. Ask the user which chapter to use.`
                : 'No chapter was specified. Ask the user which chapter to add the outline item to.',
            },
          };
        }

        const { resource: fullChapter } = await getContainer('chapters').item(chapter.id, chapter.id).read<Chapter>();
        if (!fullChapter) {
          return { toolResult: { added: false, message: 'Could not load the chapter.' } };
        }

        const now = new Date().toISOString();
        const email = req.user!.email;
        const newItem: OutlineItem = { id: randomUUID(), text: itemText, level };
        const updated: Chapter = {
          ...fullChapter,
          outline: [...(fullChapter.outline ?? []), newItem],
          modifiedBy: email,
          modifiedAt: now,
        };
        // Strip legacy whole-chapter vector (matches chapter PUT route behaviour).
        delete (updated as { contentVector?: unknown }).contentVector;
        try {
          await getContainer('chapters').item(chapter.id, chapter.id).replace<Chapter>(updated);
        } catch (err) {
          console.error('add_chapter_outline_item replace failed:', err);
          return { toolResult: { added: false, message: 'Failed to save the outline item. Please try again.' } };
        }

        return {
          toolResult: { added: true, chapter: chapter.title, item: itemText, level, message: `Outline item added to "${chapter.title}" successfully.` },
          sse: { chapterUpdated: { id: chapter.id, outline: updated.outline } },
          success: true,
        };
      },
    },
    save_thought: getSaveThoughtTool(req),
    find_thoughts: getFindThoughtsTool(req),
    generate_image: generateImageTool(),
  };
}

/** The image-generation tool, shared by series and quick chats. */
function generateImageTool(): ChatTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'generate_image',
        description:
          'Generate an image from a text description and display it inline in the chat. Use this ' +
          'whenever the user asks you to draw, create, generate, paint, illustrate, or make a ' +
          'picture/image/illustration/artwork of something (e.g. "create me a drawing of the sun", ' +
          '"draw my character", "generate an image of a castle at dusk"). Pass "prompt" as a vivid, ' +
          'self-contained description of the image to create; expand terse requests into a richer ' +
          'visual description while staying faithful to what the user asked for.',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'A detailed description of the image to generate.' },
          },
          required: ['prompt'],
        },
      },
    },
    // Image generation takes ~10–20s; tell the client to show a spinner first.
    pending: { generatingImage: true },
    execute: async args => {
      const prompt = String(args['prompt'] ?? '').trim();
      if (!prompt) {
        return { toolResult: { generated: false, message: 'No image description was provided.' } };
      }
      try {
        const { url, thumbnailUrl } = await generateImage(prompt);
        return {
          toolResult: { generated: true, message: 'The image has been generated and shown to the user.' },
          sse: { image: { url, thumbnailUrl, prompt } },
        };
      } catch (err) {
        console.error('generate_image tool error:', err);
        return {
          toolResult: { generated: false, message: 'Image generation failed. Apologize briefly to the user.' },
          sse: { imageError: true },
        };
      }
    },
  };
}

/** Tools available to the series-scoped Resource Manager chat. */
function seriesChatTools(req: Request, scope: { seriesId?: string }, citations: ChapterCitation[]): Record<string, ChatTool> {
  return {
    generate_image: generateImageTool(),
    research_entity: getResearchEntityTool(req),
    describe_entity: getDescribeEntityTool(req),
    save_thought: getSaveThoughtTool(req),
    find_thoughts: getFindThoughtsTool(req),
    search_chapter_text: getSearchChapterTextTool(scope, citations, req),
    show_map: getShowMapTool(req, scope.seriesId),
    edit_entity: getEditEntityTool(req),
    ...taskChatTools(req, { seriesId: scope.seriesId }),
  };
}

// GET / — list all session summaries for the authenticated user (newest first)
router.get('/', async (req: Request, res: Response) => {
  try {
    const container = getContainer('chat-sessions');
    const seriesId = req.query['seriesId'] as string | undefined;
    const params: any[] = [{ name: '@owner', value: req.user!.email }];
    let seriesFilter = '';
    if (seriesId) {
      seriesFilter = ' AND (c.seriesId = @seriesId OR IS_NULL(c.seriesId) OR NOT IS_DEFINED(c.seriesId))';
      params.push({ name: '@seriesId', value: seriesId });
    }
    const { resources } = await container.items
      .query({
        query: `SELECT c.id, c.name, c.pinned, c.folderId, c.seriesId, c.chapterId, c.entityId, c.updatedAt FROM c
                WHERE c.owner = @owner
                  AND (NOT IS_DEFINED(c.deleted) OR c.deleted = false)
                  AND (NOT IS_DEFINED(c.archived) OR c.archived = false)${seriesFilter}
                ORDER BY c.updatedAt DESC`,
        parameters: params,
      })
      .fetchAll();
    res.json(resources);
  } catch (err) {
    console.error('Error listing chat sessions:', err);
    res.status(500).json({ error: 'Failed to list sessions' });
  }
});

// GET /archived — list archived sessions for the authenticated user
router.get('/archived', async (req: Request, res: Response) => {
  try {
    const container = getContainer('chat-sessions');
    const { resources } = await container.items
      .query({
        query: `SELECT c.id, c.name, c.updatedAt FROM c
                WHERE c.owner = @owner
                  AND (NOT IS_DEFINED(c.deleted) OR c.deleted = false)
                  AND c.archived = true
                ORDER BY c.updatedAt DESC`,
        parameters: [{ name: '@owner', value: req.user!.email }],
      })
      .fetchAll();
    res.json(resources);
  } catch (err) {
    console.error('Error listing archived chat sessions:', err);
    res.status(500).json({ error: 'Failed to list archived sessions' });
  }
});

// POST / — create a new session
router.post('/', async (req: Request, res: Response) => {
  if (req.body.entityId && !(await ownsEntity(req.body.entityId, req))) {
    res.status(400).json({ error: 'Entity not found' });
    return;
  }
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(),
    owner: req.user!.email,
    name: 'New Chat',
    pinned: false,
    folderId: req.body.folderId ?? null,
    seriesId: req.body.seriesId ?? null,
    chapterId: req.body.chapterId ?? null,
    entityId: req.body.entityId ?? null,
    messages: [],
    createdAt: now,
    updatedAt: now,
    deleted: false,
  };
  try {
    const container = getContainer('chat-sessions');
    await container.items.create(session);
    res.json(session);
  } catch (err) {
    console.error('Error creating chat session:', err);
    res.status(500).json({ error: 'Failed to create session' });
  }
});

// GET /by-chapter/:chapterId — list sessions pinned to a specific chapter
router.get('/by-chapter/:chapterId', async (req: Request, res: Response) => {
  const chapterId = req.params['chapterId'] as string;
  try {
    const container = getContainer('chat-sessions');
    const { resources } = await container.items
      .query({
        query: `SELECT c.id, c.name, c.pinned, c.folderId, c.seriesId, c.chapterId, c.entityId, c.updatedAt FROM c
                WHERE c.owner = @owner
                  AND c.chapterId = @chapterId
                  AND (NOT IS_DEFINED(c.deleted) OR c.deleted = false)
                  AND (NOT IS_DEFINED(c.archived) OR c.archived = false)
                ORDER BY c.updatedAt DESC`,
        parameters: [
          { name: '@owner', value: req.user!.email },
          { name: '@chapterId', value: chapterId },
        ],
      })
      .fetchAll();
    res.json(resources);
  } catch (err) {
    console.error('Error listing chapter chat sessions:', err);
    res.status(500).json({ error: 'Failed to list sessions' });
  }
});

// GET /by-entity/:entityId — list sessions attached to a specific entity
router.get('/by-entity/:entityId', async (req: Request, res: Response) => {
  const entityId = req.params['entityId'] as string;
  try {
    const container = getContainer('chat-sessions');
    const { resources } = await container.items
      .query({
        query: `SELECT c.id, c.name, c.pinned, c.folderId, c.seriesId, c.chapterId, c.entityId, c.updatedAt FROM c
                WHERE c.owner = @owner
                  AND c.entityId = @entityId
                  AND (NOT IS_DEFINED(c.deleted) OR c.deleted = false)
                  AND (NOT IS_DEFINED(c.archived) OR c.archived = false)
                ORDER BY c.updatedAt DESC`,
        parameters: [
          { name: '@owner', value: req.user!.email },
          { name: '@entityId', value: entityId },
        ],
      })
      .fetchAll();
    res.json(resources);
  } catch (err) {
    console.error('Error listing entity chat sessions:', err);
    res.status(500).json({ error: 'Failed to list sessions' });
  }
});

// GET /:id — get a full session (with messages)
router.get('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  try {
    const container = getContainer('chat-sessions');
    const { resource } = await container.item(id, id).read<any>();
    if (!resource || resource.deleted || resource.owner !== req.user!.email) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json(resource);
  } catch {
    res.status(404).json({ error: 'Session not found' });
  }
});

// PUT /:id — update session fields (name, pinned, messages)
router.put('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  try {
    const container = getContainer('chat-sessions');
    const { resource } = await container.item(id, id).read<any>();
    if (!resource || resource.deleted || resource.owner !== req.user!.email) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    if (req.body.entityId && !(await ownsEntity(req.body.entityId, req))) {
      res.status(400).json({ error: 'Entity not found' });
      return;
    }
    const updated = {
      ...resource,
      ...(req.body.name !== undefined && { name: req.body.name }),
      ...(req.body.pinned !== undefined && { pinned: req.body.pinned }),
      ...(req.body.messages !== undefined && { messages: req.body.messages }),
      ...(req.body.folderId !== undefined && { folderId: req.body.folderId }),
      ...(req.body.chapterId !== undefined && { chapterId: req.body.chapterId }),
      ...(req.body.entityId !== undefined && { entityId: req.body.entityId }),
      updatedAt: new Date().toISOString(),
    };
    await container.items.upsert(updated);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error updating chat session:', err);
    res.status(500).json({ error: 'Failed to update session' });
  }
});

// DELETE /:id — permanent soft-delete a session (called from archive screen)
router.delete('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  try {
    const container = getContainer('chat-sessions');
    const { resource } = await container.item(id, id).read<any>();
    if (!resource || resource.owner !== req.user!.email) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    await container.items.upsert({
      ...resource,
      deleted: true,
      deletedAt: new Date().toISOString(),
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error deleting chat session:', err);
    res.status(500).json({ error: 'Failed to delete session' });
  }
});

// POST /:id/archive — move session to archive
router.post('/:id/archive', async (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  try {
    const container = getContainer('chat-sessions');
    const { resource } = await container.item(id, id).read<any>();
    if (!resource || resource.deleted || resource.owner !== req.user!.email) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    await container.items.upsert({
      ...resource,
      archived: true,
      pinned: false,
      archivedAt: new Date().toISOString(),
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error archiving chat session:', err);
    res.status(500).json({ error: 'Failed to archive session' });
  }
});

// POST /:id/restore — restore session from archive
router.post('/:id/restore', async (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  try {
    const container = getContainer('chat-sessions');
    const { resource } = await container.item(id, id).read<any>();
    if (!resource || resource.deleted || resource.owner !== req.user!.email) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    await container.items.upsert({
      ...resource,
      archived: false,
      archivedAt: undefined,
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error restoring chat session:', err);
    res.status(500).json({ error: 'Failed to restore session' });
  }
});

// POST /:id/chat — stream a chat message response
router.post('/:id/chat', async (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  const messages: { role: 'user' | 'assistant'; content: string }[] = req.body.messages;

  if (!messages || !Array.isArray(messages)) {
    res.status(400).json({ error: 'messages array required' });
    return;
  }

  let session: { seriesId?: string | null } | undefined;
  try {
    const container = getContainer('chat-sessions');
    const { resource } = await container.item(id, id).read<any>();
    if (!resource || resource.deleted || resource.owner !== req.user!.email) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    session = resource;
  } catch {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  // RAG: retrieve the passages from across this series most relevant to the
  // question and ground the answer in them. Sessions are scoped to a series, so
  // search spans every chapter in every book of that series.
  const { systemPrompt, citations } = session?.seriesId
    ? await buildRagSystemPrompt(messages, { seriesId: session.seriesId }, req)
    : { systemPrompt: BASE_SYSTEM_PROMPT, citations: [] as ChapterCitation[] };

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  await streamChatResponse(
    res,
    systemPrompt + IMAGE_TOOL_GUIDANCE + ENTITY_RESEARCH_GUIDANCE + ENTITY_DESCRIPTION_GUIDANCE + SEARCH_CHAPTER_TEXT_GUIDANCE + SAVE_THOUGHT_GUIDANCE + FIND_THOUGHTS_GUIDANCE + taskGuidance(req),
    messages,
    citations,
    seriesChatTools(req, { seriesId: session?.seriesId ?? undefined }, citations),
    await chatModelFor(req.user, req.body.model),
  );
});

// POST /quick-chat — stateless RAG chat for the quick-launch overlay. Normally
// searches every chapter the user owns (no series scope) and never persists.
// When `chapterContext` is supplied (the overlay was opened from the chapter
// editor), it instead grounds the answer in the current chapter — book-scoped
// RAG, character voice, and the text surrounding the cursor — so the answer is
// suitable for inserting at the cursor, mirroring the old inline AI Insert.
/** Longest single message /voice accepts. */
const VOICE_MAX_MESSAGE_CHARS = 2000;
/** Earlier turns /voice keeps for context; older ones are dropped. */
const VOICE_MAX_MESSAGES = 12;

type VoiceMessage = { role: 'user' | 'assistant'; content: string };

/**
 * Reads a /voice request body into the conversation to answer: the earlier
 * turns in `messages` (optional) plus the new `question`. Returns an error
 * message instead when the body is malformed.
 */
export function parseVoiceConversation(body: unknown): VoiceMessage[] | string {
  const b = (body && typeof body === 'object' ? body : {}) as { question?: unknown; messages?: unknown };
  const question = typeof b.question === 'string' ? b.question.trim() : '';
  if (!question) return 'question is required';
  if (question.length > VOICE_MAX_MESSAGE_CHARS) return 'question is too long';

  const history: VoiceMessage[] = [];
  if (b.messages !== undefined) {
    if (!Array.isArray(b.messages)) return 'messages must be an array';
    for (const m of b.messages) {
      const role = (m as { role?: unknown })?.role;
      const content = (m as { content?: unknown })?.content;
      if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
        return 'each message needs a role of user or assistant and text content';
      }
      const text = content.trim();
      if (!text) continue;
      if (text.length > VOICE_MAX_MESSAGE_CHARS) return 'a message is too long';
      history.push({ role, content: text });
    }
  }
  return [...history.slice(-VOICE_MAX_MESSAGES), { role: 'user', content: question }];
}

// POST /voice — a spoken question, answered in full as plain text (for Siri
// and the iPhone app's voice mode).
// Body: { question: string, messages?: {role, content}[], playerActive?: boolean, playhead? }
// where `messages` is the conversation so far, for follow-ups, `playerActive`
// says whether the phone's read-aloud player has a book loaded, and `playhead`
// is where it is (see currentPlayhead). Response:
// { answer: string }. Uses the read-only research tools plus thoughts, tasks and
// notes (pinned to the play head while listening); nothing that needs a screen.
router.post('/voice', async (req: Request, res: Response) => {
  const parsed = parseVoiceConversation(req.body);
  if (typeof parsed === 'string') {
    res.status(400).json({ error: parsed });
    return;
  }
  try {
    const messages = parsed;
    const [{ systemPrompt, citations }, playhead] = await Promise.all([
      buildRagSystemPrompt(messages, {}, req),
      currentPlayhead(req, { client: req.body?.playhead, playerActive: req.body?.playerActive }),
    ]);
    const { add_chapter_note, add_book_note } = quickChatTools(req, {}, citations, playhead);
    const tools: Record<string, ChatTool> = {
      research_entity: getResearchEntityTool(req),
      search_chapter_text: getSearchChapterTextTool({}, citations, req),
      save_thought: getSaveThoughtTool(req),
      find_thoughts: getFindThoughtsTool(req),
      add_chapter_note: add_chapter_note!,
      add_book_note: add_book_note!,
      ...taskChatTools(req),
    };
    const guidance =
      ENTITY_RESEARCH_GUIDANCE + SEARCH_CHAPTER_TEXT_GUIDANCE + SAVE_THOUGHT_GUIDANCE + FIND_THOUGHTS_GUIDANCE + taskGuidance(req) +
      playheadGuidance(playhead) + VOICE_GUIDANCE;
    const collector = createAnswerCollector();
    await streamChatResponse(collector.sink, systemPrompt + guidance, messages, citations, tools, await chatModelFor(req.user, undefined));

    const answer = toSpokenText(collector.answer());
    const error = collector.error();
    if (!answer) {
      res.status(502).json({ error: error ?? 'No answer was produced' });
      return;
    }
    console.log('[voice] owner="%s" chars=%d', req.user!.email, answer.length);
    res.json({ answer });
  } catch (err) {
    console.error('Voice chat error:', err);
    res.status(500).json({ error: 'Failed to answer' });
  }
});

// POST /voice-note — a note dictated to Siri. Body: { text, bookName?, playerActive?, playhead? }.
// While the read-aloud player is going the note is pinned to the paragraph being
// read; otherwise it's a book note, for the named book (or the only one).
// Response: { saved: true, spoken, chapter? | book? } or
// { saved: false, needsBook: true, books: string[], spoken }.
router.post('/voice-note', async (req: Request, res: Response) => {
  const text = typeof req.body?.text === 'string' ? spokenNoteText(req.body.text) : '';
  if (!text) {
    res.status(400).json({ error: 'text is required' });
    return;
  }
  if (text.length > VOICE_MAX_MESSAGE_CHARS) {
    res.status(400).json({ error: 'text is too long' });
    return;
  }
  const bookName = typeof req.body?.bookName === 'string' ? req.body.bookName.trim() : '';
  try {
    if (!bookName) {
      const playhead = await currentPlayhead(req, { client: req.body?.playhead, playerActive: req.body?.playerActive });
      const saved = playhead ? await addChapterNote(req, playhead.chapterId, text, playheadAnchor(playhead)) : null;
      if (saved) {
        console.log('[voice-note] owner="%s" chapter=%s at play head', req.user!.email, saved.chapterId);
        res.json({ saved: true, chapter: saved.title, spoken: `Added a note to ${saved.title}, where you're listening.` });
        return;
      }
    }

    const books = await listBooks(req);
    if (!books.length) {
      res.json({ saved: false, needsBook: false, books: [], spoken: 'You don\'t have any books yet. Create one in Quill first.' });
      return;
    }
    const match = bookName ? await resolveByTitle('book', bookName, req) : null;
    const book = match ?? (!bookName && books.length === 1 ? books[0]! : null);
    if (!book) {
      res.json({ saved: false, needsBook: true, books: books.map(b => b.title), spoken: 'Which book is the note for?' });
      return;
    }
    await createBookNote(req, book.id, text);
    console.log('[voice-note] owner="%s" book=%s', req.user!.email, book.id);
    res.json({ saved: true, book: book.title, spoken: `Added a note to ${book.title}.` });
  } catch (err) {
    console.error('Voice note error:', err);
    res.status(500).json({ error: 'Failed to save the note' });
  }
});

router.post('/quick-chat', async (req: Request, res: Response) => {
  const messages: IncomingChatMessage[] = req.body.messages;
  const chapterContext = req.body.chapterContext as
    | { chapterId: string; surroundingText?: string; selectedText?: string; outline?: OutlineItem[]; notes?: ChapterNote[] }
    | undefined;
  const seriesIdHint = typeof req.body.seriesId === 'string' ? req.body.seriesId : undefined;
  const entityOptions = req.body.entityOptions as ProposeEntityContext['options'] | undefined;
  const chatImages = sanitizeChatImages(req.body.sessionImages);
  const attachedEntityId = typeof req.body.entityId === 'string' ? req.body.entityId : undefined;
  // The read-aloud player's position, when it's going: notes default to that spot.
  const playhead = await currentPlayhead(req, { client: req.body.playhead, playerActive: !!req.body.playhead });

  if (!messages || !Array.isArray(messages)) {
    res.status(400).json({ error: 'messages array required' });
    return;
  }
  // Screenshots the author pasted go to the model as image inputs.
  const modelMessages = await toModelMessages(messages);

  let systemPrompt: string;
  let citations: ChapterCitation[] = [];

  // Whole-chapter drafting: when the author asks to "write the chapter", assemble
  // the rich continuity-aware context (prior chapters, cast, voice, canon) and
  // draft with the high tier, no tools — just polished prose to insert.
  if (chapterContext?.chapterId) {
    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    if (isWholeChapterDraftRequest(lastUser?.content ?? '')) {
      const { systemPrompt: draftPrompt } = await buildChapterDraftingContext(
        chapterContext.chapterId,
        { outline: chapterContext.outline, notes: chapterContext.notes, instructionText: lastUser?.content ?? '' },
        req,
      );

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      // Flag the message as a chapter draft so the client offers
      // Insert / Replace chapter / Revise actions.
      res.write(`data: ${JSON.stringify({ chapterDraft: true })}\n\n`);

      // Stage 1: beat sheet (scene plan), surfaced to the client and fed into
      // the prose generation for structural coherence.
      const beats = await generateChapterBeatSheet(draftPrompt, lastUser?.content ?? '', await modelFor(req.user, 'beatSheet'));
      if (beats) res.write(`data: ${JSON.stringify({ beats })}\n\n`);

      // Stage 2: high-tier prose draft, grounded in the beat sheet.
      const prosePrompt = beats
        ? `${draftPrompt}\n\nFollow this beat sheet, expanding each beat into immersive prose:\n${beats}`
        : draftPrompt;
      await streamChatResponse(res, prosePrompt, modelMessages, [], undefined, await modelFor(req.user, 'chapterDraft'));
      return;
    }
  }

  if (chapterContext?.chapterId) {
    const { surroundingText, selectedText, outline, notes } = chapterContext;
    const lastUserMessage = [...messages].reverse().find(m => m.role === 'user');
    // Retrieve for the question and for the cursor context as separate queries.
    // Concatenating them buries a short question inside a paragraph of narration,
    // which is why factual questions used to miss the passage that answered them.
    const retrievalQueries = [lastUserMessage?.content, selectedText, surroundingText]
      .map(t => (t ?? '').trim()).filter(Boolean);
    const chapterCtx = await buildChapterContextPrompt(
      chapterContext.chapterId,
      { selectedText, retrievalQueries, instructionText: lastUserMessage?.content ?? '', cite: true },
      req,
    );
    const { chapterTitle, contextSuffix } = chapterCtx;
    citations = chapterCtx.citations;

    const titlePart = chapterTitle ? ` chapter titled "${chapterTitle}"` : '';
    systemPrompt =
      `You are a helpful writing assistant helping an author with their story${titlePart}. ` +
      'When the author asks you to write or insert prose, provide only the requested content as plain ' +
      'prose — no markdown, no preamble, and no meta-commentary such as "Sure, here you go". The author ' +
      'will insert your answer directly into the chapter at their cursor. When the author instead asks ' +
      'a QUESTION about the story - what happened, who said what, how long something lasts - answer it ' +
      'conversationally and ground the answer in the excerpts and your tools rather than writing prose ' +
      'to insert. Never invent a detail the story does not support.' +
      contextSuffix +
      (chapterCtx.citations.length > 0
        ? '\n\nCITATION RULES (follow exactly): when you are ANSWERING A QUESTION, append the ' +
          'source\'s number at the end of each sentence that uses it, written exactly like [1], ' +
          'or [1][2] for two sources. Only cite numbers listed above. ' +
          'When you are writing PROSE FOR THE AUTHOR TO INSERT ' +
          'into the chapter, never include a bracketed number - it would land in the manuscript.'
        : '');

    if (outline && outline.length > 0) {
      const outlineText = outline.map(item => {
        const indent = item.level === 1 ? '  - ' : '- ';
        return `${indent}${item.text}`;
      }).join('\n');
      systemPrompt += `\n\nThe author has created the following outline for this chapter:\n${outlineText}`;
    }

    if (notes && notes.length > 0) {
      const notesText = notes.map(n =>
        n.selectedText
          ? `- [on "${n.selectedText}"]: ${n.noteText}`
          : `- ${n.noteText}`,
      ).join('\n');
      systemPrompt += `\n\nThe author has written the following notes for this chapter:\n${notesText}`;
    }

    if (surroundingText) {
      systemPrompt +=
        `\n\nThe text surrounding the author's cursor (the insertion point is marked [CURSOR]):\n` +
        `"${surroundingText}"\n\nUse it only as context. When you are writing prose to insert, do NOT ` +
        `repeat any of the surrounding text - return ONLY the new content to insert at the cursor.`;
    }
    if (selectedText) {
      systemPrompt += `\n\nThe author currently has this text selected:\n"${selectedText}"`;
    }
  } else {
    ({ systemPrompt, citations } = await buildRagSystemPrompt(messages, {}, req));
  }

  if (attachedEntityId) {
    systemPrompt += await buildAttachedEntityPrompt(attachedEntityId, req);
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const entityTools: Record<string, ChatTool> = {
    propose_entity: getProposeEntityTool(req, {
      chapterId: chapterContext?.chapterId, seriesIdHint, options: entityOptions, images: chatImages,
    }),
    ...(chatImages.length ? { propose_entity_pictures: getProposeEntityPicturesTool(req, chatImages) } : {}),
  };
  // Tasks added from the chapter editor default to that chapter's book.
  let chapterBookId: string | undefined;
  if (chapterContext?.chapterId) {
    try {
      const { resource } = await getContainer('chapters').item(chapterContext.chapterId, chapterContext.chapterId).read<Chapter>();
      chapterBookId = resource?.bookId;
    } catch {
      // No default book; create_task will ask.
    }
  }
  const taskTools = taskChatTools(req, { defaultBookId: chapterBookId });
  const tools = chapterContext?.chapterId
    ? {
        ...quickChatTools(req, {}, citations, playhead, seriesIdHint),
        ...taskTools,
        ...entityTools,
        get_chapter_text: getChapterTextTool(chapterContext.chapterId, req),
        link_entity_references: getLinkEntityReferencesTool(req),
        propose_chapter_edit: getProposeChapterEditTool(chapterContext.chapterId, req),
      }
    : { ...quickChatTools(req, {}, citations, playhead, seriesIdHint), ...taskTools, ...entityTools };
  const guidance =
    IMAGE_TOOL_GUIDANCE + ENTITY_RESEARCH_GUIDANCE + ENTITY_DESCRIPTION_GUIDANCE + SEARCH_CHAPTER_TEXT_GUIDANCE + SAVE_THOUGHT_GUIDANCE + FIND_THOUGHTS_GUIDANCE +
    taskGuidance(req) + playheadGuidance(playhead) +
    ENTITY_CREATION_GUIDANCE + ENTITY_EDITING_GUIDANCE + chatImagesGuidance(chatImages) +
    (chapterContext?.chapterId ? LINK_REFERENCES_GUIDANCE + SMART_EDIT_GUIDANCE : '');
  await streamChatResponse(res, systemPrompt + guidance, modelMessages, citations, tools, await chatModelFor(req.user, req.body.model));
});

// POST /:id/name — ask the LLM to generate a session name, then persist it
router.post('/:id/name', async (req: Request, res: Response) => {
  const id = req.params['id'] as string;
  const messages: { role: 'user' | 'assistant'; content: string }[] = req.body.messages;

  if (!messages || !Array.isArray(messages)) {
    res.status(400).json({ error: 'messages array required' });
    return;
  }

  let existingResource: any;
  try {
    const container = getContainer('chat-sessions');
    const { resource } = await container.item(id, id).read<any>();
    if (!resource || resource.deleted || resource.owner !== req.user!.email) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    existingResource = resource;
  } catch {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  try {
    const response = await createChatCompletion({
      model: await modelFor(req.user, 'titles'),
      messages: [
        {
          role: 'system',
          content:
            'Generate a concise, descriptive title (3 to 6 words) for this conversation based on the user\'s first message. Return only the title text — no punctuation at the end, no quotes, no explanation.',
        },
        ...messages.slice(0, 2),
      ],
      stream: false,
    });

    const name = response.choices[0]?.message?.content?.trim() ?? 'New Chat';

    // Re-read before upserting so we don't clobber messages that were saved
    // concurrently by persistToSession (which runs in parallel with this call).
    const container = getContainer('chat-sessions');
    const { resource: freshResource } = await container.item(id, id).read<any>();
    await container.items.upsert({
      ...(freshResource ?? existingResource),
      name,
      updatedAt: new Date().toISOString(),
    });
    res.json({ name });
  } catch (err) {
    console.error('Error generating session name:', err);
    res.status(500).json({ error: 'Failed to generate name' });
  }
});

export default router;
