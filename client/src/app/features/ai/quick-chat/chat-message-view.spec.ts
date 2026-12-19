import { chatToolLabel, formatChatTimestamp, lastIndexOfRole } from './chat-message-view';

describe('formatChatTimestamp', () => {
  it('formats a valid ISO timestamp the same way every time', () => {
    const iso = '2026-06-19T14:34:00';
    const first = formatChatTimestamp(iso);
    expect(first).toContain('34');
    expect(formatChatTimestamp(iso)).toBe(first);
  });

  it('returns an empty string for missing or invalid input', () => {
    expect(formatChatTimestamp(undefined)).toBe('');
    expect(formatChatTimestamp('')).toBe('');
    expect(formatChatTimestamp('not a date')).toBe('');
    // Cached invalid values stay empty.
    expect(formatChatTimestamp('not a date')).toBe('');
  });
});

describe('chatToolLabel', () => {
  it('kebab-cases camelCase and snake_case tool names', () => {
    expect(chatToolLabel('generate_image')).toBe('generate-image');
    expect(chatToolLabel('linkEntityReferences')).toBe('link-entity-references');
    expect(chatToolLabel('save-thought')).toBe('save-thought');
    expect(chatToolLabel('generate_image')).toBe('generate-image');
  });
});

describe('lastIndexOfRole', () => {
  const msgs = [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'assistant' }, { role: 'user' }];

  it('finds the last message with the role', () => {
    expect(lastIndexOfRole(msgs, 'assistant')).toBe(3);
    expect(lastIndexOfRole(msgs, 'user')).toBe(4);
  });

  it('returns -1 when no message has the role', () => {
    expect(lastIndexOfRole(msgs, 'system')).toBe(-1);
    expect(lastIndexOfRole([], 'user')).toBe(-1);
  });
});
