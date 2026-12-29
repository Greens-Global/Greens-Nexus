import { describe, it, expect } from 'vitest';
import { missingParts, newFixedWords } from './letterParts';

const t = (text) => ({ type: 'text', text });
const v = (token) => ({ type: 'mergeField', attrs: { token } });
const letter = (...content) => ({ pages: [{ id: 'p', json: { type: 'doc', content: [{ type: 'paragraph', content }] } }] });
const parts = [{ label: 'name', tokens: ['full_name', 'first_name'] }, { label: 'pay', tokens: ['salary', 'pay_change_line'] }];

describe('letterParts', () => {
  it('names a part once none of its variables is left - as a chip or typed as {{code}}', () => {
    expect(missingParts(parts, letter(t('Dear '), v('first_name'), t(', '), v('salary')))).toEqual([]);
    expect(missingParts(parts, letter(t('Dear {{ full_name }}, your new pay is $45.00')))).toEqual(['pay']);
    expect(missingParts([], letter(t('Hello')))).toEqual([]);
  });

  it('asks about amounts, percents and dates typed since it opened, never the ones already there', () => {
    const before = letter(t('A bonus of $250.00.'));
    const after = letter(t('A bonus of $250.00. You get a 5% raise, 21 dollars an hour or $1,500, on 01/05/2027 or Jan 5, 2027, next pay period. Room 12, 90 days, 9:00 AM.'));
    expect(newFixedWords(before, after)).toEqual(['5%', '21 dollars', '$1,500', '01/05/2027', 'Jan 5, 2027', 'next pay period']);
    expect(newFixedWords(before, before)).toEqual([]);
  });
});
