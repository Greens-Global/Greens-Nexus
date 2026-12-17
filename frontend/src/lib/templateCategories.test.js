import { describe, it, expect } from 'vitest';
import { TEMPLATE_CATEGORIES, categoriesOf, categoryFromName } from './templateCategories';

describe('categories HR adds (12/17/2026)', () => {
  it('lists the built-ins, then each added one once, A to Z', () => {
    const cats = categoriesOf([{ category: 'hr' }, { category: 'Safety' }, { category: 'Onboarding' }, { category: 'Safety' }]);
    expect(cats.slice(0, TEMPLATE_CATEGORIES.length)).toEqual(TEMPLATE_CATEGORIES);
    expect(cats.slice(TEMPLATE_CATEGORIES.length)).toEqual([['Onboarding', 'Onboarding'], ['Safety', 'Safety']]);
  });

  it('reads a typed name as the server stores it', () => {
    const known = categoriesOf([{ category: 'Onboarding Forms' }]);
    expect(categoryFromName('  Legal ', known)).toBe('legal');
    expect(categoryFromName('job description', known)).toBe('job_description');
    expect(categoryFromName('onboarding   forms', known)).toBe('Onboarding Forms');
    expect(categoryFromName('Safety  Papers', known)).toBe('Safety Papers');
  });
});
