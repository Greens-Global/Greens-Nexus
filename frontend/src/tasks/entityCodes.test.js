import { describe, it, expect } from 'vitest';
import { entityKey, matchEntityCodes, cleanCode, searchOptions, hasCodes, entityByCode } from './entityCodes';

const ENTITIES = [
  { code: '12000', name: 'Greens Global, Inc.', parent_code: null },
  { code: '56000', name: 'MCD Service, Inc.', parent_code: null },
  { code: '57000', name: 'Oversite Management, LLC', parent_code: null },
  { code: '79000', name: 'Oversite Inv2, LLC.', parent_code: null },
  { code: '12100', name: 'Greens Global', parent_code: '12000' },
  { code: '19000', name: 'Verdant Corporation Pvt. Ltd.', parent_code: null },
];

describe('entityKey', () => {
  it('ignores punctuation, case and company-kind words', () => {
    expect(entityKey('Greens Global, Inc.')).toBe('greensglobal');
    expect(entityKey('Oversite Inv 2, LLC.')).toBe(entityKey('Oversite Inv2 LLC'));
    expect(entityKey('Neil & Archana')).toBe('neilandarchana');
  });
});

describe('matchEntityCodes', () => {
  it('matches a name to its one top-level entity, never guessing', () => {
    const opts = [{ id: 'a', label: 'Greens Global Inc.' }, { id: 'b', label: 'MCD Service Inc.' }, { id: 'c', label: 'Greens Mammoth' }];
    const found = matchEntityCodes(opts, ENTITIES);
    expect(found.a.code).toBe('12000');   // the top-level entity outranks its sub-entity of the same name
    expect(found.b.code).toBe('56000');
    expect(found.c).toBeUndefined();
  });
  it('leaves a name two entities share unmatched', () => {
    const two = [...ENTITIES, { code: '99000', name: 'MCD Service LLC', parent_code: null }];
    expect(matchEntityCodes([{ id: 'b', label: 'MCD Service' }], two).b).toBeUndefined();
  });
});

describe('cleanCode and entityByCode', () => {
  it('keeps digits with an optional sub-part only', () => {
    expect(cleanCode(' 56000 ')).toBe('56000');
    expect(cleanCode('12000-1')).toBe('12000-1');
    expect(cleanCode('56a')).toBe('');
  });
  it('finds the entity with exactly that number', () => {
    expect(entityByCode(ENTITIES, '19000').name).toBe('Verdant Corporation Pvt. Ltd.');
    expect(entityByCode(ENTITIES, '1900')).toBeNull();
    expect(entityByCode(ENTITIES, '')).toBeNull();
  });
});

describe('searchOptions', () => {
  const opts = [
    { key: 'g', label: 'Greens Global Inc.', code: '12000' },
    { key: 'm', label: 'MCD Service Inc.', code: '56000' },
    { key: 'o', label: 'Oversite Management', code: '57000' },
    { key: 'x', label: 'Greens Mammoth' },
  ];
  it('finds an entity by the start of its number', () => {
    expect(searchOptions(opts, '56').map((o) => o.key)).toEqual(['m']);
    expect(searchOptions(opts, '5').map((o) => o.key)).toEqual(['m', 'o']);
  });
  it('puts the exact number first', () => {
    const list = [{ key: 'a', label: 'A', code: '560001' }, { key: 'b', label: 'B', code: '56000' }];
    expect(searchOptions(list, '56000')[0].key).toBe('b');
  });
  it('still finds names by words', () => {
    expect(searchOptions(opts, 'greens').map((o) => o.key)).toEqual(['g', 'x']);
  });
  it('hasCodes says whether a field carries numbers', () => {
    expect(hasCodes({ options: opts })).toBe(true);
    expect(hasCodes({ options: ['A', 'B'] })).toBe(false);
  });
});
