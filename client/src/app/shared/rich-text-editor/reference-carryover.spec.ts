import { buildReplacementFragment, CarriedReference, collectReferences, widenRangeToReferences } from './reference-carryover';

const div = (html: string): HTMLElement => {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
};
const link = (id: string, text: string, type = 'first-name'): string =>
  `<span class="entity-reference" data-id="${id}" data-reference-type="${type}">${text}</span>`;
const mark: CarriedReference = { entityId: 'mark', refType: 'first-name', text: 'Mark' };
const htmlOf = (...args: Parameters<typeof buildReplacementFragment>): string => {
  const el = document.createElement('div');
  el.append(buildReplacementFragment(...args));
  return el.innerHTML;
};

describe('collectReferences', () => {
  it('reads the links in order and ignores other markup', () => {
    const root = div(`${link('mark', 'Mark')} met <em>${link('mara', 'Mara&nbsp;Lee', 'full-name')}</em>.`);
    expect(collectReferences(root)).toEqual([
      mark,
      { entityId: 'mara', refType: 'full-name', text: 'Mara Lee' },
    ]);
  });
});

describe('buildReplacementFragment', () => {
  it('keeps a linked name linked', () => {
    expect(htmlOf('Mark said at a volume.', [mark])).toBe(`${link('mark', 'Mark')} said at a volume.`);
  });

  it('links another name of the same entity', () => {
    const full = { entityId: 'mark', refType: 'full-name', text: 'Mark Amherst' };
    expect(htmlOf('Then Mark’s door opened.', [full], () => [{ text: 'Mark', refType: 'first-name' }]))
      .toBe(`Then ${link('mark', 'Mark')}’s door opened.`);
  });

  it('prefers the longest name', () => {
    expect(htmlOf('Mark Amherst left.', [mark], () => [{ text: 'Mark Amherst', refType: 'full-name' }]))
      .toBe(`${link('mark', 'Mark Amherst', 'full-name')} left.`);
  });

  it('leaves parts of words, and text with nothing linked, plain', () => {
    expect(htmlOf('Marking Marké', [mark])).toBe('Marking Marké');
    expect(htmlOf('Mark & co', [])).toBe('Mark &amp; co');
  });

  it('keeps two entities with the same name apart', () => {
    const other = { ...mark, entityId: 'mark2' };
    expect(htmlOf('Mark met Mark.', [mark, other])).toBe(`${link('mark', 'Mark')} met ${link('mark2', 'Mark')}.`);
  });
});

describe('widenRangeToReferences', () => {
  const rangeOver = (start: Node, so: number, end: Node, eo: number): Range => {
    const r = document.createRange();
    r.setStart(start, so);
    r.setEnd(end, eo);
    return r;
  };

  it('lets text that starts with a link be wrapped, and removed without a trace', () => {
    const root = div(`${link('mark', 'Mark')} said.`);
    const range = rangeOver(root.firstChild!.firstChild!, 0, root.lastChild!, 6);
    widenRangeToReferences(range);
    expect(range.toString()).toBe('Mark said.');
    range.surroundContents(document.createElement('mark'));
    range.deleteContents();
    expect(root.querySelector('.entity-reference')).toBeNull();
  });

  it('steps out of a link that ends where the range starts', () => {
    const root = div(`${link('mark', 'Mark')} said.`);
    const range = rangeOver(root.firstChild!.firstChild!, 4, root.lastChild!, 6);
    widenRangeToReferences(range);
    range.deleteContents();
    expect(root.innerHTML).toContain(link('mark', 'Mark'));
    expect(range.startContainer).toBe(root);
  });

  it('selects a link whose whole text is covered, but stays inside for part of it', () => {
    const root = div(link('mark', 'Mark Amherst'));
    const text = root.firstChild!.firstChild!;
    const whole = rangeOver(text, 0, text, 12);
    widenRangeToReferences(whole);
    expect(whole.startContainer).toBe(root);
    const part = rangeOver(text, 0, text, 4);
    widenRangeToReferences(part);
    expect(part.startContainer).toBe(text);
  });
});
