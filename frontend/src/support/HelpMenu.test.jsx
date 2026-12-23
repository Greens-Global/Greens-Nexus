import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, within, waitFor } from '@testing-library/react';

// The Help widget behind the header "?": Home (greeting + three cards),
// Help (one search over the guide, Knowledge Base documents and courses) and
// Messages (your tickets). Opens from the button, the "?" key and the phone
// menu's event; Esc closes it and returns focus to the button.

vi.mock('@azure/msal-react', () => ({
  useMsal: () => ({ instance: {}, accounts: [{ name: 'Pranshu Pandey', username: 'pranshu@example.com' }] }),
}));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ isExternal: false, can: () => false, myGrantedModules: new Set(), myEmail: 'pranshu@example.com' }),
}));

const KB_DOCS = [
  { id: 'kb1', title: 'Forklift Safety Procedure', status: 'approved', doc_type: 'SOP', departments: ['Operations'],
    service: '', tags: ['safety'], body: { purpose: 'How to operate the warehouse forklift safely.' },
    content_text: 'Inspect the forklift before every shift. Wear a seat belt.' },
  { id: 'kb2', title: 'Forklift Draft Checklist', status: 'draft', doc_type: 'SOP', departments: [], body: {}, content_text: 'forklift' },
];
const KB_COURSES = [
  { id: 'crs1', title: 'Forklift Operator Training', status: 'published', description: 'Certification course for forklift drivers.',
    overview: [], departments: ['Operations'], est_minutes: 20, lesson_count: 4 },
  { id: 'crs2', title: 'Forklift Advanced (Draft)', status: 'draft', description: 'forklift', overview: [], departments: [] },
];
const TICKETS = [
  { id: 't1', code: 'TKT-000012', subject: 'VPN keeps dropping', status: 'in_progress', createdAt: '2026-09-20T10:00:00Z', modifiedAt: '2026-09-25T15:00:00Z' },
  { id: 't2', code: 'TKT-000009', subject: 'New monitor request', status: 'resolved', createdAt: '2026-09-01T10:00:00Z', modifiedAt: '2026-09-02T10:00:00Z' },
];

const apiState = { kbFail: false, tickets: TICKETS, answer: '' };
vi.mock('../api', () => {
  const handlers = {
    kbCorpusDocs: () => (apiState.kbFail ? Promise.reject(new Error('down')) : Promise.resolve(KB_DOCS)),
    kbCorpusCourses: () => (apiState.kbFail ? Promise.reject(new Error('down')) : Promise.resolve(KB_COURSES)),
    getMyTickets: () => Promise.resolve(apiState.tickets),
    helpAsk: () => Promise.resolve({ answer: apiState.answer, grounded: true, sources: [] }),
  };
  return { api: new Proxy(handlers, { get: (t, k) => t[k] || (() => Promise.resolve([])) }) };
});

const { default: HelpMenu, HELP_OPEN_EVENT, __resetHelpTab } = await import('./HelpMenu');
const { __resetKbCorpus } = await import('./kbCorpus');
const { registerTour, __resetTours, setPendingAutoTour, AUTO_TOUR_EVENT } = await import('../lib/tours');
// Warm the lazy widget chunk so the first test is not timed on the transform.
await import('./HelpWidget');

beforeEach(() => { apiState.kbFail = false; apiState.tickets = TICKETS; apiState.answer = ''; __resetKbCorpus(); __resetHelpTab(); __resetTours(); });
const ROLE_CAN_ADMIN = false;   // the RoleContext mock above: can() is false
afterEach(() => { cleanup(); });

const LOAD = { timeout: 8000 };
const openWidget = async () => {
  // act() lets React retry the lazy widget once its chunk resolves.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Help' })); await new Promise((r) => { setTimeout(r, 0); }); });
  return screen.findByRole('dialog', { name: 'Help' }, LOAD).then(async (d) => {
    await within(d).findByRole('tablist', {}, LOAD);
    return d;
  });
};
const goToHelpSearch = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /Search for Help/ }, LOAD));
  return screen.findByLabelText('Search for help', {}, LOAD);
};

