import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';

// Ticket settings send only what was changed on this screen, so a colleague's
// change made since it opened is never undone; and a list of options can be
// typed, commas and spaces included.

const TOPICS = [
  { label: 'IT', departments: ['it'], topics: [{ name: 'Printer', area: 'hardware' }] },
  { label: 'HR', departments: ['hr'], topics: [{ name: 'Benefits', area: 'general' }] },
  { label: 'Gone', departments: ['gone'], topics: [{ name: 'Old', area: 'general' }] },
];
const api = {
  getTicketTaxonomySettings: () => Promise.resolve(JSON.parse(JSON.stringify({ slaTargetHours: {}, firstResponseHours: {}, helpTopics: TOPICS, typeOrder: null,
    companyField: { enabled: false, companyIds: [] }, types: { bug: { label: 'Bug', fields: [{ key: 'q', label: 'Who', type: 'select', options: ['Yes'] }] } } }))),
  getTicketDepartments: () => Promise.resolve([{ id: 'd1', name: 'IT', companyId: 'c1' }, { id: 'd2', name: 'HR', companyId: 'c1' }]),
  getTicketCompanies: () => Promise.resolve([{ id: 'c1', name: 'Greens' }, { id: 'c2', name: 'Cubby' }]),
  getTicketNotifySettings: () => Promise.resolve({ agentEmails: ['a@x.com'], agentEmailsByCompany: { c1: ['b@x.com'], c2: ['c@x.com'] } }),
  updateTicketTaxonomySettings: vi.fn(() => Promise.resolve({ helpTopics: TOPICS })),
  updateTicketNotifySettings: vi.fn((b) => Promise.resolve({ agentEmails: ['a@x.com'], agentEmailsByCompany: { c1: [], c2: ['c@x.com'], ...b.agentEmailsByCompany } })),
  getTicketSavedReplies: () => Promise.resolve([{ id: 'r1', title: 'Reset', body: '<p>Hi</p>', shared: false, useCount: 0, canEdit: true }]),
  updateTicketSavedReply: vi.fn(() => Promise.resolve({})),
};
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => api[k] || (() => Promise.resolve([])) }) }));
vi.mock('../contexts/RoleContext', async (o) => ({ ...(await o()), useRole: () => ({ myLevel: 4, can: () => true, myGrantedModules: new Set() }) }));
vi.mock('../tasks/components', async (o) => ({ ...(await o()), usePeople: () => [],
  PersonMultiSelect: ({ onChange }) => <button type="button" onClick={() => onChange([])}>Clear the Desk</button> }));
vi.mock('../tasks/RichDescription', async (o) => ({ ...(await o()), default: ({ value, onChange }) => <textarea aria-label="Reply" value={value || ''} onChange={(e) => onChange(e.target.value)} /> }));

const HelpTopics = (await import('./TicketHelpTopicsSettings')).default;
const Desk = (await import('./TicketDeskSettings')).default;
const Taxonomy = (await import('./TicketTaxonomySettings')).default;
const Replies = (await import('./TicketSavedRepliesSettings')).default;
const { dialog } = await import('../ui/dialog');

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); });

describe('ticket settings', () => {
  it('Help Topics sends the department that changed, and no other', async () => {
    render(<HelpTopics />); await settle();
    fireEvent.change(screen.getByDisplayValue('Printer'), { target: { value: 'Printer or Scanner' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(api.updateTicketTaxonomySettings).toHaveBeenCalledWith({ helpTopicsFor: [
      { label: 'IT', departments: ['it'], topics: [{ name: 'Printer or Scanner', area: 'hardware' }] }] });
  });

  it('Service Desk sends one company\'s agents, an empty list to clear them', async () => {
    render(<Desk company="c1" />); await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Clear the Desk' })); await settle();
    expect(api.updateTicketNotifySettings).toHaveBeenCalledWith({ agentEmailsByCompany: { c1: [] } });
  });

  it('a question\'s options can be typed', async () => {
    render(<Taxonomy />); await settle();
    fireEvent.click(screen.getByRole('button', { name: /1 Question/ }));
    const box = screen.getByLabelText('Options for Who');
    for (const ch of ', One User') fireEvent.change(box, { target: { value: box.value + ch } });
    expect(box.value).toBe('Yes, One User');
    fireEvent.change(box, { target: { value: 'Yes,  One User,' } });
    fireEvent.blur(box);
    expect(box.value).toBe('Yes, One User');
  });

  it('a saved reply being written is asked about, and saves from its Save row', async () => {
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValue(false);
    render(<Replies />); await settle();
    fireEvent.click(within(screen.getByTestId('saved-replies-settings')).getAllByRole('button', { name: /Edit/ })[0]);
    expect(screen.getByRole('button', { name: 'Save Reply' }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Password Reset' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /All Saved Replies/ })); });
    expect(ask).toHaveBeenCalled();
    expect(screen.getByDisplayValue('Password Reset')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save Reply' })); });
    expect(api.updateTicketSavedReply).toHaveBeenCalledWith('r1', expect.objectContaining({ title: 'Password Reset' }));
  });
});
