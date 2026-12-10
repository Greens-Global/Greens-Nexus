import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

// Certifications (Neil, 12/10/2026): a person's certificate documents, named
// and dated, read in one list - expired first, then expiring soon, then the
// rest, a card a later one replaced at the foot. No licenses section.

const docs = [
  { id: 'a', kind: 'certificate', title: 'CPR', expiresOn: '2027-06-01', createdAt: '2026-06-01T00:00:00Z' },
  { id: 'b', kind: 'certificate', title: 'OSHA 30', expiresOn: '2026-11-30', createdAt: '2025-11-30T00:00:00Z' },
  { id: 'c', kind: 'certificate', title: 'Forklift Operator', expiresOn: '2026-12-20', createdAt: '2025-12-20T00:00:00Z' },
  { id: 'd', kind: 'certificate', title: 'Forklift Operator', expiresOn: '2025-12-20', createdAt: '2024-12-20T00:00:00Z', replaced: true },
  { id: 'e', kind: 'certificate', title: '', fileName: 'scan.pdf', expiresOn: null, createdAt: '2026-01-01T00:00:00Z' },
  { id: 'f', kind: 'offer_letter', title: '', fileName: 'offer.pdf', createdAt: '2026-01-01T00:00:00Z' },
];

const calls = [];
const mode = { fail: false };
vi.mock('../api', () => {
  const api = new Proxy({}, {
    get: (_, key) => (...args) => {
      calls.push([key, args]);
      if (key === 'getEmployeeDocs' && mode.fail) return Promise.reject(new Error('Documents are unavailable.'));
      return Promise.resolve(key === 'getEmployeeDocs' ? docs : {});
    },
  });
  return { api, default: api };
});

const { default: Certifications, certState, sortCerts, certName } = await import('./Certifications');

afterEach(() => { cleanup(); calls.length = 0; mode.fail = false; });

const TODAY = '2026-12-10';

describe('certState', () => {
  it('words each state', () => {
    expect(certState({ expiresOn: '2026-12-01' }, TODAY)).toMatchObject({ words: 'Expired 12/01/2026', tone: 'red' });
    expect(certState({ expiresOn: '2026-12-10' }, TODAY)).toMatchObject({ words: 'Expires today', tone: 'warn' });
    expect(certState({ expiresOn: '2026-12-11' }, TODAY)).toMatchObject({ words: 'Expires 12/11/2026 - in 1 day', tone: 'warn' });
    expect(certState({ expiresOn: '2027-01-09' }, TODAY)).toMatchObject({ tone: 'warn' });
    expect(certState({ expiresOn: '2027-01-10' }, TODAY)).toMatchObject({ words: 'Expires 01/10/2027', tone: 'ink' });
    expect(certState({ expiresOn: '' }, TODAY)).toMatchObject({ words: 'No expiry', tone: 'muted' });
    expect(certState({ expiresOn: '2020-01-01', replaced: true }, TODAY)).toMatchObject({ words: 'Replaced', tone: 'muted' });
  });

  it('names an unnamed card by its file', () => {
    expect(certName({ title: ' ', fileName: 'scan.pdf' })).toBe('scan.pdf');
    expect(certName({ title: 'CPR', fileName: 'scan.pdf' })).toBe('CPR');
  });

  it('puts what needs a look first and replaced cards last', () => {
    const order = sortCerts(docs.filter((d) => d.kind === 'certificate'), TODAY).map((d) => d.id);
    expect(order).toEqual(['b', 'c', 'a', 'e', 'd']);
  });
});

describe('Certifications', () => {
  it('lists only certifications, and offers Add and Edit to an editor', async () => {
    render(<Certifications employeeId="p1" canEdit />);
    await waitFor(() => expect(screen.getByText('OSHA 30')).toBeTruthy());
    expect(screen.queryByText('offer.pdf')).toBeNull();
    expect(screen.getByText('scan.pdf')).toBeTruthy();
    expect(screen.getByText(/Not named yet, Edit to name it/)).toBeTruthy();
    expect(screen.getByText('Replaced')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Add/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit CPR' })).toBeTruthy();
    // Delete lives in the Edit form, never on the row.
    expect(screen.queryByRole('button', { name: /^Delete CPR/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit CPR' }));
    expect(screen.getByRole('button', { name: /^Delete CPR/ })).toBeTruthy();
  });

  it('shows a reader no Add, Edit or Delete', async () => {
    render(<Certifications employeeId="p1" />);
    await waitFor(() => expect(screen.getByText('CPR')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Add/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit CPR' })).toBeNull();
    expect(screen.getByRole('button', { name: 'View the CPR card' })).toBeTruthy();
  });

  it('saves a new name and date through the PATCH', async () => {
    render(<Certifications employeeId="p1" canEdit />);
    await waitFor(() => expect(screen.getByText('CPR')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit scan.pdf' }));
    const box = screen.getByLabelText('Certification name');
    fireEvent.change(box, { target: { value: 'First Aid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some(([k]) => k === 'updateEmployeeDoc')).toBe(true));
    const [, [id, body]] = calls.find(([k]) => k === 'updateEmployeeDoc');
    expect(id).toBe('e');
    expect(body).toEqual({ title: 'First Aid', expires_on: '' });
  });

  it('names its own failed read, never repeating the Documents message', async () => {
    mode.fail = true;
    render(<Certifications employeeId="p1" canEdit />);
    expect(await screen.findByText('Could not load certifications.')).toBeTruthy();
    expect(screen.queryByText('Documents are unavailable.')).toBeNull();
    expect(screen.queryByText('No certifications on file.')).toBeNull();
  });
});
