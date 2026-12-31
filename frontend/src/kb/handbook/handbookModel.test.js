import { describe, it, expect } from 'vitest';
import { handbookSections, searchRows, snippet } from './handbookModel';

const h = (level, text) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const p = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

describe('handbookSections', () => {
  it('groups sections, policies and small headings, and splits off the fine print', () => {
    const { sections, foot } = handbookSections({ content: [
      h(1, 'Introduction'), p('Hello'),
      h(1, 'Section 1: Benefits'), h(2, 'Vacation'), h(3, 'Accrual'), p('You earn it.'), { type: 'horizontalRule' }, p('Still vacation.'),
      h(1, 'Acknowledgment'), p('I have read it.'), { type: 'horizontalRule' }, p('All rights reserved.'),
    ] });
    expect(sections.map((s) => [s.label, s.title, s.lead.length, s.policies.length])).toEqual([['', 'Introduction', 1, 0], ['Section 1', 'Benefits', 0, 1], ['', 'Acknowledgment', 1, 0]]);
    expect(sections[1].policies[0].blocks).toHaveLength(4);   // the small heading, the text, a divider in the middle, the text after it
    expect(foot).toEqual([p('All rights reserved.')]);
  });

  it('gives every heading its own link, repeated names and odd documents included', () => {
    const { sections } = handbookSections({ content: [p('Before any heading'), h(1, 'Leave'), h(2, 'Leave'), h(2, 'Sign'), h(1, 'Leave'), h(2, ''), h(1, '???')] });
    const ids = sections.flatMap((s) => [s.id, ...s.policies.map((x) => x.id)]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain('sign');   // that link is the place to sign
    expect(sections[0].title).toBe('Introduction');
    expect(handbookSections(null)).toEqual({ sections: [], foot: [] });
  });
});

describe('searchRows', () => {
  const rows = [
    { title: 'Vacation Pay', section: 'Benefits', text: '' },
    { title: 'Vacation Pay', section: 'Benefits', text: 'You earn vacation each week.' },
    { title: 'Meal Periods', section: 'Hours', text: 'A meal period is thirty minutes.' },
  ];
  it('needs every word, knows everyday words and lists a policy once', () => {
    expect(searchRows(rows, 'PTO').map((r) => r.title)).toEqual(['Vacation Pay']);
    expect(searchRows(rows, 'lunch').map((r) => r.title)).toEqual(['Meal Periods']);
    expect(searchRows(rows, 'thirty minutes')).toHaveLength(1);
    expect(searchRows(rows, 'zebra')).toEqual([]);
    expect(searchRows(rows, 'a of the')).toEqual([]);
  });
  it('cuts a long text around the word', () => {
    expect(snippet(`${'one two '.repeat(30)}vacation ${'three four '.repeat(30)}`, ['vacation'])).toMatch(/^\.\.\. .*vacation.* \.\.\.$/);
  });
});
