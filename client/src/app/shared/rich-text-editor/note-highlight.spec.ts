import { noteSpans } from './note-highlight';

describe('noteSpans', () => {
  const root = document.createElement('div');
  root.innerHTML = '<p><span data-note-id="a">one</span> <span data-note-id="b">two</span></p><p><span data-note-id="a">three</span></p>';

  it('finds every piece of a note split by editing', () => {
    expect(noteSpans(root, 'a').map(e => e.textContent)).toEqual(['one', 'three']);
  });

  it('finds nothing for a note with no text', () => {
    expect(noteSpans(root, 'general')).toEqual([]);
  });
});
