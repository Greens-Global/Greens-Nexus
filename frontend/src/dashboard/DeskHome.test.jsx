// Home's "Needs Your Attention" (Oct 14 widget pass): the list shows a slice
// (three signatures, six notifications, seven rows), but the count, the
// greeting's summary and the View All row say the REAL total - it used to
// read "You have 7 items" over twelve.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const apiMock = vi.hoisted(() => ({ getMyOccasion: vi.fn(async () => null), mySignatures: vi.fn(), dashKpis: vi.fn(), getLinkLayout: vi.fn(async () => ({ favorites: [] })), getExternalLinks: vi.fn(async () => []), getPersonalLinks: vi.fn(async () => []) }));
const openPanel = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: apiMock }));
const counts = vi.hoisted(() => ({ now: {} }));
vi.mock('../lib/useActionCounts', async (real) => ({ ...(await real()), useActionCounts: () => counts.now }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ accounts: [{ name: 'Neil Kadakia', username: 'neil@greensglobal.com' }] }) }));
const role = vi.hoisted(() => ({ can: () => false, actingAs: null, myHomeZone: '' }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => role }));
vi.mock('../contexts/NotificationContext.jsx', () => ({ useNotifications: () => ({ openPanel }) }));
vi.mock('../lib/useTimeStatus', () => ({ useTimeStatus: () => ({ status: null, reload: vi.fn() }), savedLine: () => '' }));
vi.mock('./QuickActionModals.jsx', () => ({ default: () => null }));
vi.mock('./essentials/ClockedInSheet.jsx', () => ({ default: ({ onClose }) => <div data-testid="who-is-in"><button onClick={onClose}>Close</button></div> }));

import DeskHome, { AttentionGreeting } from './DeskHome';

const notif = (i) => ({ id: `n${i}`, title: `Review report ${i}`, body: '', read: false, closed: false, action: { view: 'tasks' }, timestamp: new Date().toISOString() });

beforeEach(() => {
  counts.now = {};
  apiMock.mySignatures.mockResolvedValue([1, 2, 3, 4].map((i) => ({ id: i, title: `Offer letter ${i}` })));
  apiMock.dashKpis.mockResolvedValue({ kpis: {} });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); role.myHomeZone = ''; });

describe('DeskHome attention queue', () => {
  it('counts every item, shows seven, and View All opens the rest', async () => {
    const notifications = Array.from({ length: 8 }, (_, i) => notif(i));
    render(<DeskHome notifications={notifications} />);
    // 4 signatures + 8 actionable notifications = 12, not the 7 rows shown.
    expect(await screen.findByText('12 items')).toBeTruthy();
    expect(document.querySelectorAll('.dk-queue-row')).toHaveLength(7);
    expect(document.querySelector('.dk-count')).toBeNull();   // no badge, no "newest first" (Neil, 11/08/2026)
    // No kpis yet: the two item counts are skeletons, never a placeholder 0; signatures are in.
    expect(document.querySelectorAll('.dk-hero-link [data-count-skeleton]')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'To Sign 4' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /View All \(12\)/ }));
    expect(openPanel).toHaveBeenCalledTimes(1);
  });

  it('no View All row when everything fits; Title Case headings', async () => {
    apiMock.mySignatures.mockResolvedValue([{ id: 1, title: 'Offer letter' }]);
    render(<DeskHome notifications={[notif(1)]} kpis={{ my_checkouts: 0, my_assignments: 0 }} />);
    await waitFor(() => expect(document.querySelectorAll('.dk-queue-row')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: /View All/ })).toBeNull();
    expect(screen.getByText('2 items')).toBeTruthy();
    for (const t of ['Needs Your Attention', 'Open Tasks']) expect(screen.getByText(t)).toBeTruthy();
    // The Quick Actions card is gone (Neil, 11/13/2026) - the header's bolt starts things.
    expect(screen.queryByText('Quick Actions')).toBeNull();
    expect(screen.queryByRole('button', { name: /Request an Item/ })).toBeNull();
    // The three retired white tiles are count buttons under Open Tasks (Neil, 11/08/2026).
    expect(screen.queryByText('Signatures Needed')).toBeNull();
    for (const t of ['Checked Out 0', 'Equipment 0', 'To Sign 1']) expect(screen.getByRole('button', { name: t })).toBeTruthy();
    // The band shares the left column with the queue (the rail starts level with it).
    expect(document.querySelector('.dk-main > .dk-col > .dk-hero + .dk-queue')).toBeTruthy();
    expect(screen.queryByText('newest first')).toBeNull();
  });
});

describe('Team Pulse (Neil, 12/16/2026)', () => {
  it('Clocked In Now opens who is on the clock in place - it never leaves the Dashboard', async () => {
    const was = role.can;
    role.can = () => true;
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    try {
      apiMock.dashKpis.mockResolvedValue({ kpis: { clocked_in_now: 14, pending_requisitions: 0, time_off_pending: 0 } });
      render(<DeskHome notifications={[]} />);
      const row = await screen.findByRole('button', { name: /Clocked In Now\s*14/ });
      expect(screen.queryByTestId('who-is-in')).toBeNull();
      fireEvent.click(row);
      expect(await screen.findByTestId('who-is-in')).toBeTruthy();
      expect(nav).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.queryByTestId('who-is-in')).toBeNull();
    } finally {
      window.removeEventListener('nexus:navigate', nav);
      role.can = was;
    }
  });
});

