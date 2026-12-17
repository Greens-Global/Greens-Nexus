import { describe, it, expect } from 'vitest';
import { mayEditPortfolio } from './portfolioAccess';

// Edit Portfolio is the owner's and a Manager's (Neil, 12/16/2026).
describe('mayEditPortfolio', () => {
  const pf = { id: 'p1', name: 'Storage Sites', ownerId: 'Dana@greens.test' };

  it('lets the owner in, whatever the letter case', () => {
    expect(mayEditPortfolio(pf, 'dana@greens.test', false)).toBe(true);
  });

  it('lets a Manager in on anyone\'s portfolio', () => {
    expect(mayEditPortfolio(pf, 'lee@greens.test', true)).toBe(true);
  });

  it('with nobody named, lets in whoever made it, as the server does', () => {
    const unnamed = { ...pf, ownerId: '', createdBy: 'Dana@greens.test' };
    expect(mayEditPortfolio(unnamed, 'dana@greens.test', false)).toBe(true);
    expect(mayEditPortfolio(unnamed, 'lee@greens.test', false)).toBe(false);
    // A named owner wins over the maker.
    expect(mayEditPortfolio({ ...pf, createdBy: 'lee@greens.test' }, 'lee@greens.test', false)).toBe(false);
  });

  it('keeps everyone else out', () => {
    expect(mayEditPortfolio(pf, 'lee@greens.test', false)).toBe(false);
    expect(mayEditPortfolio({ ...pf, ownerId: '' }, '', false)).toBe(false);
    expect(mayEditPortfolio(null, 'lee@greens.test', false)).toBe(false);
  });
});
