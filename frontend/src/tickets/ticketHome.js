// Where a ticket opens for THIS person: the Tickets desk is granted, Support
// is everybody's. The bell already routes this way
// (NotificationBell.ticketAwareView); a recording that ended on another
// screen, and a link to another ticket, did not - a person without the grant
// landed on Access Restricted with their form and clip nowhere to be seen.
import { useEffect } from 'react';
import { setPendingOpen } from '../lib/pendingOpen';

let home = 'tickets';
export const ticketHome = () => home;

/** Noted by the open ticket and the ticket form. Kept after they unmount: a
 *  recording ends after the person has walked away from them. */
export function useTicketHome({ can, myGrantedModules } = {}) {
  const view = can?.('administrator') || myGrantedModules?.has?.('tickets') ? 'tickets' : 'support';
  useEffect(() => { home = view; }, [view]);
}

/** Open a ticket from anywhere. The desk and Support listen for the event; on
 *  any other screen (Asset Management, the Site Map) nobody does, so go there. */
export function openTicketById(id) {
  const here = window.location.pathname.split('/')[1];
  if (here !== 'tickets' && here !== 'support') {
    setPendingOpen('ticket', id);
    window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: home } }));
  }
  window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } }));
}
