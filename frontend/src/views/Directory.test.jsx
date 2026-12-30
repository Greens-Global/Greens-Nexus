import { describe, it, expect, vi, afterEach } from 'vitest';
import { teamsChatUrl, teamsCallUrl } from '../lib/teamsLinks';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// Contact Directory (Oct 2026) render smoke: the list groups by department
// A-Z, every row says whether the person is on shift and what Teams says, a
// click opens the person's card with Teams first and the reporting line, the
// Reporting Line lens nests reports under managers, and the HR completeness
// chip only shows behind Manage when the server sent gaps.

const PEOPLE = [
  { email: 'bo@x.com', name: 'Bo Boss', firstName: 'Bo', lastName: 'Boss', jobTitle: 'Controller', department: 'Accounting',
    departmentRole: 'lead', company: 'co1', companyName: 'Greens Co', managerEmail: '', managerName: '', mobile: '(760) 555-0101', tier: 'manager',
    officePhone: '(760) 555-0100', photoUrl: '', status: 'active', timeZone: 'America/Los_Angeles', availability: null, location: 'Escondido Office' },
  { email: 'sam@x.com', name: 'Sam Staff', firstName: 'Sam', lastName: 'Staff', jobTitle: 'Analyst', department: 'Accounting',
    departmentRole: '', company: 'co1', companyName: 'Greens Co', managerEmail: 'bo@x.com', managerName: 'Bo Boss', mobile: '', officePhone: '',
    photoUrl: '', status: 'active', timeZone: 'America/Los_Angeles', availability: { state: 'in', label: 'On Shift', detail: 'since 8:02 AM' }, location: 'Escondido Office' },
  { email: 'lee@x.com', name: 'Lee Leave', firstName: 'Lee', lastName: 'Leave', jobTitle: 'Tech', department: 'IT',
    departmentRole: '', company: 'co1', companyName: 'Greens Co', managerEmail: 'bo@x.com', managerName: 'Bo Boss', mobile: '', officePhone: '',
    photoUrl: '', status: 'active', timeZone: 'Asia/Kolkata', availability: { state: 'off', label: 'Off Today', detail: 'through 10/12/2026' }, location: 'Hyderabad Office' },
];
let payload = { people: PEOPLE, departments: [], companies: [{ id: 'co1', name: 'Greens Co' }], me: 'sam@x.com' };

vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ can: () => false, myGrantedModules: new Set(), myEmail: 'sam@x.com', isExternal: false }),
}));
vi.mock('../api', () => ({ api: {
  getContactDirectory: () => Promise.resolve(payload),
  getTeamsPresence: () => Promise.resolve({ enabled: true, presence: { 'bo@x.com': { availability: 'Busy', activity: 'InACall' } } }),
} }));

const { default: Directory } = await import('./Directory');

// The lens a test leaves behind persists in localStorage; clear it so every
// test starts in Departments whatever ran before.
afterEach(() => { cleanup(); payload = { ...payload, gaps: undefined }; localStorage.removeItem('nexus-directory-lens'); });

