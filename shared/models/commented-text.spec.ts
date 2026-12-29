import {
  annotateCommentedText, commentedOutGuidanceFor, COMMENTED_OUT_GUIDANCE, dropLabelledComments, stripCommentedText,
} from './commented-text';

const c = (text: string) => `<del class="commented-out">${text}</del>`;

describe('stripCommentedText', () => {
  it('returns HTML without comments unchanged', () => {
    const html = '<p>One  two</p><p><del>struck</del></p>';
    expect(stripCommentedText(html)).toBe(html);
    expect(stripCommentedText(undefined)).toBe('');
  });

  it('removes a passage from the middle of a paragraph without doubling the space', () => {
    expect(stripCommentedText(`<p>She ran ${c('very fast')} home.</p>`)).toBe('<p>She ran home.</p>');
    expect(stripCommentedText(`<p>She ran&nbsp;${c('fast')} home.</p>`)).toBe('<p>She ran&nbsp;home.</p>');
    expect(stripCommentedText(`<p>${c('Then')} she ran.</p>`)).toBe('<p>she ran.</p>');
  });

  it('keeps the space on each side of a gap between different paragraphs', () => {
    expect(stripCommentedText(`<p>One ${c('x')}</p><p> two</p>`)).toBe('<p>One </p><p> two</p>');
  });

  it('removes markup inside the comment and leaves markup around it balanced', () => {
    const html = `<p><b>Bold ${c('gone')}</b>${c(' <span class="entity-reference" data-id="1">Mark</span> too')} stays</p>`;
    expect(stripCommentedText(html)).toBe('<p><b>Bold </b>stays</p>');
  });

  it('copes with nested comments and leaves an ordinary <del> alone', () => {
    expect(stripCommentedText(`<p>a ${c(`b ${c('c')} d`)} e</p>`)).toBe('<p>a e</p>');
    expect(stripCommentedText(`<p><del>old</del> ${c('x')} new</p>`)).toBe('<p><del>old</del> new</p>');
  });
});

describe('annotateCommentedText', () => {
  it('labels each passage once, even across inline markup', () => {
    expect(annotateCommentedText(`<p>He ${c('hid')}<i>${c(' away')}</i> left.</p>`).replace(/<[^>]+>/g, ''))
      .toBe('He {{COMMENTED OUT: hid away}} left.');
  });

  it('round-trips through dropLabelledComments', () => {
    const text = annotateCommentedText(`He ${c('hid and')} left.`);
    expect(dropLabelledComments(text)).toBe('He left.');
  });

  it('only calls for guidance when something is commented out', () => {
    expect(commentedOutGuidanceFor(annotateCommentedText('<p>plain</p>'))).toBe('');
    expect(commentedOutGuidanceFor(annotateCommentedText(c('x')))).toBe(COMMENTED_OUT_GUIDANCE);
  });
});
