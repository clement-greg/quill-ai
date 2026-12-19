/**
 * Cheap, cached formatting for per-message chat chrome. The chat template
 * re-evaluates these for every message on every keystroke in the composer, so
 * they must not allocate formatters or redo string work each time.
 */

const timestampFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const timestampCache = new Map<string, string>();

/** Formats a message's ISO timestamp for display (e.g. "Jun 19, 2:34 PM"). */
export function formatChatTimestamp(iso: string | undefined): string {
  if (!iso) return '';
  let formatted = timestampCache.get(iso);
  if (formatted === undefined) {
    const d = new Date(iso);
    formatted = Number.isNaN(d.getTime()) ? '' : timestampFormatter.format(d);
    timestampCache.set(iso, formatted);
  }
  return formatted;
}

const toolLabelCache = new Map<string, string>();

/** Turns a raw tool name (e.g. "generate_image", "linkEntityReferences") into a
 *  readable, kebab-cased label for the "Used: …" chip (e.g. "generate-image"). */
export function chatToolLabel(tool: string): string {
  let label = toolLabelCache.get(tool);
  if (label === undefined) {
    label = tool
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2') // camelCase → camel-Case
      .replace(/_/g, '-')                       // snake_case → snake-case
      .toLowerCase();
    toolLabelCache.set(tool, label);
  }
  return label;
}

/** Index of the last message with the given role, or -1 if there is none. */
export function lastIndexOfRole(messages: readonly { role: string }[], role: string): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === role) return i;
  }
  return -1;
}
