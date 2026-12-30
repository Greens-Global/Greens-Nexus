import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// The People review (12/29/2026), the pieces Settings and a person's Work
// Logs tab draw from the split-out Settings and People files: deleting a department or a location is a
// press and hold (neither can be brought back), a failed Location Library
// read says so, a group manager that did not save goes back to who it was,
// and Work Logs says when its read failed and drops an older range's answer.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: null, can: () => true, canAccessModule: () => true, myEmail: 'hr@x.com', myLevel: 5,
    myRole: 'administrator', myGrantedModules: new Map([['hr', 'full']]), isExternal: false }),
}));
// The people picker as one button that picks Pat, and the date box as a plain field.
vi.mock('../tasks/components', async (importOriginal) => ({
  ...(await importOriginal()),
  PersonSelect: ({ value, onChange, ariaLabel }) => <button type="button" data-value={value || ''} onClick={() => onChange('pat@x.com')}>{ariaLabel}</button>,
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value || ''} onChange={(e) => onChange(e.target.value)} />,
}));
const fn = {};
vi.mock('../api', () => {
  const api = new Proxy({}, { get: (_, key) => (...args) => (fn[key] ? fn[key](...args) : Promise.resolve([])) });
  return { api, default: api };
});

const { CompanyDepartments, CompanySetupPage } = await import('../components/settings/CompanySetup');
const { WorkSiteLibrary } = await import('../components/settings/WorkSites');
const { WorkLogsSection } = await import('../people/WorkLogsSection');
const { DialogHost } = await import('../ui/dialog');
const { HOLD_MAJOR_MS } = await import('../ui/HoldButton');

afterEach(() => { cleanup(); for (const k of Object.keys(fn)) delete fn[k]; vi.useRealTimers(); });

const withHost = (ui) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <DialogHost />
    {ui}
  </QueryClientProvider>,
);
// Press and hold the dialog's button: short of the hold nothing runs, the full hold does.
async function holdThrough(name, ran) {
  const hold = await screen.findByRole('button', { name: `${name}, press and hold` });
  vi.useFakeTimers();
  fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
  act(() => { vi.advanceTimersByTime(HOLD_MAJOR_MS - 400); });
  fireEvent.pointerUp(hold, { pointerId: 1 });
  expect(ran).not.toHaveBeenCalled();
  fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
  await act(async () => { vi.advanceTimersByTime(HOLD_MAJOR_MS); });
}

