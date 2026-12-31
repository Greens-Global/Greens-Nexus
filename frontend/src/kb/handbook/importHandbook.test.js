import { describe, it, expect } from 'vitest';
import { handbookLook, pageLines, pagesToDoc, readHandbookFile, readingOrder } from './importHandbook';

const t = (text, ...marks) => ({ type: 'text', text, ...(marks.length && { marks }) });
const size = (pt) => ({ type: 'textStyle', attrs: { fontSize: `${pt}pt`, color: '#c00', fontFamily: 'Comic Sans MS' } });
const bold = { type: 'bold' };
const p = (...content) => ({ type: 'paragraph', attrs: { textAlign: 'justify', lineHeight: 2 }, content });
const h = (level, text) => ({ type: 'heading', attrs: { level }, content: [t(text)] });
const doc = (...content) => ({ type: 'doc', content });
const heads = (d) => d.content.filter((b) => b.type === 'heading').map((b) => [b.attrs.level, b.content[0].text]);

describe('a Word file takes the look of the handbook', () => {
  it('keeps the structure, bold and links, and leaves its fonts, colors and spacing behind', () => {
    const link = { type: 'link', attrs: { href: 'https://example.com', class: 'x' } };
    const out = handbookLook(doc({ ...h(1, 'Badges'), attrs: { level: 1, textAlign: 'center' } },
      p(t('Wear it ', size(11)), t('always', size(18), bold), t(' here', link)),
      { type: 'docTextbox', attrs: { x: 4 }, content: [p(t('In a box'))] },
      { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan: 2, backgroundColor: '#eee' }, content: [p(t('Cell'))] }] }] }));
    expect(out.content).toEqual([h(1, 'Badges'),
      { type: 'paragraph', content: [t('Wear it '), t('always', bold), t(' here', { type: 'link', attrs: { href: 'https://example.com' } })] },
      { type: 'paragraph', content: [t('In a box')] },
      { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan: 2 }, content: [{ type: 'paragraph', content: [t('Cell')] }] }] }] }]);
  });
  it('closes up heading levels, and drops the contents list and title the page has already', () => {
    const out = handbookLook(doc(h(2, 'Employee Handbook'), p(t('Badges ........ 4')), h(2, 'Badges'), h(4, 'Lost Badges'), p(t('Tell us.'))));
    expect(heads(out)).toEqual([[1, 'Badges'], [2, 'Lost Badges']]);
    expect(out.content).toHaveLength(3);
  });
  it('finds the headings of a file that only made them large or bold', () => {
    const text = (s) => p(t(s, size(10)));
    const out = handbookLook(doc(
      p(t('SECTION 1: AT WORK', size(14), bold)), text('This text is long enough to be the text of the document.'),
      p(t('Badges', size(12))), text('Wear it.'), p(t('Parking', size(12))), text('Park here.'), p(t('Visitors', size(12))),
      p(t('Lost', size(10), bold)), text('Tell us.'), p(t('This bold line is a sentence.', size(10), bold)),
      p(t('SECTION 2: TIME OFF', size(14), bold)), text('Ask first.')));
    expect(heads(out)).toEqual([[1, 'SECTION 1: AT WORK'], [2, 'Badges'], [2, 'Parking'], [2, 'Visitors'], [3, 'Lost'], [1, 'SECTION 2: TIME OFF']]);
  });
  it('makes a list of typed bullets', () => {
    const out = handbookLook(doc(p(t('\u2022 One')), p(t('\u2022 '), t('Two', bold)), p(t('After'))));
    expect(out.content[0].type).toBe('bulletList');
    expect(out.content[0].content.map((li) => li.content[0].content)).toEqual([[t('One')], [t('Two', bold)]]);
    expect(out.content[1].content).toEqual([t('After')]);
  });
});

describe('a PDF', () => {
  const it_ = (str, x, y, width = 230, font = 'f1', height = 10) => ({ str, width, height, fontName: font, transform: [1, 0, 0, height, x, y] });
  const words = (d) => d.content.map((b) => JSON.stringify(b).match(/"text":"[^"]*"/g).map((m) => m.slice(8, -1)).join(''));

  it('is read down one column, then the other, with a line across the page in its place', () => {
    const rows = [0, 1, 2, 3, 4, 5];
    const items = [it_('Across the whole page', 40, 700, 520), ...rows.flatMap((n) => [it_(`left ${n}`, 40, 680 - n * 12), it_(`right ${n}`, 320, 680 - n * 12)])];
    expect(readingOrder(pageLines(items), 612).map((l) => l.cells[0].runs[0].text)).toEqual(['Across the whole page', ...rows.map((n) => `left ${n}`), ...rows.map((n) => `right ${n}`)]);
  });
  it('joins the lines of a paragraph, also over a page, and leaves out page headers and numbers', () => {
    const page = (n, ...items) => ({ width: 612, lines: pageLines([it_(`Handbook - Page ${n}`, 40, 30, 90), ...items]) });
    const d = pagesToDoc([
      page(1, it_('Badges', 40, 700, 60, 'f2', 14), it_('You wear your badge at the', 40, 676), it_('office, and it goes', 40, 664)),
      page(2, it_('back when you leave.', 40, 700, 90), it_('\u2022 One item that is', 40, 670), it_('two lines long', 54, 658, 80), it_('\u2022 Two', 40, 646, 30)),
      page(3, it_('Ask us.', 40, 700, 40)),
    ], { f1: 'Arial', f2: 'Arial-Bold' });
    expect(words(d)).toEqual(['Badges', 'You wear your badge at the office, and it goes back when you leave.', '\u2022 One item that is two lines long', '\u2022 Two', 'Ask us.']);
    expect(d.content[0].content[0].marks).toContainEqual({ type: 'bold' });
  });
});

describe('the file picked', () => {
  const file = (name, body) => ({ name, size: body.length, text: async () => body });
  it('refuses a file that is no handbook, in words', async () => {
    await expect(readHandbookFile(file('a.json', '{}'))).rejects.toThrow('not a handbook file');
    await expect(readHandbookFile(file('a.xlsx', 'x'))).rejects.toThrow('Word (.docx) or PDF');
    await expect(readHandbookFile({ name: 'a.pdf', size: 16 * 1024 * 1024 })).rejects.toThrow('15 MB');
  });
  it('takes the prepared file as it is', async () => {
    const blocks = doc(p(t('Kept', size(12))));
    expect((await readHandbookFile(file('a.json', JSON.stringify({ title: 'T', summary: 'S', blocks })))).blocks).toEqual(blocks);
  });
});
