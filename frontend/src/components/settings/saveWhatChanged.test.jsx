import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Settings review, 01/01/2027: a form sends only what was changed on it, so a
// page left open never puts back what somebody else saved; words typed and
// not saved are asked about; and what only a Super Administrator may change
// is read only for everyone else.

const api = {};
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => api[k] || (() => Promise.resolve([])) }) }));
const role = { myLevel: 4, isGlobalAdmin: true, can: () => true, canAccessModule: () => true };
vi.mock('../../contexts/RoleContext', async (o) => ({ ...(await o()), useRole: () => role }));

const { default: ReminderSettingsPanel, beforeLabel } = await import('../ReminderSettingsPanel');
const { default: LocationGroupsSettings } = await import('../../marketing/settings/LocationGroupsSettings');
const { default: UnitClasses } = await import('../../operations/UnitClasses');
const { CustomFieldsAdminModal } = await import('../../inventory/admin/CustomFieldsAdminModal');
const { default: TicketNotifySettings } = await import('../../tickets/TicketNotifySettings');
const { default: TicketTaxonomySettings } = await import('../../tickets/TicketTaxonomySettings');
const { GroupDirtyContext, makeGroupReporter } = await import('../../lib/groupDirty');

beforeEach(() => { Object.keys(api).forEach((k) => delete api[k]); role.isGlobalAdmin = true; });

describe('a save sends only what changed', () => {
  it('reminders: the one field of the one reminder', async () => {
    const config = { visa: { enabled: true, daysBefore: [30, 7] }, starter: { enabled: true, daysBefore: [7] } };
    const save = vi.fn(async () => ({ config, defaults: config, canEdit: true }));
    const rows = ['visa', 'starter'].map((key) => ({ key, title: key, what: '', who: '', lists: [{ field: 'daysBefore', label: 'Before', min: 0, format: beforeLabel }] }));
    render(<ReminderSettingsPanel load={async () => ({ config, defaults: config, canEdit: true })} save={save} rows={rows} intro="" lockedNote="" />);
    fireEvent.click(await screen.findByRole('switch', { name: 'starter reminders' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ config: { starter: { enabled: false } } }));
  });

  it('location groups: which ones were changed and which were removed', async () => {
    const G = (id, name) => ({ id, name, places: ['A'], departments: [] });
    api.getMarketingGroups = async () => ({ groups: [G('1', 'Storage'), G('2', 'Medical'), G('3', 'Other')], places: ['A'], departments: [] });
    api.saveMarketingGroupChanges = vi.fn(async (groups) => ({ groups, places: ['A'], departments: [] }));
    render(<LocationGroupsSettings />);
    fireEvent.change(await screen.findByDisplayValue('Storage'), { target: { value: 'Self Storage' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove Other' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.saveMarketingGroupChanges).toHaveBeenCalled());
    const [groups, moved] = api.saveMarketingGroupChanges.mock.calls[0];
    expect(groups.map((g) => g.name)).toEqual(['Self Storage', 'Medical']);
    expect(moved).toEqual({ changed: ['1'], deleted: ['3'] });
  });

  it('ticket types: an approval switch keeps the questions a colleague just changed', async () => {
    const cfg = (label) => ({ slaTargetHours: {}, firstResponseHours: {}, typeOrder: null, helpTopics: [],
      companyField: { enabled: false, companyIds: ['c1'] }, types: { bug: { label, fields: [], requiresApproval: false } } });
    api.getTicketTaxonomySettings = vi.fn().mockResolvedValueOnce(cfg('Bug')).mockResolvedValue(cfg('Defect'));
    api.updateTicketTaxonomySettings = vi.fn(async () => cfg('Defect'));
    render(<TicketTaxonomySettings />);
    fireEvent.click(await screen.findByRole('switch', { name: /^Requires Approval: (Bug|Problem|Report)/ }));
    await waitFor(() => expect(api.updateTicketTaxonomySettings).toHaveBeenCalledWith({ types: { bug: { label: 'Defect', fields: [], requiresApproval: true } } }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Let the requester choose the company' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('switch', { name: 'Let the requester choose the company' }));
    await waitFor(() => expect(api.updateTicketTaxonomySettings).toHaveBeenLastCalledWith({ companyField: { enabled: true } }));
  });
});

it('Unit Rules says it holds unsaved words, and its save answers true', async () => {
  const seen = vi.fn();
  api.saveOpsUnitClasses = vi.fn(async () => ({}));
  render(
    <GroupDirtyContext.Provider value={makeGroupReporter(seen)}>
      <UnitClasses rules={{ mailbox: ['mailbox'], excluded: ['deactivated'] }} canEdit />
    </GroupDirtyContext.Provider>);
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  expect(seen).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(/Mailbox when/), { target: { value: 'mailbox, po box' } });
  await waitFor(() => expect(seen).toHaveBeenLastCalledWith(true, [expect.any(Function)]));
  const [[save]] = [seen.mock.lastCall[1]];
  await expect(save()).resolves.toBe(true);
  expect(api.saveOpsUnitClasses).toHaveBeenCalledWith({ mailbox: ['mailbox', 'po box'], excluded: ['deactivated'] });
  await waitFor(() => expect(seen).toHaveBeenLastCalledWith(false, []));
});

it('a custom field can be limited to a type the company added', async () => {
  api.getItemTypesNow = async () => ['Tools', 'Golf Carts', 'Other'];
  render(<CustomFieldsAdminModal fields={[]} onClose={() => {}} />);
  expect(await screen.findByRole('option', { name: 'Golf Carts only' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'Furniture only' })).toBeNull();
});

it('Ticket Administrator and Email to Ticket are read only for anyone but a Super Administrator', async () => {
  const cfg = { fromMailbox: '', ticketAdminEmail: 'desk@x.com', defaultCc: [], replyTo: '', logoUrl: '', autoCloseDays: 7, enabledEvents: {},
    inboundEnabled: true, inboundMailbox: 'support@x.com', inboundDefaultDepartment: {} };
  api.getTicketNotifySettings = async () => cfg;
  api.updateTicketNotifySettings = vi.fn(async () => cfg);
  const locked = () => [screen.getByDisplayValue('desk@x.com').readOnly, screen.getByDisplayValue('support@x.com').readOnly, screen.getByRole('button', { name: 'Email to Ticket' }).disabled];
  const first = render(<TicketNotifySettings />);
  await screen.findByDisplayValue('desk@x.com');
  expect(locked()).toEqual([false, false, false]);
  first.unmount();
  role.isGlobalAdmin = false;
  render(<TicketNotifySettings />);
  await screen.findByDisplayValue('desk@x.com');
  expect(locked()).toEqual([true, true, true]);
});
