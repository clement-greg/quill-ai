import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { vi } from 'vitest';
import {
  ChapterEditProposal,
  ChatSessionMessage,
  EntityLinkSession,
} from '@shared/models';
import { QuickChatService } from './quick-chat.service';
import { EditorBridgeService } from '@app/features/chapters/editor-bridge.service';
import { AiAssistantService } from './ai-assistant.service';
import { ChapterSyncService } from '@app/features/chapters/chapter-sync.service';
import { EditorReviewService } from '@app/features/chapters/editor-review.service';
import { AuthFetchService } from '@app/core/services/auth-fetch.service';
import { EntityQuickEditService } from '@app/features/entities/entity-quick-edit/entity-quick-edit.service';
import { MapPanelService } from '@app/features/maps/map-panel.service';
import { ReadAloudService } from '@app/core/read-aloud/read-aloud.service';
import { ReadAloudPlayhead } from '@app/core/read-aloud/read-aloud.model';

function assistantMessage(overrides: Partial<ChatSessionMessage> = {}): ChatSessionMessage {
  return { role: 'assistant', text: 'Here is my answer.', ...overrides };
}

function makeProposal(overrides: Partial<ChapterEditProposal> = {}): ChapterEditProposal {
  return { kind: 'replace', anchorText: 'old prose', newText: 'new prose', explanation: 'tighter', ...overrides };
}

function makeLinkSession(overrides: Partial<EntityLinkSession> = {}): EntityLinkSession {
  return {
    entityId: 'ent-1',
    entityName: 'Mark',
    index: 0,
    groups: [
      { text: 'Mark', refType: 'first-name', count: 3 },
      { text: 'Captain Mark', refType: 'title-full-name', count: 1 },
    ],
    ...overrides,
  };
}