describe('DeskHome Favorites (Oct 28 2026)', () => {
  it('shows every favorite from Links, Company and Personal, in bookmark order', async () => {
    apiMock.mySignatures.mockResolvedValue([]);
    apiMock.dashKpis.mockResolvedValue({ kpis: {} });
    const company = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, name: `App ${i + 1}`, url: `https://app${i + 1}.example.com`, category: 'Productivity' }));
    apiMock.getExternalLinks.mockResolvedValueOnce(company);
    apiMock.getPersonalLinks.mockResolvedValueOnce([{ id: 1, name: 'My Bank', url: 'https://bank.example.com' }]);
    apiMock.getLinkLayout.mockResolvedValueOnce({ favorites: [
      { item_type: 'personal', item_id: 1 },
      ...company.map((l) => ({ item_type: 'external', item_id: l.id })),
      { item_type: 'external', item_id: 404 },                     // a link since deleted is skipped
    ] });
    render(<DeskHome notifications={[]} />);
    const grid = await screen.findByRole('list', { name: 'Favorite links' });
    const names = [...grid.querySelectorAll('.app-tile-name')].map((n) => n.textContent);
    expect(names).toEqual(['My Bank', ...company.map((l) => l.name)]);   // all ten - no preview, no "All" tile
    expect(screen.getByRole('button', { name: '10 in Links' })).toBeTruthy();
  });

  it('says how to add one when there are none', async () => {
    apiMock.mySignatures.mockResolvedValue([]);
    apiMock.dashKpis.mockResolvedValue({ kpis: {} });
    render(<DeskHome notifications={[]} />);
    expect(await screen.findByText('Bookmark an app in Links and it shows up here.')).toBeTruthy();
  });
});

