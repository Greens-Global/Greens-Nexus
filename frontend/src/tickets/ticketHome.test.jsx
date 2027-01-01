import { describe, it, expect, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { openTicketById, ticketHome, useTicketHome } from './ticketHome';
import { takePendingOpen } from '../lib/pendingOpen';

// A link to another ticket did nothing when the ticket was opened from Asset
// Management or the Site Map: nobody there hears nexus:open-ticket.

const heard = (path) => {
  window.history.replaceState({}, '', path);
  const got = [];
  const on = (e) => got.push([e.type, e.detail.view || e.detail.ticketId]);
  for (const t of ['nexus:navigate', 'nexus:open-ticket']) window.addEventListener(t, on);
  openTicketById('t9');
  for (const t of ['nexus:navigate', 'nexus:open-ticket']) window.removeEventListener(t, on);
  return got;
};
afterEach(() => { cleanup(); takePendingOpen('ticket'); window.history.replaceState({}, '', '/'); });

describe('openTicketById', () => {
  it('opens in place on the desk and in Support', () => {
    expect(heard('/support')).toEqual([['nexus:open-ticket', 't9']]);
    expect(heard('/tickets/list')).toEqual([['nexus:open-ticket', 't9']]);
    expect(takePendingOpen('ticket')).toBeNull();
  });
  it('goes to the ticket screen this person has from anywhere else', () => {
    renderHook(() => useTicketHome({ can: () => false, myGrantedModules: new Set() }));
    expect(ticketHome()).toBe('support');
    expect(heard('/property-asset')).toEqual([['nexus:navigate', 'support'], ['nexus:open-ticket', 't9']]);
    expect(takePendingOpen('ticket')).toBe('t9');
    renderHook(() => useTicketHome({ can: () => false, myGrantedModules: new Set(['tickets']) }));
    expect(ticketHome()).toBe('tickets');
  });
});
