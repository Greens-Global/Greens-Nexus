import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// What's New > Map (Neil, 12/09/2026): the third tab draws this copy of Nexus
// from its own code (nexusMap/). These pin how the tab sits in What's New:
// who has it, its address, and the hand-off to the Timeline.

vi.mock('../api', () => ({
  api: {
    getTaskChangelog: vi.fn(),
    getTaskChangelogMe: vi.fn(),
    getRolesDirectory: vi.fn(),
    getPeopleDirectory: vi.fn(),
    markTaskChangelogSeen: vi.fn(),
  },
}));
vi.mock('../lib/peoplePhotos', () => ({ usePhotoMap: () => ({}) }));
let role = { myEmail: 'pat@greensglobal.com', can: () => false, isExternal: false, myGrantedModules: new Set() };
vi.mock('../contexts/RoleContext', () => ({
  MODULES: [{ id: 'tickets', label: 'Tickets' }, { id: 'tasks', label: 'Tasks' }],
  useRole: () => role,
}));

import { api } from '../api';
import Changelog from './ChangelogView';
import { MAP } from '../nexusMap/mapFixture';

const at = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();
const rel = (id, title, module, daysAgo) => ({
  id, title, description: 'Plain words.', type: 'Feature', module, status: 'Released', releasedAt: at(daysAgo), createdAt: at(daysAgo),
});
const setUrl = (qs) => window.history.replaceState(null, '', `/whats-new${qs}`);

beforeEach(() => {
  vi.clearAllMocks();
  role = { myEmail: 'pat@greensglobal.com', can: () => false, isExternal: false, myGrantedModules: new Set() };
  api.getTaskChangelog.mockResolvedValue([rel('a', 'Whose Move Is It', 'Tickets', 1), rel('b', 'One Door for New Task', 'Tasks', 2)]);
  api.getTaskChangelogMe.mockResolvedValue({ sinceAt: '', subscription: { modules: [], categories: [], digest: false } });
  api.getRolesDirectory.mockResolvedValue([]);
  api.getPeopleDirectory.mockResolvedValue([]);
  api.markTaskChangelogSeen.mockResolvedValue({});
  globalThis.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(MAP) }));
  setUrl('');
});
afterEach(() => { setUrl(''); });

// The module's tabs as the page strip draws them where there is no top bar
// (a test, a narrow window); the lit one carries `active`.
const tabNames = () => [...document.querySelectorAll('.module-tabs-inline button')].map((b) => b.textContent.trim());
const litTab = () => document.querySelector('.module-tabs-inline button.active')?.textContent.trim();

describe("What's New > Map", () => {
  it('is the third tab for everyone inside the company and keeps its place in the address', async () => {
    render(<Changelog />);
    await screen.findByText('Whose Move Is It');
    expect(tabNames()).toEqual(['Latest', 'Timeline', 'Map', 'Status']);
    fireEvent.click(screen.getByRole('button', { name: 'Map' }));
    expect(await screen.findByRole('group', { name: 'Map of Nexus' }, { timeout: 8000 })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('tab')).toBe('map');
    fireEvent.click(document.querySelector('[data-node="tickets"]'));
    expect(new URLSearchParams(window.location.search).get('at')).toBe('tickets');
    // Another tab drops the map's own keys from the address.
    fireEvent.click(screen.getByRole('button', { name: 'Latest' }));
    expect(window.location.search).toBe('');
  });

  it('opens straight on the map, on what a link names', async () => {
    setUrl('?tab=map&at=tasks');
    render(<Changelog />);
    expect(await screen.findByRole('complementary', { name: 'Tasks' }, { timeout: 8000 })).toBeTruthy();
    expect(litTab()).toBe('Map');
  });

  it('is not shown to an outside guest, even from a link', async () => {
    role = { ...role, isExternal: true };
    setUrl('?tab=map');
    render(<Changelog />);
    await screen.findByText('Whose Move Is It');
    expect(tabNames()).toEqual(['Latest', 'Timeline']);
    expect(litTab()).toBe('Latest');
    expect(globalThis.fetch).not.toHaveBeenCalledWith('/nexus-map.json', expect.anything());
  });

  it('takes "See All in the Timeline" to the Timeline, filtered to that module', async () => {
    setUrl('?tab=map&at=tickets');
    render(<Changelog />);
    const panel = await screen.findByRole('complementary', { name: 'Tickets' }, { timeout: 8000 });
    await waitFor(() => expect(panel.textContent).toContain('Whose Move Is It'));
    fireEvent.click(screen.getByRole('button', { name: /See All .*in the Timeline/ }));
    await waitFor(() => expect(litTab()).toBe('Timeline'));
    const q = new URLSearchParams(window.location.search);
    expect(q.get('tab')).toBe('timeline');
    expect(q.get('module')).toBe('tickets');
    expect(q.get('at')).toBeNull();
  });
});
