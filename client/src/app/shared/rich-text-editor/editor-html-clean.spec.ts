import { cleanEditorHtml } from './editor-html-clean';

describe('cleanEditorHtml', () => {
  it('returns clean HTML unchanged', () => {
    const html = '<p>Plain <span class="entity-reference" data-id="e1">Hector</span> text.</p>';
    expect(cleanEditorHtml(html)).toBe(html);
  });

  it('unwraps find-in-page highlights, including the active match', () => {
    const html = '<p>just <mark data-search-match="">blue</mark>-collar and <mark data-search-match="" class="search-match-active">Blue</mark> sky</p>';
    expect(cleanEditorHtml(html)).toBe('<p>just blue-collar and Blue sky</p>');
  });

  it('unwraps a search highlight nested inside a note without touching the note', () => {
    const html = '<p><span class="note-indicator" data-note-id="n1"> <mark data-search-match="" class="search-match-active">blue</mark> sun</span></p>';
    expect(cleanEditorHtml(html)).toBe('<p><span class="note-indicator" data-note-id="n1"> blue sun</span></p>');
  });

  it('unwraps grammar marks and font wrappers, and removes AI insertion markers', () => {
    const html = '<p><mark class="grammar-error" data-grammar-suggestion="x">teh</mark> <font color="red">cat</font><span class="ai-insertion-marker"></span></p>';
    expect(cleanEditorHtml(html)).toBe('<p>teh cat</p>');
  });

  it('merges the text left split by unwrapping', () => {
    const d = document.createElement('div');
    d.innerHTML = cleanEditorHtml('<p>a<mark data-search-match="">b</mark>c</p>');
    expect(d.querySelector('p')!.childNodes.length).toBe(1);
  });

  it('removes a highlight color the browser copied onto typed text', () => {
    const html = '<div>All these <span style="background-color: color(srgb 1 0.839216 0 / 0.45);">impressions </span>were</div>';
    expect(cleanEditorHtml(html)).toBe('<div>All these impressions were</div>');
  });

  it('keeps the rest of an element whose background is removed', () => {
    const html = '<p><span class="entity-reference" data-id="e1" style="background-color: red; font-style: italic;">Hector</span></p>';
    expect(cleanEditorHtml(html)).toBe('<p><span class="entity-reference" data-id="e1" style="font-style: italic;">Hector</span></p>');
  });

  it('leaves the word "background" in the prose alone', () => {
    const html = '<p>A <span class="note-indicator" data-note-id="n1">background</span> hum</p>';
    expect(cleanEditorHtml(html)).toBe(html);
  });

  it('leaves other marks alone', () => {
    const html = '<p><mark class="quill-review-highlight">kept</mark></p>';
    expect(cleanEditorHtml(html)).toBe(html);
  });

  it('removes full-book page spacers and re-joins the text they split', () => {
    const html = '<p>The end of one page <span data-page-spacer="" contenteditable="false" class="page-spacer" style="height: 168px"></span>and the next.</p>';
    expect(cleanEditorHtml(html)).toBe('<p>The end of one page and the next.</p>');
  });
});
