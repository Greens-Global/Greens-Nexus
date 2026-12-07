// A facility's way out of Operations (One Place, merge 3): the words, the
// Needs Attention rows and the line itself.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import FacilityPlaceLine from './FacilityPlaceLine.jsx';
import { hasPlace, mergeAttention, onSiteWords, placeAttention, taskWords, ticketWords } from './facilityPlaces.js';
import { takePendingOpen, __clearPendingOpen } from '../lib/pendingOpen';

vi.mock('../asset/components/maintenance/ticketMounts.jsx', () => ({
  PropertyTicketComposer: ({ property }) => <div role="dialog">New ticket for {property.name}</div>,
}));

const PLACE = {
  facilityId: 'fac_TEM',
  property: { id: 'tem', name: 'Greens Storage Temecula' },
  tickets: { open: 3, unassigned: 2, urgent: 1 },
  jobs: { open: 1, items: [{ id: 'j1', name: 'Roof Replacement' }] },
  tasks: { projectId: 'p1', projectName: 'Temecula', open: 5, overdue: 1, items: [] },
  onSite: { here: 2, scheduled: 3, people: [{ name: 'Ana Ruiz' }, { name: 'Bo Chen' }] },
};

function navigations() {
  const seen = [];
  const on = (e) => seen.push(e.detail);
  window.addEventListener('nexus:navigate', on);
  return { seen, off: () => window.removeEventListener('nexus:navigate', on) };
}

afterEach(() => { cleanup(); __clearPendingOpen(); });

describe('the words', () => {
  it('counts tickets and says what stands out', () => {
    expect(ticketWords({ open: 3, unassigned: 2, urgent: 1 })).toEqual({ text: '3 open tickets', flag: '1 urgent, 2 not assigned' });
    expect(ticketWords({ open: 1, unassigned: 0, urgent: 0 })).toEqual({ text: '1 open ticket', flag: '' });
    expect(ticketWords({ open: 0, unassigned: 0, urgent: 0 }).text).toBe('');
  });
  it('counts tasks and the overdue ones', () => {
    expect(taskWords({ open: 5, overdue: 1 })).toEqual({ text: '5 open tasks', flag: '1 overdue' });
    expect(taskWords(null)).toEqual({ text: '', flag: '' });
  });
  it('says who is on site in a few words', () => {
    expect(onSiteWords({ here: 2, scheduled: 3 })).toBe('2 on site now');
    expect(onSiteWords({ here: 0, scheduled: 3 })).toBe('3 scheduled today');
    expect(onSiteWords({ here: 0, scheduled: 0 })).toBe('Nobody on site today');
    expect(onSiteWords(null)).toBe('');
  });
  it('knows a facility with nowhere to go', () => {
    expect(hasPlace({ facilityId: 'f', property: null, tickets: null, jobs: { open: 0, items: [] }, tasks: null, onSite: null })).toBe(false);
    expect(hasPlace(PLACE)).toBe(true);
    expect(hasPlace(undefined)).toBe(false);
  });
});

describe('placeAttention', () => {
  const FAC = [{ id: 'fac_TEM', shortName: 'Temecula', tasks: { overdue: 0 } }, { id: 'fac_ELS', shortName: 'Elsewhere', tasks: { overdue: 4 } }];

  it('lists an urgent ticket, unassigned tickets and overdue tasks', () => {
    const rows = placeAttention(FAC, { fac_TEM: PLACE });
    expect(rows.map((r) => [r.facility, r.text])).toEqual([
      ['Temecula', '1 urgent ticket open'],
      ['Temecula', '2 tickets are not assigned'],
      ['Temecula', '1 overdue task in Nexus'],
    ]);
  });

  it('does not say overdue tasks twice when Cubby already counts them', () => {
    const rows = placeAttention(FAC, { fac_ELS: { ...PLACE, facilityId: 'fac_ELS', tickets: { open: 0, unassigned: 0, urgent: 0 } } });
    expect(rows).toEqual([]);
  });

  it('says nothing about tickets when the property is not this person\'s to open', () => {
    expect(placeAttention(FAC, { fac_TEM: { ...PLACE, property: null, tickets: null, tasks: null } })).toEqual([]);
  });

  it('sorts into the dashboard\'s own order and opens the property\'s tickets', () => {
    const merged = mergeAttention([{ rank: 1, size: 10, facility: 'Temecula', text: 'past due' }, { rank: 5, size: 9, facility: 'Elsewhere', text: '9 overdue tasks' }],
      placeAttention(FAC, { fac_TEM: PLACE }));
    expect(merged.map((r) => r.text)).toEqual(['past due', '1 urgent ticket open', '2 tickets are not assigned', '9 overdue tasks', '1 overdue task in Nexus']);
    const nav = navigations();
    merged[1].open();
    nav.off();
    expect(nav.seen).toEqual([{ view: 'property-asset', sub: 'tickets:tem' }]);
  });
});

describe('FacilityPlaceLine', () => {
  it('says the whole way out in one line', () => {
    render(<FacilityPlaceLine place={PLACE} />);
    const text = screen.getByLabelText('This Place in Nexus').textContent;
    expect(text).toContain('Greens Storage Temecula');
    expect(text).toContain('Open Property');
    expect(text).toContain('3 open tickets, 1 urgent, 2 not assigned');
    expect(text).toContain('5 open tasks, 1 overdue');
    expect(text).toContain('Job Roof Replacement');
    expect(text).toContain('2 on site now');
    expect(text).toContain('Report a Problem');
  });

  it('every part opens the module that owns it', () => {
    const nav = navigations();
    render(<FacilityPlaceLine place={PLACE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Property' }));
    fireEvent.click(screen.getByRole('button', { name: '3 open tickets' }));
    fireEvent.click(screen.getByRole('button', { name: 'Roof Replacement' }));
    fireEvent.click(screen.getByRole('button', { name: '5 open tasks' }));
    nav.off();
    expect(nav.seen).toEqual([
      { view: 'property-asset', sub: 'a:tem:property' },
      { view: 'property-asset', sub: 'tickets:tem' },
      { view: 'ops', sub: 'project:j1' },
      { view: 'tasks', sub: 'tasks' },
    ]);
    expect(takePendingOpen('task-project')).toBe('p1');
  });

  it('Report a Problem opens the ticket form on the property', async () => {
    render(<FacilityPlaceLine place={PLACE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Report a Problem' }));
    expect((await screen.findByRole('dialog')).textContent).toBe('New ticket for Greens Storage Temecula');
  });

  it('draws only what this person may open', () => {
    render(<FacilityPlaceLine place={{ ...PLACE, property: null, tickets: null, onSite: null, jobs: { open: 0, items: [] } }} />);
    const text = screen.getByLabelText('This Place in Nexus').textContent;
    expect(text).toBe('5 open tasks, 1 overdue');
    expect(screen.queryByRole('button', { name: 'Open Property' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Report a Problem' })).toBeNull();
  });

  it('draws nothing for a facility with nowhere to go, or before the read answers', () => {
    expect(render(<FacilityPlaceLine place={undefined} />).container.innerHTML).toBe('');
    expect(render(<FacilityPlaceLine place={{ facilityId: 'f', property: null, tickets: null, jobs: null, tasks: null, onSite: null }} />).container.innerHTML).toBe('');
  });
});
