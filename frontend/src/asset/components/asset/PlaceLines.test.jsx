// The property page's place lines (One Place, merge 2): a section the server
// left null is not drawn, a state is words in its own line, and every line
// opens the module that owns it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ConnectedTo, MarketingLines, OnSiteLines, OpenOperations, OperationsLines, PlaceTasks, UnderwritingLines } from './PlaceLines.jsx';

const CONNECTED = {
  company: { id: 'co', name: 'Greens Storage, LLC' },
  entity: { code: '61000', own: true },
  facility: { id: 'fac_TEM', name: 'Greens Storage Temecula', confirmed: true },
  workSites: [{ id: 'ws-1', name: 'Temecula Office' }],
  deals: [{ id: 'd1', name: 'Greens Temecula' }],
};

function navigations() {
  const seen = [];
  const on = (e) => seen.push(e.detail);
  window.addEventListener('nexus:navigate', on);
  return { seen, off: () => window.removeEventListener('nexus:navigate', on) };
}

afterEach(() => { cleanup(); localStorage.clear(); });

describe('ConnectedTo', () => {
  it('names the facility, the ledger entity, the work sites and the deal in one line', () => {
    render(<ConnectedTo connected={CONNECTED} mayOpenOperations />);
    const lineEl = screen.getByLabelText('Connected To');
    expect(lineEl.textContent).toContain('Connected to');
    expect(lineEl.textContent).toContain('Cubby facility Greens Storage Temecula');
    expect(lineEl.textContent).toContain('Ledger entity 61000');
    expect(lineEl.textContent).toContain('Work site Temecula Office');
    expect(lineEl.textContent).toContain('Deal Greens Temecula');
    expect(lineEl.textContent).not.toContain('matched by name');
  });

  it('opens Operations on that facility', () => {
    const nav = navigations();
    render(<ConnectedTo connected={CONNECTED} mayOpenOperations />);
    fireEvent.click(screen.getByRole('button', { name: 'Greens Storage Temecula' }));
    nav.off();
    expect(localStorage.getItem('nexus.ops.facility')).toBe('fac_TEM');
    expect(nav.seen).toEqual([{ view: 'operations' }]);
  });

  it('names the facility as plain words for someone Operations does not let in', () => {
    render(<ConnectedTo connected={{ ...CONNECTED, deals: null }} />);
    expect(screen.queryByRole('button', { name: 'Greens Storage Temecula' })).toBeNull();
    expect(screen.getByLabelText('Connected To').textContent).not.toContain('Deal');
  });

  it('says when the facility is only matched by name, and when the entity is the lead property\'s', () => {
    render(<ConnectedTo connected={{ ...CONNECTED, facility: { ...CONNECTED.facility, confirmed: false }, entity: { code: '61000', own: false } }} />);
    const text = screen.getByLabelText('Connected To').textContent;
    expect(text).toContain('(matched by name)');
    expect(text).toContain("(its lead property's)");
  });

  it('draws nothing for a property connected to nothing', () => {
    const { container } = render(<ConnectedTo connected={{ company: CONNECTED.company, entity: null, facility: null, workSites: [], deals: [] }} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('OperationsLines', () => {
  const OPS = { facilityId: 'fac_TEM', name: 'Greens Storage Temecula', asOf: '2026-12-04', unitsTotal: 480, unitsRented: 412, unitsVacant: 60, unitsUnavailable: 8, pastDueTenants: 9, occupancyPct: 86 };

  it('says the units in sentences, the past-due count in its own line', () => {
    render(<OperationsLines operations={OPS} />);
    expect(screen.getByText('412 of 480 units rented (86%)')).toBeTruthy();
    expect(screen.getByText('60 vacant, 8 unavailable')).toBeTruthy();
    expect(screen.getByText('9 tenants past due')).toBeTruthy();
    expect(screen.getByText('From Cubby, as of 12/04/2026')).toBeTruthy();
  });

  it('says so when Cubby has sent no figures yet', () => {
    render(<OperationsLines operations={{ ...OPS, unitsTotal: 0, asOf: '' }} />);
    expect(screen.getByText('No figures from Cubby yet for Greens Storage Temecula.')).toBeTruthy();
  });

  it('Open Operations opens it on the facility', () => {
    const nav = navigations();
    render(<OpenOperations operations={OPS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Operations' }));
    nav.off();
    expect(localStorage.getItem('nexus.ops.facility')).toBe('fac_TEM');
    expect(nav.seen).toEqual([{ view: 'operations' }]);
  });
});

describe('OnSiteLines', () => {
  it('lists who is here and who is scheduled, each with a state in words', () => {
    render(<OnSiteLines onSite={{ date: '2026-12-05', sites: ['Temecula Office'], here: 2, scheduled: 2, more: 3, people: [
      { email: 'a@x', name: 'Ana Ruiz', state: 'in', start: '08:00', end: '16:00' },
      { email: 'b@x', name: 'Bo Chen', state: 'break', start: '', end: '' },
      { email: 'c@x', name: 'Cy Diaz', state: 'scheduled', start: '12:00', end: '20:00' },
    ] }} />);
    expect(screen.getByText("2 here now - 2 on today's schedule")).toBeTruthy();
    expect(screen.getByText('Here now, scheduled 8:00 AM - 4:00 PM')).toBeTruthy();
    expect(screen.getByText('On break')).toBeTruthy();
    expect(screen.getByText('Scheduled 12:00 PM - 8:00 PM')).toBeTruthy();
    expect(screen.getByText('and 3 more')).toBeTruthy();
  });

  it('says so when nobody is there', () => {
    render(<OnSiteLines onSite={{ sites: ['Temecula Office', 'Gate House'], here: 0, scheduled: 0, more: 0, people: [] }} />);
    expect(screen.getByText('Nobody is clocked in or scheduled at Temecula Office and Gate House today.')).toBeTruthy();
  });
});

describe('PlaceTasks', () => {
  const TASKS = { projectId: 'p1', projectName: 'Temecula', open: 5, overdue: 2, items: [
    { id: 't1', title: 'Replace gate keypad', code: 'TEM-12', dueOn: '2020-01-01', overdue: true },
    { id: 't2', title: 'Walk the site', code: '', dueOn: '2099-12-08', overdue: false },
  ] };

  it('lists the tasks with their due words and counts the rest', () => {
    render(<PlaceTasks tasks={TASKS} />);
    expect(screen.getByText('Replace gate keypad')).toBeTruthy();
    expect(screen.getByText(/days overdue/)).toBeTruthy();
    expect(screen.getByText('Due 12/08/2099')).toBeTruthy();
    expect(screen.getByLabelText('Tasks at This Place').textContent).toContain('and 3 more open tasks in Temecula');
    expect(screen.getByText('2 overdue in all')).toBeTruthy();
  });

  it('opens the task in Tasks', () => {
    const opened = vi.fn();
    const on = (e) => { opened(e.detail.taskId); e.detail.handled = true; };
    window.addEventListener('nexus:open-task', on);
    render(<PlaceTasks tasks={TASKS} />);
    fireEvent.click(screen.getByText('Replace gate keypad'));
    window.removeEventListener('nexus:open-task', on);
    expect(opened).toHaveBeenCalledWith('t1');
  });

  it('draws nothing with no project, or none open', () => {
    expect(render(<PlaceTasks tasks={null} />).container.innerHTML).toBe('');
    expect(render(<PlaceTasks tasks={{ ...TASKS, open: 0, items: [] }} />).container.innerHTML).toBe('');
  });
});

describe('MarketingLines', () => {
  it('says the listing and the month of ads - red only when over budget', () => {
    render(<MarketingLines marketing={{ site: 'Temecula', listings: [{ title: 'Greens Storage Temecula', rating: 4.8, reviews: 212 }],
      ads: { campaigns: 1, month: '2026-12', spend: 1300, budget: 1200 } }} />);
    expect(screen.getByText('Google listing: 4.8 stars from 212 reviews')).toBeTruthy();
    const ads = screen.getByText('$1,300.00 of $1,200.00 spent in December - 1 campaign');
    expect(ads.style.color).not.toBe('');
  });

  it('never shows a sample: with nothing connected it says so', () => {
    render(<MarketingLines marketing={{ site: 'Temecula', listings: [], ads: null }} />);
    expect(screen.getByText('No Google listing or ads campaign is matched to Temecula yet.')).toBeTruthy();
  });
});

describe('UnderwritingLines', () => {
  it('names each deal about the place with its kind and stage, and opens it in Underwriting', () => {
    const nav = navigations();
    const { container } = render(<UnderwritingLines underwriting={{ deals: [
      { id: 'uw-2', name: 'Temecula Refinance', kind: 'Refinance or Hold Review', stage: 'LOI Out' },
      { id: 'uw-1', name: 'Temecula Phase Two', kind: 'Expansion or Modification', stage: 'Screening' }] }} />);
    expect(screen.getByText('Refinance or Hold Review - LOI Out')).toBeTruthy();
    expect(container.textContent).not.toMatch(/\$|%/);                       // a name and words, never a figure
    fireEvent.click(screen.getByText('Temecula Phase Two'));
    expect(nav.seen).toEqual([{ view: 'underwriting', sub: 'd:uw-1' }]);
    nav.off();
  });

  it('draws nothing when no deal is about the place', () => {
    expect(render(<UnderwritingLines underwriting={{ deals: [] }} />).container.innerHTML).toBe('');
    expect(render(<UnderwritingLines underwriting={null} />).container.innerHTML).toBe('');
  });
});
