import { NamedEntity, renamedNameParts, syncEntityReferences } from './entity-names';

const before: NamedEntity = {
  id: 'e1', type: 'PERSON', name: 'Alanzo Mendoza', title: 'Senator', firstName: 'Alanzo', lastName: 'Mendoza',
};
const after: NamedEntity = { ...before, name: 'Alonzo Mendoza', firstName: 'Alonzo' };
const ref = (type: string, text: string, id = 'e1') =>
  `<span data-id="${id}" data-reference-type="${type}" class="entity-reference">${text}</span>`;

describe('syncEntityReferences', () => {
  it.each([
    ['title-full-name', 'Senator Alanzo Mendoza', 'Senator Alonzo Mendoza'],
    ['full-name', 'Alanzo Mendoza', 'Alonzo Mendoza'],
    ['first-name', 'Alanzo', 'Alonzo'],
    ['title-last-name', 'Senator Mendoza', 'Senator Mendoza'],
  ])('updates a %s reference from the entity alone', (type, from, to) => {
    expect(syncEntityReferences(`<p>x ${ref(type, from)}'s</p>`, [after])).toBe(`<p>x ${ref(type, to)}'s</p>`);
  });

  it('renames inside a free-form reference only when the old names are known', () => {
    const html = ref('other', 'old Alanzo Mendoza.');
    expect(syncEntityReferences(html, [after])).toBe(html);
    expect(syncEntityReferences(html, [after], [before])).toBe(ref('other', 'old Alonzo Mendoza.'));
  });

  it('does not rename part of a longer word', () => {
    const html = ref('other', 'Alanzoville');
    expect(syncEntityReferences(html, [after], [before])).toBe(html);
  });

  it('keeps the text when the entity no longer has that kind of name', () => {
    const html = ref('nickname', 'Al');
    expect(syncEntityReferences(html, [after], [{ ...before, nickname: 'Al' }])).toBe(html);
  });

  it('keeps the author’s capitals but applies a change of case to the name', () => {
    expect(syncEntityReferences(ref('last-name', 'MENDOZA'), [after], [before])).toBe(ref('last-name', 'MENDOZA'));
    const cased = { ...after, lastName: 'MenDoza' };
    expect(syncEntityReferences(ref('last-name', 'Mendoza'), [cased], [after])).toBe(ref('last-name', 'MenDoza'));
  });

  it('leaves other entities, plain text and notes untouched', () => {
    const html = `<p>Alanzo&nbsp;${ref('first-name', 'Alanzo', 'e2')}<span class="note-indicator" data-note-id="n">Alanzo</span></p>`;
    expect(syncEntityReferences(html, [after], [before])).toBe(html);
  });

  it('handles formatting inside a reference and escapes the new name', () => {
    expect(syncEntityReferences(ref('first-name', '<em>Alanzo</em>'), [after])).toBe(ref('first-name', '<em>Alonzo</em>'));
    const place: NamedEntity = { id: 'e1', type: 'PLACE', name: 'Salt & Sons' };
    const html = syncEntityReferences(ref('full-name', 'Salt'), [place]);
    expect(html).toBe(ref('full-name', 'Salt &amp; Sons'));
    expect(syncEntityReferences(html, [place])).toBe(html);
  });
});

describe('renamedNameParts', () => {
  it('follows the new name', () => {
    expect(renamedNameParts('Alanzo Mendoza', { name: 'Alonzo Mendez', firstName: 'Alanzo', lastName: 'Mendoza' }))
      .toEqual({ firstName: 'Alonzo', lastName: 'Mendez' });
  });
  it('keeps a part the author set themselves', () => {
    expect(renamedNameParts('Alanzo Mendoza', { name: 'Alonzo Mendoza', firstName: 'Lonnie', lastName: 'Mendoza' }))
      .toEqual({ firstName: 'Lonnie', lastName: 'Mendoza' });
  });
  it('splits a first-time name', () => {
    expect(renamedNameParts('', { name: 'Mary Ann Lee' })).toEqual({ firstName: 'Mary Ann', lastName: 'Lee' });
  });
});
