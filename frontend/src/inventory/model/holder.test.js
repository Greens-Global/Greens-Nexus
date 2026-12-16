import { describe, it, expect } from 'vitest';
import { holderKeyOf } from './holder';

// The Person filter on Inventory (Neil, 12/16/2026) reads who has an item the
// way Who Has What does: the permanent holder first, else a live checkout.
describe('holderKeyOf', () => {
  const live = new Map([['b', { itemId: 'b', requestedByEmail: 'Tom.Becker@x.com', requestedBy: 'Tom Becker' }]]);
  it('is the permanent holder, by email', () => {
    expect(holderKeyOf({ id: 'a', assignedToEmail: 'Maya.Ortiz@x.com' }, live)).toBe('maya.ortiz@x.com');
  });
  it('falls back to a stored name when there is no email', () => {
    expect(holderKeyOf({ id: 'a', assignedToName: 'Maya Ortiz' }, live)).toBe('name:maya ortiz');
  });
  it('is the borrower of a live checkout', () => {
    expect(holderKeyOf({ id: 'b' }, live)).toBe('tom.becker@x.com');
  });
  it('is nobody when the item is with no one', () => {
    expect(holderKeyOf({ id: 'c' }, live)).toBe('');
  });
});
