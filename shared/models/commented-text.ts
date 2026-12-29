/**
 * Commented-out text: prose the author has switched off without deleting it,
 * the way a programmer comments out code. It stays in the chapter's HTML as
 * `<del class="commented-out">`, and everything that treats the chapter as the
 * finished book (exports, read-aloud, word counts, summaries) leaves it out.
 * Search still finds it, and the AI sees it, labelled (see annotateCommentedText).
 */
export const COMMENTED_OUT_TAG = 'del';
export const COMMENTED_OUT_CLASS = 'commented-out';
export const COMMENTED_OUT_SELECTOR = `${COMMENTED_OUT_TAG}.${COMMENTED_OUT_CLASS}`;

/** How commented-out text is labelled in plain text given to the AI. */
export const COMMENTED_OUT_OPEN = '{{COMMENTED OUT: ';
export const COMMENTED_OUT_CLOSE = '}}';

/**
 * Private-use characters standing in for the label while HTML is turned into
 * plain text, so whitespace collapsing and chunking can't break a label up.
 */
const OPEN = '\uE000';
const CLOSE = '\uE001';

const BLOCK_NAMES = 'p|div|li|ul|ol|h[1-6]|blockquote|pre|tr|table|td|th';
const INLINE_TAG = `<(?!/?(?:${BLOCK_NAMES}|br)\\b)[^>]*>`;
/** Any run of inline tags (never crossing into another paragraph). */
const INLINE_TAGS = `(?:${INLINE_TAG})*`;
const SPACE = '(?:\\s|&nbsp;|&#160;)';

/** Calls `onComment` with the inside of each outermost commented-out element. */
function replaceComments(html: string, onComment: (inner: string) => string): string {
  if (!html.includes(COMMENTED_OUT_CLASS)) return html;
  const tag = new RegExp(`<(/?)${COMMENTED_OUT_TAG}\\b([^>]*)>`, 'gi');
  let out = '';
  let copied = 0;
  let innerStart = 0;
  // Whether each open <del> is commented-out text; another kind of <del> is left alone.
  const open: boolean[] = [];
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    const inside = open.includes(true);
    if (!m[1]) {
      const isComment = new RegExp(`class="[^"]*\\b${COMMENTED_OUT_CLASS}\\b`).test(m[2]!);
      open.push(isComment);
      if (isComment && !inside) {
        out += html.slice(copied, m.index);
        innerStart = tag.lastIndex;
      }
    } else if (open.pop() && !open.includes(true)) {
      out += onComment(html.slice(innerStart, m.index));
      copied = tag.lastIndex;
    }
  }
  return out + html.slice(copied);
}

/**
 * The chapter as it reads in the finished book: HTML without its commented-out
 * text. A space left doubled where a passage came out is removed.
 */
export function stripCommentedText(html: string | null | undefined): string {
  if (!html) return '';
  const cut = replaceComments(html, () => OPEN);
  if (cut === html) return html;
  return cut
    // Neighbouring comments split by inline markup leave one gap, not several.
    .replace(new RegExp(`${OPEN}(?=${INLINE_TAGS}${OPEN})`, 'g'), '')
    .replace(new RegExp(`(${SPACE}${INLINE_TAGS})${OPEN}(${INLINE_TAGS})${SPACE}`, 'g'), '$1$2')
    // Likewise a space that would now start the paragraph.
    .replace(new RegExp(`(^|<(?:${BLOCK_NAMES})\\b[^>]*>|<br\\s*/?>)(${INLINE_TAGS})${OPEN}(${INLINE_TAGS})${SPACE}`, 'gi'), '$1$2$3')
    .split(OPEN).join('');
}

/** Replaces commented-out elements with sentinels that survive stripping the
 *  HTML's tags; finish with labelCommentSentinels(). */
export function commentsToSentinels(html: string): string {
  return replaceComments(html, inner => (inner.replace(/<[^>]*>/g, '').trim() ? `${OPEN}${inner}${CLOSE}` : inner));
}

/** Turns sentinels in plain text into labels the AI is told about. */
export function labelCommentSentinels(text: string): string {
  if (!text.includes(OPEN) && !text.includes(CLOSE)) return text;
  return text
    .replace(new RegExp(`${OPEN}\\s*${CLOSE}`, 'g'), '')
    // Neighbouring comments split by inline markup read as one.
    .replace(new RegExp(`${CLOSE}((?:[^\\S\\n]|${INLINE_TAG})*)${OPEN}`, 'g'), '$1')
    .replace(new RegExp(`${OPEN}[^\\S\\n]+`, 'g'), OPEN)
    .replace(new RegExp(`[^\\S\\n]+${CLOSE}`, 'g'), CLOSE)
    .split(OPEN).join(COMMENTED_OUT_OPEN)
    .split(CLOSE).join(COMMENTED_OUT_CLOSE);
}

/** HTML with each commented-out passage wrapped in its AI label. */
export function annotateCommentedText(html: string | null | undefined): string {
  return labelCommentSentinels(commentsToSentinels(html ?? ''));
}

/**
 * Closes and reopens commented-out sentinels at chunk edges, so a passage split
 * across chunks is labelled in each of them.
 */
export function balanceCommentSentinels(chunks: string[]): string[] {
  let open = false;
  return chunks.map(chunk => {
    const text = open ? OPEN + chunk : chunk;
    open = text.lastIndexOf(OPEN) > text.lastIndexOf(CLOSE);
    return open ? text + CLOSE : text;
  });
}

/** Removes labelled passages from text made by annotateCommentedText(), for AI
 *  work that must only draw on the story as it stands. */
export function dropLabelledComments(text: string): string {
  let out = '';
  let rest = text;
  for (let at = rest.indexOf(COMMENTED_OUT_OPEN); at >= 0; at = rest.indexOf(COMMENTED_OUT_OPEN)) {
    out += rest.slice(0, at);
    const end = rest.indexOf(COMMENTED_OUT_CLOSE, at);
    rest = end < 0 ? '' : rest.slice(end + COMMENTED_OUT_CLOSE.length);
  }
  return (out + rest).replace(/[^\S\n]{2,}/g, ' ').trim();
}

/** What the AI is told about labelled passages. */
export const COMMENTED_OUT_GUIDANCE =
  `COMMENTED-OUT TEXT: Text inside ${COMMENTED_OUT_OPEN}...${COMMENTED_OUT_CLOSE} has been commented out by the ` +
  'author, like commented-out source code. It is kept in the manuscript but is NOT part of the story as it ' +
  'currently stands: it does not appear in the finished book, and it may contradict the live text. Never ' +
  'present it as something that happens in the story. When an answer uses or cites it, say plainly that the ' +
  'passage is commented out, as well as giving any citation. If live text and commented-out text disagree, ' +
  'the live text is correct. The label itself is not in the manuscript, so never copy it into prose or quotes.';

/** COMMENTED_OUT_GUIDANCE when `text` has a labelled passage, else ''. */
export function commentedOutGuidanceFor(text: string): string {
  return text.includes(COMMENTED_OUT_OPEN) ? COMMENTED_OUT_GUIDANCE : '';
}