describe('Contact Directory', () => {
  it('a row carries the tier mark after the name, before Lead, and never the tier word (Neil, 11/02/2026)', async () => {
    render(<Directory />);
    await screen.findByText('Accounting');
    const rows = document.querySelectorAll('.dir-row');
    const mark = rows[0].querySelector('[aria-label="Manager"]');
    expect(mark).toBeTruthy();
    expect(rows[0].textContent).not.toContain('Manager');
    // Order on the name line: name, mark, then the Lead badge.
    const lead = [...rows[0].querySelectorAll('span')].find((s) => s.textContent === 'Lead');
    expect(mark.compareDocumentPosition(lead) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rows[1].querySelector('[data-tier]')).toBeNull();         // Sam, no tier
  });

  it('groups by department A-Z, shows shift and Teams status, and opens a card with Teams actions', async () => {
    render(<Directory />);
    expect(await screen.findByText('Accounting')).toBeTruthy();
    const rows = document.querySelectorAll('.dir-row');
    expect(rows[0].textContent).toContain('Bo Boss');
    expect(rows[0].textContent).toContain('Lead');
    expect(rows[2].textContent).toContain('Off Today');           // Lee's chip on the row
    expect(rows[1].textContent).toContain('On Shift');            // Sam is clocked in
    expect(await screen.findByText('On a Call')).toBeTruthy();    // Bo's Teams status on his row

    fireEvent.click(rows[1]);                                     // Sam - the viewer's own card
    expect(screen.getAllByText('Sam Staff').length).toBeGreaterThan(1);
    // Nobody chats with or calls themselves: no Teams actions on your own card, as on your own row.
    expect(screen.queryByText('Chat')).toBeNull();
    expect(screen.queryByText('Call')).toBeNull();
    expect(screen.queryByText('Video')).toBeNull();
    expect(screen.getAllByText('On Shift').length).toBe(2);       // row pill + card chip
    // Email opens Outlook on the web in a new tab, never in place of Nexus.
    const email = screen.getByText('Email', { selector: 'a' });
    expect(email.getAttribute('target')).toBe('_blank');
    expect(email.getAttribute('href')).toContain('outlook.office.com/mail/deeplink/compose?to=sam%40x.com');
    expect(screen.queryByText('LinkedIn')).toBeNull();
    expect(screen.getByText('Reports To')).toBeTruthy();
    // Teams presence from Graph shows on the manager's pill dot and, once
    // his card is open, as a chip.
    fireEvent.click(document.querySelectorAll('.dir-row')[0]);
    expect((await screen.findAllByText('On a Call')).length).toBe(2);   // row + card
    // Someone else's card leads with Teams, from the one Teams helper (lib/teamsLinks.js, 11/02/2026).
    expect(screen.getByText('Chat').closest('a').getAttribute('href')).toContain('teams.microsoft.com/l/chat/0/0?users=bo%40x.com');
    expect(screen.getByText('Chat').closest('a').getAttribute('href')).toBe(teamsChatUrl('bo@x.com'));
    expect(screen.getByText('Call').closest('a').getAttribute('href')).toBe(teamsCallUrl('bo@x.com'));
    expect(screen.getByText('Video').closest('a').getAttribute('href')).toContain('withVideo=true');
    // His numbers read the one way (Neil, 12/29/2026), and the link dials with the country code.
    expect(screen.getByText('+1 (760) 555-0101').getAttribute('href')).toBe('tel:+17605550101');
    expect(screen.getByText('+1 (760) 555-0100').getAttribute('href')).toBe('tel:+17605550100');
    // No Manage / HR chip for a plain employee.
    expect(screen.queryByText(/to complete/)).toBeNull();
    expect(screen.queryByText('Manage')).toBeNull();
  });

  it('nests reports under their manager in the Reporting Line lens', async () => {
    render(<Directory />);
    await screen.findByText('Accounting');
    fireEvent.click(screen.getByRole('tab', { name: /Reporting Line/ }));
    const rows = [...document.querySelectorAll('.dir-row')].map((r) => r.textContent);
    expect(rows[0]).toContain('Bo Boss');
    expect(rows.slice(1).join(' ')).toContain('Lee Leave');
    expect(rows.slice(1).join(' ')).toContain('Sam Staff');
  });

  it('draws the Org Chart lens as cards, folds deeper teams, and opens the card beside it', async () => {
    const kim = { ...PEOPLE[1], email: 'kim@x.com', name: 'Kim Kay', firstName: 'Kim', lastName: 'Kay', managerEmail: 'sam@x.com', managerName: 'Sam Staff', availability: null, division: '' };
    const solo = { ...PEOPLE[1], email: 'solo@x.com', name: 'Sol Solo', firstName: 'Sol', lastName: 'Solo', managerEmail: '', managerName: '', availability: null };
    payload = { ...payload, people: [{ ...PEOPLE[0], division: 'Finance' }, PEOPLE[1], PEOPLE[2], kim, solo] };
    render(<Directory />);
    fireEvent.click(await screen.findByRole('tab', { name: /Organizational Chart/ }));
    await screen.findByText(/on the chart/);
    // The canvas holds Bo and his direct reports; Kim (two levels down) is
    // folded behind Sam's pill until it is opened.
    const canvas = screen.getByRole('region', { name: 'Organization chart' });
    const onChart = () => [...canvas.querySelectorAll('[data-orgkey]')].map((n) => n.getAttribute('data-orgkey'));
    expect(onChart().sort()).toEqual(['bo@x.com', 'lee@x.com', 'sam@x.com']);
    expect(screen.getByText(/5 people · 4 on the chart/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: "Show Sam Staff's team (1)" }));
    expect(onChart()).toContain('kim@x.com');
    // Division legend from Bo's tag; Lee's Off Today chip is on his card;
    // Sol, with no manager, is listed as not connected rather than drawn.
    expect(screen.getByRole('button', { name: /Finance/ })).toBeTruthy();
    expect(screen.getByText('Finance Lead')).toBeTruthy();
    expect(screen.getByText('Not Connected')).toBeTruthy();
    expect(document.querySelector('[data-orgkey="solo@x.com"]')).toBeTruthy();
    expect(canvas.querySelector('[data-orgkey="solo@x.com"]')).toBeNull();
    // A card opens the same contact card, Teams first, with a close control.
    fireEvent.click(screen.getByRole('button', { name: 'Lee Leave, Tech' }));
    expect(screen.getByText('Chat').closest('a').getAttribute('href')).toContain('users=lee%40x.com');
    expect(screen.getByText('Reports To')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close contact card' }));
    expect(screen.queryByText('Reports To')).toBeNull();
    // Teams chat sits on the card itself, so reaching someone never needs the card first.
    expect(screen.getByRole('link', { name: 'Chat with Bo Boss on Teams' }).getAttribute('href')).toContain('users=bo%40x.com');
    // Collapse All folds Bo's team too.
    fireEvent.click(screen.getByText('Collapse All'));
    expect(onChart()).toEqual(['bo@x.com']);
    payload = { ...payload, people: PEOPLE };
  });

  // People review, 12/29/2026: Enter on a row opens THAT row, and the
  // arrow-key cursor lets go when the list under it changes.
  it('Enter on a focused row opens that person, not the one the arrow keys last stood on', async () => {
    Element.prototype.scrollIntoView = vi.fn();                    // jsdom has none; the arrow keys call it
    render(<Directory />);
    await screen.findByText('Accounting');
    const search = screen.getByLabelText('Search people');
    fireEvent.keyDown(search, { key: 'ArrowDown' });               // the cursor stands on Bo
    expect(document.querySelector('.dir-row.is-focused').textContent).toContain('Bo Boss');
    const lee = document.querySelectorAll('.dir-row')[2];
    fireEvent.keyDown(lee, { key: 'Enter' });
    expect(document.querySelector('.dir-row.is-active').textContent).toContain('Lee Leave');
    expect(screen.getByText('Email', { selector: 'a' }).getAttribute('href')).toContain('lee%40x.com');
  });

  it('Enter on a row\'s Chat, Call or Email link is the link\'s, not the row\'s', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(<Directory />);
    await screen.findByText('Accounting');
    fireEvent.keyDown(screen.getByLabelText('Search people'), { key: 'ArrowDown' });   // the cursor stands on Bo
    for (const name of ['Chat with Lee Leave on Teams', 'Call Lee Leave on Teams', 'Email Lee Leave']) {
      // Not prevented, so the browser follows the link; and neither the row nor the list opens a card.
      expect(fireEvent.keyDown(screen.getByRole('link', { name }), { key: 'Enter' })).toBe(true);
      expect(document.querySelector('.dir-row.is-active')).toBeNull();
    }
    expect(screen.getByText('Pick a person')).toBeTruthy();
    // The row itself still answers Enter and Space.
    fireEvent.keyDown(document.querySelectorAll('.dir-row')[2], { key: ' ' });
    expect(document.querySelector('.dir-row.is-active').textContent).toContain('Lee Leave');
  });

  it('a filter change lets go of the arrow-key cursor', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(<Directory />);
    await screen.findByText('Accounting');
    const search = screen.getByLabelText('Search people');
    fireEvent.keyDown(search, { key: 'ArrowDown' });               // Bo, the first row
    fireEvent.change(screen.getByLabelText('Office'), { target: { value: 'Hyderabad Office' } });
    expect([...document.querySelectorAll('.dir-row')].map((r) => r.textContent).join(' ')).not.toContain('Bo Boss');
    expect(document.querySelector('.dir-row.is-focused')).toBeNull();
    fireEvent.keyDown(search, { key: 'Enter' });                   // nobody is under the cursor now
    expect(document.querySelector('.dir-row.is-active')).toBeNull();
    expect(screen.getByText('Pick a person')).toBeTruthy();
  });

  it('keeps the title on a phone row and puts the shift pill beside it', async () => {
    // vitest.setup.js's matchMedia never matches; this one matches the
    // Directory's phone breakpoint so the rows take their phone layout.
    const real = window.matchMedia;
    window.matchMedia = (q) => ({
      matches: /max-width:\s*820px/.test(q), media: q, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
    });
    try {
      render(<Directory />);
      expect(await screen.findByText('Accounting')).toBeTruthy();
      const rows = document.querySelectorAll('.dir-row');
      expect(rows[1].textContent).toContain('Analyst');            // Sam's title stays (it used to give way to the pill)
      expect(rows[1].textContent).toContain('On Shift');
      expect(rows[2].textContent).toContain('Tech');
      expect(rows[2].textContent).toContain('Off Today');
      expect(await screen.findByText('On a Call')).toBeTruthy();  // Bo's Teams status lands on his title line
      expect(rows[0].textContent).toContain('Controller');
    } finally {
      window.matchMedia = real;
    }
  });

  it('keeps the completeness chip behind Manage when the server sends gaps', async () => {
    payload = { ...payload, gaps: { manager: ['bo@x.com'], department: [], jobTitle: [], photo: ['bo@x.com', 'sam@x.com', 'lee@x.com'], officePhone: [], departmentLead: ['IT'] } };
    render(<Directory />);
    fireEvent.click(await screen.findByText('Manage'));
    expect(screen.getByText('5 to complete')).toBeTruthy();
    expect(screen.getByText('Directory Completeness')).toBeTruthy();
    expect(screen.getByText('Department without a lead')).toBeTruthy();
    fireEvent.click(screen.getByText('5 to complete'));               // the chip folds the panel
    expect(screen.queryByText('Directory Completeness')).toBeNull();
    fireEvent.click(screen.getByText('Done'));
    expect(screen.queryByText(/to complete/)).toBeNull();
  });
});
