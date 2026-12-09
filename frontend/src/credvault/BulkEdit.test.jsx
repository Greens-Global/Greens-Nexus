// Passwords - Edit Several (Ankush, 12/08/2026): every field starts as "Leave
// As It Is", only what is set is sent, and Company / Department go through the
// add form's own picker.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const calls = { cvAudienceOptions: vi.fn() };
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_t, k) => (...a) => (calls[k] ? calls[k](...a) : Promise.resolve({})) }) }));
vi.mock('../tasks/components', () => ({
  Modal: ({ title, children, footer }) => <div role="dialog" aria-label={title}>{children}{footer}</div>,
  PersonSelect: ({ value, onChange, placeholder, people }) => (
    <select aria-label={placeholder} data-people={people.map((p) => p.email).join(',')} value={value || ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>{people.map((p) => <option key={p.email} value={p.email}>{p.name}</option>)}
    </select>
  ),
  PersonMultiSelect: () => null, DateField: () => null,
  ChipMultiSelect: ({ value, onChange, options }) => (
    <div>{options.map((o) => (
      <button key={o.id} type="button" aria-pressed={value.includes(o.id)}
        onClick={() => onChange(value.includes(o.id) ? value.filter((x) => x !== o.id) : [...value, o.id])}>{o.label}</button>
    ))}</div>
  ),
}));

const { default: BulkEditModal, bulkPatch } = await import('./BulkEdit');
const { resetAudienceOptions } = await import('./CredentialForm');

const CREDS = ['Stripe', 'GoDaddy', 'Hostinger', 'Canva', 'Zoom'].map((name, i) => ({ id: `c${i}`, name }));
const PEOPLE = [{ email: 'ben@x.com', name: 'Ben Builder' }, { email: 'amy@x.com', name: 'Amy Admin' }];
const OPTIONS = { companies: [{ id: 'co-a', name: 'Greens' }, { id: 'co-b', name: 'Oversite' }],
  departments: [{ name: 'IT', companyId: 'co-a' }, { name: 'IT', companyId: 'co-b' }, { name: 'Accounting', companyId: 'co-a' }], groups: [{ id: 'g1', name: 'Night Crew', departments: ['IT'] }] };
const companies = () => within(document.querySelector('[data-scope="companies"]'));
const depts = () => within(document.querySelector('[data-scope="departments"]'));

beforeEach(() => {
  resetAudienceOptions();
  calls.cvAudienceOptions.mockReset();
  calls.cvAudienceOptions.mockResolvedValue(OPTIONS);
});

describe('bulkPatch', () => {
  const blank = { tier: '', type: '', siteId: '', rotationMax: '', owner: '', backupOwner: '' };
  it('sends only the fields that were set', () => {
    expect(bulkPatch(blank, false, [], [])).toEqual({});
    expect(bulkPatch({ ...blank, tier: 'High', rotationMax: '180', backupOwner: 'ben@x.com' }, false, [], [])).toEqual({ tier: 'High', rotationMax: 180, backupOwner: 'ben@x.com' });
    expect(bulkPatch({ ...blank, siteId: '-' }, false, [], [])).toEqual({ siteId: '' });          // Not Site Specific clears the location
    expect(bulkPatch({ ...blank, siteId: 's1' }, false, [], [])).toEqual({ siteId: 's1' });
  });
  it('the first department picked is the home; all departments of a company keeps the home department', () => {
    const rows = [{ kind: 'department', value: 'co-b:IT', level: 'open', label: 'x' }, { kind: 'department', value: 'co-a:IT', level: 'open', label: 'y' }];
    expect(bulkPatch(blank, true, rows, ['co-a', 'co-b'])).toEqual({ scope: [{ kind: 'department', value: 'co-b:IT', level: 'open' }, { kind: 'department', value: 'co-a:IT', level: 'open' }], companyId: 'co-b', dept: 'IT' });
    expect(bulkPatch(blank, true, [{ kind: 'company', value: 'co-a', level: 'open' }], ['co-a'])).toEqual({ scope: [{ kind: 'company', value: 'co-a', level: 'open' }], companyId: 'co-a' });
  });
});

describe('Edit Several', () => {
  it('nothing is sent until something is set; names the logins it will change', async () => {
    const onSave = vi.fn();
    render(<BulkEditModal creds={CREDS} people={PEOPLE} onClose={() => {}} onSave={onSave} />);
    expect(screen.getByRole('dialog', { name: 'Edit 5 Logins' })).toBeTruthy();
    expect(screen.getByText(/Stripe, GoDaddy, Hostinger, Canva and 1 more\. Only what you set here changes/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Update 5 Logins' }).disabled).toBe(true);
    expect(['Tier', 'Type', 'Location', 'Rotate every'].map((n) => screen.getByRole('combobox', { name: n }).value)).toEqual(['', '', '', '']);
    // Company and Department are in sight from the start (12/09/2026), Department waiting for a company
    await waitFor(() => expect(companies().getByRole('button', { name: 'Greens' })).toBeTruthy());
    expect(document.querySelector('[data-scope="departments-waiting"]').textContent).toBe('Leave As It Is - pick a company first');
    expect(screen.getByRole('button', { name: 'Update 5 Logins' }).disabled).toBe(true);
  });
  it('sets several fields at once and sends only those', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<BulkEditModal creds={CREDS.slice(0, 2)} people={PEOPLE} onClose={() => {}} onSave={onSave} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Tier' }), { target: { value: 'Critical' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Rotate every' }), { target: { value: '60' } });
    fireEvent.change(screen.getAllByRole('combobox', { name: 'Leave As It Is' })[0], { target: { value: 'amy@x.com' } });   // Owner
    expect(screen.getAllByRole('combobox', { name: 'Leave As It Is' })[1].getAttribute('data-people')).toBe('ben@x.com');   // the owner cannot also be the backup
    fireEvent.click(screen.getByRole('button', { name: 'Update 2 Logins' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ tier: 'Critical', rotationMax: 60, owner: 'amy@x.com' }));
  });
  it('Company and Department are picked right on the sheet; several companies are filed at once', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<BulkEditModal creds={CREDS.slice(0, 3)} people={PEOPLE} onClose={() => {}} onSave={onSave} />);
    await waitFor(() => expect(companies().getByRole('button', { name: 'Greens' })).toBeTruthy());
    fireEvent.click(companies().getByRole('button', { name: 'Greens' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update 3 Logins' }));       // a company with no department yet
    expect(screen.getByText('Pick at least one department, or All.')).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(companies().getByRole('button', { name: 'Oversite' }));
    expect(document.querySelector('[data-scope="groups"]')).toBeNull();             // Access Groups are not part of a bulk edit
    fireEvent.click(depts().getByRole('button', { name: 'IT · Greens' }));
    fireEvent.click(depts().getByRole('button', { name: 'IT · Oversite' }));
    // Adding is the start: each login keeps what it has, so no home company or department is sent
    expect(screen.getByRole('button', { name: 'Add to What Each Login Has' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Update 3 Logins' }));
    const scope = [{ kind: 'department', value: 'co-a:IT', level: 'open' }, { kind: 'department', value: 'co-b:IT', level: 'open' }];
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith({ scope, scopeMode: 'add' }));
  });
  it('Replace moves each login to the first company and department picked', async () => {
    const onSave = vi.fn().mockResolvedValue({});
    render(<BulkEditModal creds={CREDS.slice(0, 3)} people={PEOPLE} onClose={() => {}} onSave={onSave} />);
    await waitFor(() => expect(companies().getByRole('button', { name: 'Greens' })).toBeTruthy());
    fireEvent.click(companies().getByRole('button', { name: 'Greens' }));
    fireEvent.click(depts().getByRole('button', { name: 'IT' }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace What Each Login Has' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update 3 Logins' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ scope: [{ kind: 'department', value: 'co-a:IT', level: 'open' }], companyId: 'co-a', dept: 'IT' }));
  });
  it('a refusal stays on the sheet with the reason', async () => {
    const onSave = vi.fn().mockRejectedValue({ detail: { message: 'You can file a login under your own department only.' } });
    render(<BulkEditModal creds={CREDS.slice(0, 1)} people={PEOPLE} onClose={() => {}} onSave={onSave} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Type' }), { target: { value: 'API key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update 1 Login' }));
    // by its words: the company picker's loader is a status too while it loads
    expect((await screen.findByText('You can file a login under your own department only.')).getAttribute('role')).toBe('status');
    expect(screen.getByRole('button', { name: 'Update 1 Login' }).disabled).toBe(false);
  });
});
