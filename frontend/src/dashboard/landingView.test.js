// Where the Dashboard opens (code review, 01/01/2027): "Make Home My Default"
// has to last past a reload, and nobody lands on another department's board.
import { describe, it, expect } from 'vitest';
import { landingView } from './useDashboards';
import { toSignNow } from './signatures';

const own = (id, isDefault = false) => ({ id, scope: 'personal', isDefault });
const dept = (id, department) => ({ id, scope: 'department', department, isDefault: false });

describe('landingView', () => {
  it('opens the personal default', () => {
    expect(landingView([own('a'), own('b', true), dept('d', 'Operations')], 'Operations').id).toBe('b');
  });
  it('opens Home when the person has views and none is the default', () => {
    expect(landingView([own('a'), own('b'), dept('d', 'Operations')], 'Operations')).toBe(null);
  });
  it('starts someone with no view of their own on their own department\'s, never another\'s', () => {
    const all = [dept('ops', 'Operations'), dept('acc', 'Accounting')];
    expect(landingView(all, 'Accounting').id).toBe('acc');
    expect(landingView(all, 'Marketing')).toBe(null);
    expect(landingView([dept('x', '')], '')).toBe(null);
    expect(landingView()).toBe(null);
  });
});

describe('toSignNow', () => {
  it('leaves out a document still with an earlier signer', () => {
    expect(toSignNow([{ partyId: 1, myTurn: true }, { partyId: 2, myTurn: false }]).map((s) => s.partyId)).toEqual([1]);
    expect(toSignNow(null)).toEqual([]);
  });
});