describe('QuickChatService', () => {
  let service: QuickChatService;
  let bridgeStub: Record<string, ReturnType<typeof vi.fn>>;
  let fetchStub: ReturnType<typeof vi.fn>;
  let aiAssistantStub: Record<string, ReturnType<typeof vi.fn>>;
  let playhead: ReadAloudPlayhead | null;
  let mapPanelStub: Record<string, ReturnType<typeof vi.fn>>;
  let editEntity: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    playhead = null;
    localStorage.clear();
    bridgeStub = {
      applyChapterEdit: vi.fn(() => true),
      clearEditPreview: vi.fn(),
      applyEntityTerm: vi.fn(),
      highlightEntityTerm: vi.fn(),
      clearEntityLinkHighlight: vi.fn(),
      captureContext: vi.fn(() => null),
    };
    fetchStub = vi.fn(async () => new Response('{}', { status: 200 }));
    aiAssistantStub = { loadSessions: vi.fn(async () => undefined), loadFolders: vi.fn(async () => undefined) };

    mapPanelStub = { open: vi.fn(), show: vi.fn() };
    editEntity = vi.fn();

    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: { navigate: vi.fn() } },
        { provide: EditorBridgeService, useValue: bridgeStub },
        { provide: AiAssistantService, useValue: aiAssistantStub },
        { provide: ChapterSyncService, useValue: {} },
        { provide: EditorReviewService, useValue: {} },
        { provide: AuthFetchService, useValue: { fetch: fetchStub } },
        { provide: MapPanelService, useValue: mapPanelStub },
        { provide: EntityQuickEditService, useValue: { edit: editEntity } },
        { provide: ReadAloudService, useValue: { livePlayhead: async () => playhead } },
      ],
    });
    service = TestBed.inject(QuickChatService);
  });

  describe('panel state', () => {
    it('starts minimized and toggles open/closed', () => {
      expect(service.minimized()).toBe(true);
      service.toggle();
      expect(service.minimized()).toBe(false);
      service.toggle();
      expect(service.minimized()).toBe(true);
    });

    it('reset clears the conversation and active session', () => {
      service.messages.set([assistantMessage()]);
      service.activeSessionId.set('sess-1');
      service.pinnedChapterId.set('ch-1');
      service.attachedEntityId.set('ent-1');
      service.reset();
      expect(service.messages()).toEqual([]);
      expect(service.activeSessionId()).toBeNull();
      expect(service.pinnedChapterId()).toBeNull();
      expect(service.attachedEntityId()).toBeNull();
    });

    it('remembers the active session id in localStorage', () => {
      service.activeSessionId.set('sess-42');
      TestBed.tick();
      expect(localStorage.getItem('quill_last_chat_session_id')).toBe('sess-42');
      service.activeSessionId.set(null);
      TestBed.tick();
      expect(localStorage.getItem('quill_last_chat_session_id')).toBeNull();
    });
  });

  describe('side panels', () => {
    const stream = (event: unknown) =>
      fetchStub.mockImplementation(async () => new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { status: 200 }));

    it('opens the map the assistant shows beside the page and keeps a thumbnail in the chat', async () => {
      const map = { id: 'm1', seriesId: 's1', title: 'The North' };
      stream({ map });
      await service.sendMessage('show me the north');
      expect(mapPanelStub['show']).toHaveBeenCalledWith({ id: 'm1', seriesId: 's1' });
      expect(service.messages().at(-1)?.maps).toEqual([map]);
    });

    it('opens the panel on the last-viewed map when none was named', async () => {
      stream({ openMapPanel: true });
      await service.sendMessage('show me the map');
      expect(mapPanelStub['open']).toHaveBeenCalled();
    });

    it('opens the form of the entity the author wants to edit', async () => {
      stream({ editEntity: { id: 'e1' } });
      await service.sendMessage('edit Dale');
      expect(editEntity).toHaveBeenCalledWith('e1');
    });
  });

  describe('edit proposals', () => {
    it('applies a proposal through the editor bridge and marks it applied', () => {
      service.messages.set([assistantMessage({ editProposal: makeProposal() })]);

      expect(service.applyEditProposal(0)).toBe(true);
      expect(bridgeStub['applyChapterEdit']).toHaveBeenCalledWith(expect.objectContaining({ anchorText: 'old prose' }));
      expect(bridgeStub['clearEditPreview']).toHaveBeenCalled();
      expect(service.messages()[0].editProposal?.applied).toBe(true);
    });

    it('does not re-apply an already-applied proposal', () => {
      service.messages.set([assistantMessage({ editProposal: makeProposal({ applied: true }) })]);
      expect(service.applyEditProposal(0)).toBe(false);
      expect(bridgeStub['applyChapterEdit']).not.toHaveBeenCalled();
    });

    it('leaves the proposal pending when the editor cannot locate the anchor', () => {
      bridgeStub['applyChapterEdit'].mockReturnValue(false);
      service.messages.set([assistantMessage({ editProposal: makeProposal() })]);
      expect(service.applyEditProposal(0)).toBe(false);
      expect(service.messages()[0].editProposal?.applied).toBeUndefined();
    });

    it('returns false for a message without a proposal', () => {
      service.messages.set([assistantMessage()]);
      expect(service.applyEditProposal(0)).toBe(false);
      expect(service.applyEditProposal(99)).toBe(false);
    });

    it('discard drops the proposal card and clears the editor preview', () => {
      service.messages.set([assistantMessage({ editProposal: makeProposal() })]);
      service.discardEditProposal(0);
      expect(bridgeStub['clearEditPreview']).toHaveBeenCalled();
      expect(service.messages()[0].editProposal).toBeUndefined();
      expect(service.messages()[0].text).toBe('Here is my answer.');
    });

    it('persists to the active session after applying', () => {
      service.messages.set([assistantMessage({ editProposal: makeProposal() })]);
      service.activeSessionId.set('sess-1');
      service.applyEditProposal(0);
      expect(fetchStub).toHaveBeenCalled();
    });
  });

  describe('entity link sessions', () => {
    beforeEach(() => {
      service.messages.set([assistantMessage({ linkSession: makeLinkSession() })]);
    });

    function session(): EntityLinkSession {
      return service.messages()[0].linkSession!;
    }

    it('linking applies the term, records the decision, and advances', () => {
      service.linkEntityGroup(0);
      expect(bridgeStub['applyEntityTerm']).toHaveBeenCalledWith('ent-1', 'Mark', 'first-name');
      expect(session().groups[0].status).toBe('linked');
      expect(session().index).toBe(1);
      // The next pending term is highlighted in the editor.
      expect(bridgeStub['highlightEntityTerm']).toHaveBeenCalledWith('Captain Mark');
    });

    it('skipping records the decision without touching the editor', () => {
      service.skipEntityGroup(0);
      expect(bridgeStub['applyEntityTerm']).not.toHaveBeenCalled();
      expect(session().groups[0].status).toBe('skipped');
      expect(session().index).toBe(1);
    });

    it('clears the highlight after the final decision', () => {
      service.linkEntityGroup(0);
      service.skipEntityGroup(0);
      expect(session().index).toBe(2);
      expect(session().groups.map(g => g.status)).toEqual(['linked', 'skipped']);
      expect(bridgeStub['clearEntityLinkHighlight']).toHaveBeenCalled();
    });

    it('ignores decisions once the session is exhausted', () => {
      service.linkEntityGroup(0);
      service.linkEntityGroup(0);
      service.linkEntityGroup(0); // one past the end
      expect(session().index).toBe(2);
      expect(bridgeStub['applyEntityTerm']).toHaveBeenCalledTimes(2);
    });

    it('stopLinkSession jumps to the end, leaving pending terms undecided', () => {
      service.stopLinkSession(0);
      expect(session().index).toBe(2);
      expect(session().groups.map(g => g.status)).toEqual([undefined, undefined]);
      expect(bridgeStub['clearEntityLinkHighlight']).toHaveBeenCalled();
    });
  });

  describe('highlights', () => {
    const highlight = { id: 'h-1', startOffset: 5, endOffset: 12, color: 'yellow' };

    it('adds a highlight to the addressed message', async () => {
      service.messages.set([assistantMessage(), assistantMessage({ text: 'Second.' })]);
      await service.addHighlight(1, highlight);
      expect(service.messages()[0].highlights).toBeUndefined();
      expect(service.messages()[1].highlights).toEqual([highlight]);
    });

    it('removes only highlights overlapping the given range', async () => {
      const before = { id: 'h-0', startOffset: 0, endOffset: 5, color: 'green' };
      const after = { id: 'h-2', startOffset: 12, endOffset: 20, color: 'blue' };
      service.messages.set([assistantMessage({ highlights: [before, highlight, after] })]);

      await service.removeHighlightsInRange(0, 6, 10); // overlaps only `highlight`
      expect(service.messages()[0].highlights).toEqual([before, after]);
    });

    it('ignores out-of-range message indexes', async () => {
      service.messages.set([assistantMessage()]);
      await service.addHighlight(5, highlight);
      expect(service.messages()[0].highlights).toBeUndefined();
    });
  });

  describe('loadSession', () => {
    it('loads messages and pins the chapter from a saved session', async () => {
      fetchStub.mockResolvedValue(
        new Response(JSON.stringify({ messages: [assistantMessage()], chapterId: 'ch-9' }), { status: 200 }),
      );
      await service.loadSession('sess-9');
      expect(service.messages()).toHaveLength(1);
      expect(service.activeSessionId()).toBe('sess-9');
      expect(service.pinnedChapterId()).toBe('ch-9');
      expect(service.minimized()).toBe(false);
    });

    it('stays minimized when restoring silently', async () => {
      fetchStub.mockResolvedValue(
        new Response(JSON.stringify({ messages: [] }), { status: 200 }),
      );
      await service.loadSession('sess-9', false);
      expect(service.minimized()).toBe(true);
    });

    it('leaves state untouched when the session cannot be fetched', async () => {
      fetchStub.mockResolvedValue(new Response('nope', { status: 404 }));
      await service.loadSession('sess-gone');
      expect(service.messages()).toEqual([]);
      expect(service.activeSessionId()).toBeNull();
    });

    it('restores the entity a saved session is attached to', async () => {
      fetchStub.mockResolvedValue(
        new Response(JSON.stringify({ messages: [], entityId: 'ent-7' }), { status: 200 }),
      );
      await service.loadSession('sess-9');
      expect(service.attachedEntityId()).toBe('ent-7');
    });

    it('clears a stale entity when the loaded session is unattached', async () => {
      service.attachedEntityId.set('ent-old');
      fetchStub.mockResolvedValue(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      await service.loadSession('sess-9');
      expect(service.attachedEntityId()).toBeNull();
    });
  });

  describe('entity-attached chats', () => {
    const bodyOf = (call: unknown[]) => JSON.parse((call[1] as RequestInit).body as string);

    it('attaches a session to an entity and refreshes the session list', async () => {
      const ok = await service.setSessionEntity('sess-1', 'ent-1');

      expect(ok).toBe(true);
      expect(fetchStub).toHaveBeenCalledWith('/api/chat-sessions/sess-1', expect.objectContaining({ method: 'PUT' }));
      expect(bodyOf(fetchStub.mock.calls[0])).toEqual({ entityId: 'ent-1' });
      expect(aiAssistantStub['loadSessions']).toHaveBeenCalled();
    });

    it('updates the attachment of the active session only', async () => {
      service.activeSessionId.set('sess-active');
      await service.setSessionEntity('sess-other', 'ent-1');
      expect(service.attachedEntityId()).toBeNull();

      await service.setSessionEntity('sess-active', 'ent-1');
      expect(service.attachedEntityId()).toBe('ent-1');

      await service.setSessionEntity('sess-active', null);
      expect(bodyOf(fetchStub.mock.calls[2])).toEqual({ entityId: null });
      expect(service.attachedEntityId()).toBeNull();
    });

    it('reports failure and leaves state alone when the server refuses', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockResolvedValue(new Response('{}', { status: 400 }));

      expect(await service.setSessionEntity('sess-1', 'ent-1')).toBe(false);
      expect(service.attachedEntityId()).toBeNull();
      expect(aiAssistantStub['loadSessions']).not.toHaveBeenCalled();
    });

    it('reports failure when the request throws', async () => {
      fetchStub.mockRejectedValue(new Error('offline'));
      expect(await service.setSessionEntity('sess-1', 'ent-1')).toBe(false);
    });

    it('starts a new chat attached to the entity in the Chats folder and opens the panel', async () => {
      fetchStub.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/chat-folders' && !init?.method) {
          return new Response(JSON.stringify([{ id: 'folder-chats', name: 'Chats', seriesId: null }]), { status: 200 });
        }
        if (url === '/api/chat-sessions' && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'sess-new', messages: [], entityId: 'ent-1' }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      });
      service.messages.set([assistantMessage()]);

      await service.startEntityChat('ent-1');

      const createCall = fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions')!;
      expect(bodyOf(createCall)).toEqual({ folderId: 'folder-chats', seriesId: null, entityId: 'ent-1' });
      expect(service.messages()).toEqual([]);
      expect(service.activeSessionId()).toBe('sess-new');
      expect(service.attachedEntityId()).toBe('ent-1');
      expect(service.minimized()).toBe(false);
    });

    it('still opens the panel when the chat cannot be created', async () => {
      fetchStub.mockResolvedValue(new Response('{}', { status: 500 }));
      await service.startEntityChat('ent-1');
      expect(service.activeSessionId()).toBeNull();
      expect(service.attachedEntityId()).toBeNull();
      expect(service.minimized()).toBe(false);
    });

    it('grounds sent messages in the attached entity', async () => {
      service.activeSessionId.set('sess-1');
      service.attachedEntityId.set('ent-1');
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('What does she want?');

      const chatCall = fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions/quick-chat')!;
      expect(bodyOf(chatCall).entityId).toBe('ent-1');
    });

    it('sends no entity for an unattached chat', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('Hello');

      const chatCall = fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions/quick-chat')!;
      expect(bodyOf(chatCall)).not.toHaveProperty('entityId');
    });

    it('sends where a book is being read aloud, so a note lands there', async () => {
      service.activeSessionId.set('sess-1');
      playhead = { bookId: 'b1', bookTitle: 'Book', chapterId: 'c1', chapterTitle: 'One', blockIndex: 2, text: 'Para', wordOffset: 0, word: 'Para' };
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('add a note: too slow');

      const chatCall = fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions/quick-chat')!;
      expect(bodyOf(chatCall).playhead).toEqual(playhead);
    });

    it('sends no play head when nothing is being read', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('Hello');

      const chatCall = fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions/quick-chat')!;
      expect(bodyOf(chatCall)).not.toHaveProperty('playhead');
    });

    it('sends the chat model, Luna by default', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('Hello');

      const chatCall = fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions/quick-chat')!;
      expect(bodyOf(chatCall).model).toBe('luna');
    });

    it('lists the chats attached to an entity', async () => {
      fetchStub.mockResolvedValue(new Response(JSON.stringify([{ id: 's1', name: 'A' }]), { status: 200 }));
      const chats = await service.getEntityChats('ent-1');
      expect(fetchStub).toHaveBeenCalledWith('/api/chat-sessions/by-entity/ent-1', expect.anything());
      expect(chats).toEqual([{ id: 's1', name: 'A' }]);
    });

    it('returns no chats when listing fails', async () => {
      fetchStub.mockResolvedValue(new Response('nope', { status: 500 }));
      expect(await service.getEntityChats('ent-1')).toEqual([]);
    });
  });

  describe('pasted screenshots', () => {
    const bodyOf = (call: unknown[]) => JSON.parse((call[1] as RequestInit).body as string);
    const shot = { url: 'https://blob/a.png', thumbnailUrl: 'https://blob/a_thumb.webp' };
    const chatCall = () => fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions/quick-chat')!;

    it('uploads a pasted image and returns its stored URLs', async () => {
      fetchStub.mockResolvedValue(new Response(JSON.stringify(shot), { status: 200 }));
      const result = await service.uploadAttachment(new Blob(['x'], { type: 'image/png' }));
      const [url, init] = fetchStub.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('/api/upload');
      expect(init.method).toBe('POST');
      expect((init.body as FormData).get('file')).toBeInstanceOf(Blob);
      expect(result).toEqual(shot);
    });

    it('reports the server error when an upload is rejected', async () => {
      fetchStub.mockResolvedValue(new Response(JSON.stringify({ error: 'Too big' }), { status: 413 }));
      await expect(service.uploadAttachment(new Blob(['x']))).rejects.toThrow('Too big');
    });

    it('sends attached images with the message and keeps them on it', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('What is wrong here?', [shot]);

      const last = bodyOf(chatCall()).messages.at(-1);
      expect(last).toEqual({ role: 'user', content: 'What is wrong here?', images: [shot.url] });
      expect(service.messages()[0].attachments).toEqual([shot]);
    });

    it('saves attached images with the session', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockImplementation(async () => new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('', [shot]);

      const put = fetchStub.mock.calls.find(c => c[0] === '/api/chat-sessions/sess-1' && (c[1] as RequestInit)?.method === 'PUT')!;
      expect(bodyOf(put).messages[0]).toEqual({ role: 'user', text: '', attachments: [shot] });
    });

    it('sends an image with no text', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('   ', [shot]);

      expect(bodyOf(chatCall()).messages).toEqual([{ role: 'user', content: '', images: [shot.url] }]);
    });

    it('sends nothing when there is neither text nor an image', async () => {
      await service.sendMessage('  ');
      expect(chatCall()).toBeUndefined();
    });

    it('omits images from messages that have none', async () => {
      service.activeSessionId.set('sess-1');
      fetchStub.mockResolvedValue(new Response('data: [DONE]\n\n', { status: 200 }));

      await service.sendMessage('Hello');

      expect(bodyOf(chatCall()).messages.at(-1)).not.toHaveProperty('images');
    });
  });
});
