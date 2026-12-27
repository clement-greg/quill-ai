/** One entity link found in prose that is about to be replaced. */
export interface CarriedReference {
  entityId: string;
  refType: string;
  text: string;
}

/** A name an entity goes by, with the reference type that name stands for. */
export interface ReferenceName {
  text: string;
  refType: string;
}

/** &nbsp; and plain spaces are interchangeable, as they are in review text. */
const plainSpaces = (s: string): string => s.replace(/\u00A0/g, ' ');

/** The entity links inside `root`, in document order. */
export function collectReferences(root: ParentNode): CarriedReference[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.entity-reference[data-id]'))
    .map(el => ({
      entityId: el.getAttribute('data-id') ?? '',
      refType: el.getAttribute('data-reference-type') ?? 'other',
      text: plainSpaces(el.textContent ?? '').trim(),
    }))
    .filter(r => r.entityId && r.text);
}

/**
 * Builds the replacement prose, linking the entities the old prose linked.
 *
 * Only entities in `carried` are linked, so an edit never adds a link the author
 * didn't have. An entity is recognized by the text it was linked with or by any
 * of its `namesOf`, so "Mark Amherst" stays linked when shortened to "Mark".
 * When two entities share a name, their links are reused in their old order.
 */
export function buildReplacementFragment(
  text: string,
  carried: readonly CarriedReference[],
  namesOf: (entityId: string) => ReferenceName[] = () => [],
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const byText = new Map<string, CarriedReference[]>();
  for (const ref of carried) {
    byText.set(ref.text, [...(byText.get(ref.text) ?? []), ref]);
  }
  for (const entityId of new Set(carried.map(r => r.entityId))) {
    for (const name of namesOf(entityId)) {
      const key = plainSpaces(name.text).trim();
      if (key && !byText.has(key)) byText.set(key, [{ entityId, refType: name.refType, text: key }]);
    }
  }
  if (byText.size === 0) {
    fragment.append(text);
    return fragment;
  }

  const names = [...byText.keys()]
    .sort((a, b) => b.length - a.length)
    .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.join('|')})(?![\\p{L}\\p{N}])`, 'gu');
  let last = 0;
  for (const match of plainSpaces(text).matchAll(pattern)) {
    const queue = byText.get(match[0])!;
    const ref = queue.length > 1 ? queue.shift()! : queue[0]!;
    const end = match.index + match[0].length;
    if (match.index > last) fragment.append(text.slice(last, match.index));
    const span = document.createElement('span');
    span.className = 'entity-reference';
    span.setAttribute('data-id', ref.entityId);
    span.setAttribute('data-reference-type', ref.refType);
    span.textContent = text.slice(match.index, end);
    fragment.append(span);
    last = end;
  }
  if (last < text.length) fragment.append(text.slice(last));
  return fragment;
}

/**
 * Moves range ends that sit on the inside edge of an entity link to just outside
 * it. The range covers the same text, but can then be wrapped, and deleting it
 * leaves no empty link behind. Ends in the middle of a link are left alone.
 */
export function widenRangeToReferences(range: Range): void {
  const linkAt = (node: Node): Element | null =>
    (node instanceof Element ? node : node.parentElement)?.closest('.entity-reference') ?? null;
  const lengthBetween = (from: [Node, number], to: [Node, number]): number => {
    const r = document.createRange();
    r.setStart(...from);
    r.setEnd(...to);
    return r.toString().length;
  };

  const startLink = linkAt(range.startContainer);
  const endLink = linkAt(range.endContainer);
  const startsLink = !!startLink
    && lengthBetween([startLink, 0], [range.startContainer, range.startOffset]) === 0;
  const endsLink = !!endLink
    && lengthBetween([range.endContainer, range.endOffset], [endLink, endLink.childNodes.length]) === 0;

  if (startLink && startLink === endLink) {
    // Part of one link's text: replacing it edits the link, so stay inside.
    if (startsLink && endsLink) range.selectNode(startLink);
    return;
  }
  if (startLink) {
    if (startsLink) range.setStartBefore(startLink);
    else if (lengthBetween([range.startContainer, range.startOffset], [startLink, startLink.childNodes.length]) === 0) {
      range.setStartAfter(startLink);
    }
  }
  if (endLink && endsLink) range.setEndAfter(endLink);
}