describe('Help widget', () => {
  it('has an accessible Help button in the header', () => {
    render(<HelpMenu activeView="dashboard" />);
    const btn = screen.getByRole('button', { name: 'Help' });
    expect(btn.getAttribute('title')).toBe('Help and Support (?)');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
  });

  it("Take the Tour starts the tour of the screen you are on", async () => {
    // The Tour moved here from the profile dropdown (Neil, Oct 13 2026); a
    // screen registers its tour while it is on the page (lib/tours.js).
    const open = vi.fn();
    const off = registerTour('tasks', 'Tasks', open);
    render(<HelpMenu activeView="tasks" />);
    await openWidget();
    fireEvent.click(screen.getByRole('button', { name: /Take the Tour.*A guided walk through Tasks/ }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Help' }).getAttribute('aria-expanded')).toBe('false');   // the panel closed
    off();
  });

  it('every documented screen has a tour: Take the Tour builds one for this page from its Help entry', async () => {
    // Neil, Oct 14 2026: "build tours for the other pages that are missing them".
    const heard = vi.fn();
    window.addEventListener(AUTO_TOUR_EVENT, heard);
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('button', { name: /Take the Tour.*A guided walk through Dashboard/ }));
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener(AUTO_TOUR_EVENT, heard);
  });

  it('Other Tours lists the rest; a hand-built one starts on arrival, any other once the screen draws', async () => {
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const more = screen.getByRole('button', { name: /Other Tours.*Guided walks through/ });
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('button', { name: /^Dashboard Tour/ })).toBeNull();     // not the screen you are on
    fireEvent.click(screen.getByRole('button', { name: /Help Center Tour/ }));   // open to everyone
    expect(nav.mock.calls.at(-1)[0].detail).toEqual({ view: 'support', sub: null });
    window.removeEventListener('nexus:navigate', nav);
    const open = vi.fn();
    vi.useFakeTimers();
    try {
      const off = registerTour('support', 'Help Center', open);   // the Help Center screen mounts
      act(() => { vi.runAllTimers(); });
      expect(open).toHaveBeenCalledTimes(1);
      off();
    } finally { vi.useRealTimers(); }
  });

  it('a generated tour picked from the list starts when its screen is shown', async () => {
    setPendingAutoTour('marketing');
    const heard = vi.fn();
    window.addEventListener(AUTO_TOUR_EVENT, heard);
    vi.useFakeTimers();
    try {
      render(<HelpMenu activeView="marketing" />);
      act(() => { vi.advanceTimersByTime(800); });
      expect(heard).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); window.removeEventListener(AUTO_TOUR_EVENT, heard); }
  });

  it('a tour whose move was cancelled does not start on some later visit', async () => {
    vi.useFakeTimers();
    try {
      setPendingAutoTour('marketing');
      vi.advanceTimersByTime(9000);
      vi.setSystemTime(Date.now() + 9000);
      const heard = vi.fn();
      window.addEventListener(AUTO_TOUR_EVENT, heard);
      render(<HelpMenu activeView="marketing" />);
      act(() => { vi.advanceTimersByTime(800); });
      expect(heard).not.toHaveBeenCalled();
      window.removeEventListener(AUTO_TOUR_EVENT, heard);
    } finally { vi.useRealTimers(); }
  });

  it('lists only the tours this person can reach', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('button', { name: /Other Tours/ }));
    const names = [...document.querySelectorAll('[data-tour-pick]')].map((b) => b.textContent);
    expect(names.length).toBeGreaterThan(3);
    expect(names.some((n) => /Roles & Access/.test(n))).toBe(ROLE_CAN_ADMIN);
  });

  it('Messages shows a ticket filed while the panel is open', async () => {
    apiState.tickets = [];
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('tab', { name: /Messages/ }));
    expect(await screen.findByText('No Messages Yet')).toBeTruthy();
    apiState.tickets = TICKETS;
    await act(async () => { window.dispatchEvent(new CustomEvent('nexus:tickets-changed', { detail: { propertyId: '' } })); });
    expect(await screen.findByRole('button', { name: /VPN keeps dropping/ })).toBeTruthy();
  });

  it('lists one tour per screen: Reimbursements (on Workday) is not a second Workday tour', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('button', { name: /Other Tours/ }));
    const picks = [...document.querySelectorAll('[data-tour-pick]')];
    const keys = picks.map((b) => b.getAttribute('data-tour-pick'));
    expect(new Set(keys).size).toBe(keys.length);
    const names = picks.map((b) => b.textContent);
    expect(names.some((n) => /^Workday Tour/.test(n))).toBe(true);
    expect(names.some((n) => /^Reimbursements Tour/.test(n))).toBe(false);
  });

  it('opens on Home with the greeting and the three cards', async () => {
    render(<HelpMenu activeView="dashboard" onWhatsNew={() => {}} />);
    await openWidget();
    expect(screen.getByText('Hi Pranshu!')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'How can we help?' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Search for Help/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Ask a Question.*our team can help/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /What's New in Nexus/ })).toBeTruthy();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Home', 'Messages', 'Help']);
    // No AI wording anywhere (the user asked for none).
    expect(document.body.textContent).not.toMatch(/\bAI\b/);
  });

  it('Search for Help goes to the Help tab with the search box focused', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const input = await goToHelpSearch();
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('tab', { name: /Help/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('a query returns guide, Knowledge Base and course results, labeled by source', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const input = await goToHelpSearch();
    await act(async () => { await Promise.resolve(); });
    fireEvent.change(input, { target: { value: 'forklift' } });
    const list = await screen.findByRole('list', { name: 'Help results' });
    const text = list.textContent;
    expect(text).toContain('Forklift Safety Procedure');
    expect(text).toContain('Forklift Operator Training');
    expect(text).toContain('Knowledge Base');
    expect(text).toContain('Course');
    // Drafts never show, even though the list endpoint returns them to authors.
    expect(text).not.toContain('Draft');

    fireEvent.change(input, { target: { value: 'request time off' } });
    const guide = await screen.findByRole('list', { name: 'Help results' });
    expect(guide.textContent).toContain('Request Time Off');
    expect(guide.textContent).toContain('Guide');
  });

  it('junk returns nothing', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const input = await goToHelpSearch();
    fireEvent.change(input, { target: { value: 'banana smoothie recipe' } });
    expect(screen.queryByRole('list', { name: 'Help results' })).toBeNull();
    expect(screen.getByText(/No guide or Knowledge Base page matches/)).toBeTruthy();
  });

  it('a Knowledge Base failure still shows guide results, with a quiet note', async () => {
    apiState.kbFail = true;
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const input = await goToHelpSearch();
    await act(async () => { await new Promise((r) => { setTimeout(r, 0); }); });
    fireEvent.change(input, { target: { value: 'how do i request pto' } });
    expect((await screen.findByRole('list', { name: 'Help results' })).textContent).toContain('Request Time Off');
    expect(screen.getByRole('status').textContent).toMatch(/Knowledge Base results are unavailable/);
  });

  it('a guide result opens inside the widget, with a way to the full page', async () => {
    const navs = [];
    const onNav = (e) => navs.push(e.detail);
    window.addEventListener('nexus:navigate', onNav);
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const input = await goToHelpSearch();
    fireEvent.change(input, { target: { value: 'request time off' } });
    fireEvent.click(within(await screen.findByRole('list', { name: 'Help results' })).getAllByRole('button')[0]);
    expect(screen.getByRole('heading', { name: 'Request Time Off' })).toBeTruthy();
    expect(screen.getByText('Open Workday and click the Time Off tab.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Open in Documentation/ }));
    window.removeEventListener('nexus:navigate', onNav);
    expect(navs).toEqual([{ view: 'support', sub: 'documentation' }]);
    expect(screen.queryByRole('dialog', { name: 'Help' })).toBeNull();
  });

  it('a Knowledge Base result opens it in the Knowledge Base', async () => {
    const navs = [];
    const onNav = (e) => navs.push(e.detail);
    window.addEventListener('nexus:navigate', onNav);
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const input = await goToHelpSearch();
    await act(async () => { await Promise.resolve(); });
    fireEvent.change(input, { target: { value: 'forklift operator training' } });
    fireEvent.click(await screen.findByRole('button', { name: /Forklift Operator Training/ }));
    window.removeEventListener('nexus:navigate', onNav);
    expect(navs).toEqual([{ view: 'sop', sub: 'course:crs1' }]);
  });

  it('with no search, lists the guide to browse, Getting Started first', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    await goToHelpSearch();
    const buttons = screen.getAllByRole('button').map((b) => b.textContent);
    const gs = buttons.findIndex((t) => t.startsWith('Getting Started'));
    expect(gs).toBeGreaterThan(-1);
    expect(buttons.findIndex((t) => t === 'Workday')).toBeGreaterThan(gs);
    // An employee does not browse modules they cannot open.
    expect(buttons).not.toContain('Accounting');
  });

  it('the Help tab opens the full Documentation (Neil, 10/28/2026)', async () => {
    const onNav = vi.fn((e) => e.detail);
    window.addEventListener('nexus:navigate', onNav);
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    await goToHelpSearch();
    fireEvent.click(screen.getByRole('button', { name: /Open Full Documentation/ }));
    window.removeEventListener('nexus:navigate', onNav);
    expect(onNav.mock.calls.map(([e]) => e.detail)).toContainEqual({ view: 'support', sub: 'documentation' });
    expect(screen.queryByRole('dialog', { name: 'Help' })).toBeNull();
  });

  it('Messages lists your tickets', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('tab', { name: /Messages/ }));
    const list = await screen.findByRole('list', { name: 'Your tickets' });
    const rows = within(list).getAllByRole('button');
    expect(rows[0].textContent).toContain('VPN keeps dropping');
    expect(rows[0].textContent).toContain('In Progress');
    expect(rows[0].textContent).toContain('09/25/2026');
    expect(screen.getByRole('button', { name: /Send Us a Message/ })).toBeTruthy();
  });

  it('Messages shows an empty state when there are none', async () => {
    apiState.tickets = [];
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('tab', { name: /Messages/ }));
    expect(await screen.findByText('No Messages Yet')).toBeTruthy();
  });

  it('opening a ticket goes to Support and asks it to open that ticket', async () => {
    const navs = []; const opened = [];
    const onNav = (e) => navs.push(e.detail);
    const onOpen = (e) => opened.push(e.detail);
    window.addEventListener('nexus:navigate', onNav);
    window.addEventListener('nexus:open-ticket', onOpen);
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('tab', { name: /Messages/ }));
    fireEvent.click(await screen.findByRole('button', { name: /VPN keeps dropping/ }));
    await act(() => new Promise((r) => { setTimeout(r, 5); }));
    window.removeEventListener('nexus:navigate', onNav);
    window.removeEventListener('nexus:open-ticket', onOpen);
    expect(navs).toEqual([{ view: 'support' }]);
    expect(opened).toEqual([{ ticketId: 't1' }]);
  });

  it('Esc closes the widget and returns focus to the Help button', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Help' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Help' }));
  });

  it('Esc closes only the widget, never the drawer or modal under it', async () => {
    // A drawer's own Esc listener, added before the widget opened.
    const under = vi.fn();
    window.addEventListener('keydown', under);
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    window.removeEventListener('keydown', under);
    expect(screen.queryByRole('dialog', { name: 'Help' })).toBeNull();
    expect(under).not.toHaveBeenCalled();
  });

  it('closes on a click outside', async () => {
    render(<><button type="button">Elsewhere</button><HelpMenu activeView="dashboard" /></>);
    await openWidget();
    fireEvent.mouseDown(screen.getByText('Elsewhere'));
    expect(screen.queryByRole('dialog', { name: 'Help' })).toBeNull();
  });

  it('opens with the ? key, but not while typing in a field, and from the phone menu event', async () => {
    render(<><input aria-label="Other field" /><HelpMenu activeView="dashboard" /></>);
    const other = screen.getByLabelText('Other field');
    other.focus();
    fireEvent.keyDown(other, { key: '?' });
    expect(screen.queryByRole('dialog', { name: 'Help' })).toBeNull();
    other.blur();
    fireEvent.keyDown(window, { key: '?' });
    expect(await screen.findByRole('dialog', { name: 'Help' }, LOAD)).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    act(() => { window.dispatchEvent(new CustomEvent(HELP_OPEN_EVENT)); });
    expect(await screen.findByRole('dialog', { name: 'Help' }, LOAD)).toBeTruthy();
  });

  it('remembers the last tab for the session', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    fireEvent.click(screen.getByRole('tab', { name: /Messages/ }));
    fireEvent.keyDown(window, { key: 'Escape' });
    await openWidget();
    expect(screen.getByRole('tab', { name: /Messages/ }).getAttribute('aria-selected')).toBe('true');
  });

  it("What's New uses the header's changelog opener", async () => {
    const onWhatsNew = vi.fn();
    render(<HelpMenu activeView="dashboard" onWhatsNew={onWhatsNew} />);
    await openWidget();
    fireEvent.click(screen.getByRole('button', { name: /What's New in Nexus/ }));
    expect(onWhatsNew).toHaveBeenCalledTimes(1);
  });

  // The panel grows for something long to read (Neil, 11/04/2026).
  const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  const panel = () => screen.getByRole('dialog', { name: 'Help' });
  const ask = async (question) => {
    const input = screen.getByLabelText('Search for help');
    fireEvent.change(input, { target: { value: question } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText(/^word0/, {}, LOAD);
  };

  it('a long Ask Nexus answer opens the full-height sheet; a short one keeps the small panel', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    await goToHelpSearch();
    apiState.answer = words(40);
    await ask('short question');
    expect(panel().getAttribute('data-expanded')).toBe('false');
    apiState.answer = words(120);
    await ask('long question');
    // The answer lands a tick after the ask resolves; wait for the panel to grow.
    await waitFor(() => expect(panel().className).toContain('is-expanded'));
    expect(screen.getByRole('button', { name: 'Shrink the help panel' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('Shrink keeps it small for the rest of the open session, and a click on the scrim does not close Help', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    await goToHelpSearch();
    apiState.answer = words(120);
    await ask('first long question');
    await waitFor(() => expect(document.querySelector('.hw-scrim')).toBeTruthy());
    const scrim = document.querySelector('.hw-scrim');
    fireEvent.mouseDown(scrim);
    expect(panel().getAttribute('data-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Shrink the help panel' }));
    expect(panel().getAttribute('data-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: 'Expand the help panel' }).getAttribute('aria-pressed')).toBe('false');
    apiState.answer = `${words(150)} again`;
    await ask('second long question');
    expect(panel().getAttribute('data-expanded')).toBe('false');
  });

  it('a guide article opened in the panel opens the full-height sheet', async () => {
    render(<HelpMenu activeView="dashboard" />);
    await openWidget();
    const input = await goToHelpSearch();
    expect(panel().getAttribute('data-expanded')).toBe('false');
    fireEvent.change(input, { target: { value: 'request time off' } });
    fireEvent.click(within(await screen.findByRole('list', { name: 'Help results' })).getAllByRole('button')[0]);
    expect(panel().getAttribute('data-expanded')).toBe('true');
  });
});