describe('DeskHome greeting (Neil, 11/04/2026)', () => {
  it('puts the date on its own line above the greeting', async () => {
    render(<DeskHome notifications={[]} />);
    const h1 = await screen.findByRole('heading', { level: 1 });
    const date = document.querySelector('.dk-head-date');
    expect(date?.textContent).toMatch(/^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), /);
    expect(date.compareDocumentPosition(h1) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector('.dk-head-sub').textContent).not.toContain(date.textContent);
  });

  it('says the line, then the first name and a period (Neil, 12/28/2026)', async () => {
    render(<DeskHome notifications={[]} />);
    const h1 = await screen.findByRole('heading', { level: 1 });
    expect(h1.textContent).toMatch(/^[A-Z][A-Za-z' ]+, Neil\.$/);
    await waitFor(() => expect(document.querySelector('.dk-say.is-waiting')).toBeNull(), { timeout: 2000 });   // it speaks even with no clock answer
  });

  it('a birthday or a holiday takes the headline, with an exclamation point', async () => {
    const { queryClient } = await import('../lib/queryClient');
    queryClient.clear();
    apiMock.getMyOccasion.mockResolvedValueOnce({ kind: 'holiday', words: 'Merry Christmas Eve', mark: 'tree', note: 'Enjoy it.', confetti: false });
    render(<DeskHome notifications={[]} />);
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Merry Christmas Eve, Neil!'));
    expect(document.querySelector('.dk-sky[data-mark="tree"]')).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.dk-head-sub').textContent).toMatch(/^Enjoy it\. /), { timeout: 2000 });   // the reason, before the count
    queryClient.clear();
  });

  // Away from home (Neil, 11/13/2026): the person's home zone shows under the
  // big clock with a house; at home there is no home line.
  it('shows the home time zone, marked as home, when the device is elsewhere', async () => {
    role.myHomeZone = 'Pacific/Kiritimati';   // UTC+14 - never the test machine's own clock
    render(<DeskHome notifications={[]} />);
    await screen.findByRole('heading', { level: 1 });
    const home = document.querySelector('.dk-zones .dk-zone.is-home');
    expect(home).toBeTruthy();
    expect(home.textContent).toMatch(/^Home time: /);
    expect(home.querySelector('svg.dk-zone-home')).toBeTruthy();
    expect(document.querySelector('.dk-zones').compareDocumentPosition(document.querySelector('.dk-clock')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();   // above the big clock (Neil, 12/15/2026)
  });
});

// 11/17/2026: "You're all caught up." stood over an Open Tasks band counting
// work. The greeting reads the band's own number (kpis.my_open_tasks: in
// progress, overdue or due in the next 30 days) - no new request.
describe('DeskHome greeting line', () => {
  const sub = () => document.querySelector('.dk-head-sub').textContent;

  it('names the open tasks instead of "all caught up" when nothing else waits', async () => {
    apiMock.mySignatures.mockResolvedValue([]);
    render(<DeskHome notifications={[]} kpis={{ my_open_tasks: 3, my_checkouts: 0, my_assignments: 0 }} />);
    await waitFor(() => expect(sub()).toBe('You have 3 open tasks.'));
    cleanup();
    render(<DeskHome notifications={[]} kpis={{ my_open_tasks: 1, my_checkouts: 0, my_assignments: 0 }} />);
    await waitFor(() => expect(sub()).toBe('You have 1 open task.'));
  });

  it('says "all caught up" only with nothing waiting and no open tasks', async () => {
    apiMock.mySignatures.mockResolvedValue([]);
    render(<DeskHome notifications={[]} kpis={{ my_open_tasks: 0, my_checkouts: 0, my_assignments: 0 }} />);
    await waitFor(() => expect(sub()).toBe("You're all caught up."));
  });

  // Code review, 01/01/2027: the approvals number already has the documents to
  // sign in it, and a document has a bell of its own - one thing was told three times.
  it('counts one document to sign once, and never one still with an earlier signer', async () => {
    counts.now = { dashboard: { approvals: 1 } };
    apiMock.mySignatures.mockResolvedValue([{ partyId: 'p1', title: 'Offer letter', myTurn: true }, { partyId: 'p2', title: 'Lease', myTurn: false }]);
    render(<DeskHome notifications={[{ ...notif(1), action: { view: 'myhr', sub: 'sign:p1' } }]} kpis={{ my_open_tasks: 3 }} />);
    await waitFor(() => expect(sub()).toBe('You have 1 item that needs your attention today: 1 to sign.'));
    expect(screen.getByRole('button', { name: 'To Sign 1' })).toBeTruthy();
    expect(screen.queryByText('Lease')).toBeNull();
  });

  it('the attention count still leads when something waits', async () => {
    apiMock.mySignatures.mockResolvedValue([]);
    render(<DeskHome notifications={[notif(1)]} kpis={{ my_open_tasks: 3 }} />);
    await waitFor(() => expect(sub()).toBe('You have 1 item that needs your attention today: 1 notification.'));
  });
});

// 11/17/2026: a failed count read left the band on a placeholder forever (or
// "To Sign 0"). It says so once, with Try Again.
describe('DeskHome counts that did not load', () => {
  it('the KPI read failed: a hyphen and one line with Try Again, no placeholder, no "all caught up"', async () => {
    apiMock.mySignatures.mockResolvedValue([]);
    const onRetryKpis = vi.fn();
    render(<DeskHome notifications={[]} kpis={{ signatures_needed: 0 }} kpisError={{ kpis: true, signatures: false }} onRetryKpis={onRetryKpis} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't load your counts.");
    // Wait for the signature read first: the placeholder stands until it
    // lands, and on a slow runner the check below ran before it had (CI,
    // 11/28/2026).
    expect(await screen.findByRole('button', { name: 'To Sign 0' })).toBeTruthy();   // what did load still shows
    expect(document.querySelector('.dk-hero [data-count-skeleton]')).toBeNull();
    expect(document.querySelector('.dk-hero .dk-stat-num').textContent).toBe('-');
    expect(document.querySelector('.dk-head-sub').textContent).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(onRetryKpis).toHaveBeenCalledTimes(1);
  });

  it('the signature read failed: "To Sign" is not 0, and Try Again reads it again', async () => {
    apiMock.mySignatures.mockRejectedValueOnce(new Error('offline'));
    render(<DeskHome notifications={[]} kpis={{ my_open_tasks: 0, my_checkouts: 2, my_assignments: 1 }} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't load To Sign.");
    expect(screen.queryByRole('button', { name: /^To Sign/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Checked Out 2' })).toBeTruthy();
    apiMock.mySignatures.mockResolvedValue([{ id: 1, title: 'Offer letter' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByRole('button', { name: 'To Sign 1' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

// 12/01/2026 (Neil): on a saved custom view the greeting lost its "items that
// need your attention" line - the grid views wore the greeting without it.
// They now say the same sentence from the same count.
describe('a saved view greeting', () => {
  it('says how many items need attention, like Home', async () => {
    apiMock.mySignatures.mockResolvedValue([]);
    render(<AttentionGreeting notifications={[notif(1), notif(2)]} kpis={{ my_open_tasks: 3 }} />);
    await waitFor(() => expect(document.querySelector('.dk-head-sub').textContent).toBe('You have 2 items that need your attention today: 2 notifications.'));
  });

  // 12/12/2026 (Neil): "it's not clickable ... I don't even know what the 7
  // items are" - each part of the count is a way in, and a part at zero is
  // not said.
  it('names what the count is made of, each part a button', async () => {
    apiMock.mySignatures.mockResolvedValue([{ id: 7, title: 'Offer Letter' }]);
    render(<AttentionGreeting notifications={[notif(1), notif(2)]} kpis={{ my_open_tasks: 3 }} />);
    const line = () => document.querySelector('.dk-head-sub');
    await waitFor(() => expect(line().textContent).toBe('You have 3 items that need your attention today: 1 to sign and 2 notifications.'));
    expect([...line().querySelectorAll('button.dk-head-link')].map(b => b.textContent)).toEqual(['1 to sign', '2 notifications']);
  });
});