describe('Delete Department', () => {
  it('is a press and hold', async () => {
    fn.getCompanyDepartments = () => Promise.resolve([{ id: 'd1', name: 'Estimating' }]);
    const del = vi.fn(() => Promise.resolve([]));
    fn.deleteCompanyDepartment = del;
    withHost(<CompanyDepartments entity={{ id: 'co1', name: 'Greens Co' }} toastOk={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Estimating' }));
    expect(await screen.findByText(/^Delete the "Estimating" department\?/)).toBeTruthy();
    expect(screen.getByText('Delete Department')).toBeTruthy();
    await holdThrough('Delete', del);
    expect(del).toHaveBeenCalledWith('co1', 'd1');
    vi.useRealTimers();
    await waitFor(() => expect(screen.queryByText('Estimating')).toBeNull());
  });

  it('a refusal keeps the dialog open with the reason', async () => {
    fn.getCompanyDepartments = () => Promise.resolve([{ id: 'd1', name: 'Estimating' }]);
    const del = vi.fn(() => Promise.reject(new Error('People are still in this department.')));
    fn.deleteCompanyDepartment = del;
    withHost(<CompanyDepartments entity={{ id: 'co1', name: 'Greens Co' }} toastOk={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Estimating' }));
    await holdThrough('Delete', del);
    expect(screen.getByRole('alert').textContent).toBe('People are still in this department.');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('the Location Library', () => {
  const YARD = { id: 's1', name: 'North Yard', address: '1 Yard Rd', companies: [] };

  it('Delete Location is a press and hold', async () => {
    fn.getWorkSites = () => Promise.resolve([YARD]);
    const del = vi.fn(() => Promise.resolve({}));
    fn.deleteWorkSite = del;
    const toastOk = vi.fn();
    withHost(<WorkSiteLibrary toastOk={toastOk} toastErr={() => {}} />);
    await screen.findByText('North Yard');
    fireEvent.click(screen.getByTitle('Delete'));
    expect(await screen.findByText('Delete "North Yard"?')).toBeTruthy();
    await holdThrough('Delete', del);
    expect(del).toHaveBeenCalledWith('s1');
    expect(toastOk).toHaveBeenCalledWith('Location deleted.');
  });

  it('a failed read says so with Retry - never "No locations yet."', async () => {
    let ok = false;
    fn.getWorkSites = () => (ok ? Promise.resolve([YARD]) : Promise.reject(new Error('down')));
    withHost(<WorkSiteLibrary toastOk={() => {}} toastErr={() => {}} />);
    expect(await screen.findByText("Couldn't load locations right now.")).toBeTruthy();
    expect(screen.queryByText('No locations yet.')).toBeNull();
    ok = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('North Yard')).toBeTruthy();
    expect(screen.queryByText("Couldn't load locations right now.")).toBeNull();
  });
});

describe('the Group Manager', () => {
  it('goes back to who it was when the save fails', async () => {
    fn.getGroupManager = () => Promise.resolve({ email: 'old@x.com' });
    fn.setGroupManager = () => Promise.reject(new Error('Only a Super Administrator sets the group manager.'));
    const toastErr = vi.fn();
    withHost(<CompanySetupPage entities={[{ id: 'co1', name: 'Greens Co' }]} onChangedEntities={() => Promise.resolve()} onChangedSites={() => {}} toastOk={() => {}} toastErr={toastErr} />);
    const picker = await screen.findByRole('button', { name: 'Group Manager' });
    await waitFor(() => expect(picker.getAttribute('data-value')).toBe('old@x.com'));
    fireEvent.click(picker);
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('Only a Super Administrator sets the group manager.'));
    expect(screen.getByRole('button', { name: 'Group Manager' }).getAttribute('data-value')).toBe('old@x.com');
  });
});

describe('Work Logs', () => {
  const POST = { id: 'b1', kind: 'bod', date: '2026-10-02', message: 'Morning plan', tasks: '', at: '2026-10-02T13:58:00', punchAt: '', punchTz: null };
  const EMP = { id: 'p1', workEmail: 'p@x.com' };

  it('a failed read says so with Retry - never "Nothing posted"', async () => {
    let ok = false;
    fn.getEmployeeBod = () => (ok ? Promise.resolve({ logs: [POST], closed: {} }) : Promise.reject(new Error('Could not reach the server.')));
    render(<WorkLogsSection employee={EMP} />);
    expect(await screen.findByText('Could not reach the server.')).toBeTruthy();
    expect(screen.queryByText(/Nothing posted and nothing closed/)).toBeNull();
    ok = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Morning plan')).toBeTruthy();
    expect(screen.queryByText('Could not reach the server.')).toBeNull();
  });

  it("an older range's answer that lands late is dropped", async () => {
    const waiting = [];
    fn.getEmployeeBod = () => new Promise((resolve) => { waiting.push(resolve); });
    render(<WorkLogsSection employee={EMP} />);
    await waitFor(() => expect(waiting).toHaveLength(1));                 // the trailing week, still out
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-09-01' } });   // another range: a newer request
    await waitFor(() => expect(waiting).toHaveLength(2));
    await act(async () => { waiting[1]({ logs: [], closed: {} }); });
    expect(await screen.findByText(/Nothing posted and nothing closed/)).toBeTruthy();
    await act(async () => { waiting[0]({ logs: [POST], closed: {} }); });  // the older one lands last
    expect(screen.queryByText('Morning plan')).toBeNull();
    expect(screen.getByText(/Nothing posted and nothing closed/)).toBeTruthy();
  });
});
