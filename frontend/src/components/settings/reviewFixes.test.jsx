import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// The Settings review fixes (01/01/2027), the company and location screens: a
// company form sends only what was changed in it, Delete is a Super
// Administrator's, a location form says it has unsaved work, and a read that
// failed is never "none yet".

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
let role = {};
vi.mock('../../contexts/RoleContext', async (importOriginal) => ({ ...(await importOriginal()), useRole: () => role }));
const fn = {};
vi.mock('../../api', () => {
  const api = new Proxy({}, { get: (_, key) => (...args) => (fn[key] ? fn[key](...args) : Promise.resolve([])) });
  return { api, default: api };
});
const ask = vi.fn();
vi.mock('../../lib/dialogGuard', async (importOriginal) => ({ ...(await importOriginal()), confirmDiscard: () => ask() }));

const { CompanyDepartments, CompanySetupPage } = await import('./CompanySetup');
const { WorkSiteLibrary, CompanyWorkSitesTab } = await import('./WorkSites');
const { QuestionnairesModal } = await import('../Interviews');
const { GroupDirtyContext, makeGroupReporter } = await import('../../lib/groupDirty');

const who = (top) => ({ hrTeam: false, hrScope: null, myLevel: top ? 5 : 4, isGlobalAdmin: top, can: (r) => top || r !== 'owner',
  canAccessModule: () => true, myEmail: 'hr@x.com', myGrantedModules: new Map() });
beforeEach(() => { role = who(true); ask.mockReset(); });
afterEach(() => { cleanup(); for (const k of Object.keys(fn)) delete fn[k]; });
const show = (ui) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const noop = () => {};
const CO = { id: 'co1', name: 'Greens Co', country: 'US', notes: 'Old', hrContactEmail: 'old@x.com', taxId: '12-3', mainPhone: '+1 (949) 400-3330' };
const page = (props) => <CompanySetupPage entities={[CO]} onChangedEntities={() => Promise.resolve()} onChangedSites={noop} toastOk={noop} toastErr={noop} {...props} />;

describe('the company form', () => {
  it('sends only the fields changed in it', async () => {
    fn.updateEntity = vi.fn(() => Promise.resolve({}));
    show(page({ entityId: 'co1', tabs: ['overview'] }));
    const save = await screen.findByRole('button', { name: /Save/ });
    expect(save).toBeDisabled();                          // nothing to save yet
    fireEvent.change(screen.getByDisplayValue('Old'), { target: { value: 'New' } });
    fireEvent.click(save);
    await waitFor(() => expect(fn.updateEntity).toHaveBeenCalledWith('co1', { notes: 'New' }));
  });
});

describe('Delete', () => {
  const offered = async () => {
    fn.getCompanyDepartments = () => Promise.resolve([{ id: 'd1', name: 'Estimating' }]);
    fn.getWorkSites = () => Promise.resolve([{ id: 's1', name: 'North Yard', companies: [] }]);
    show(<><CompanyDepartments entity={CO} toastErr={noop} />{page()}<WorkSiteLibrary toastOk={noop} toastErr={noop} /></>);
    await screen.findByText('Estimating');
    await screen.findByText('North Yard');
    return [screen.queryAllByRole('button', { name: 'Remove Estimating' }).length, screen.queryAllByTitle('Delete').length];
  };
  it('is offered to a Super Administrator', async () => { expect(await offered()).toEqual([1, 2]); });
  it('and to nobody else - the server refuses them', async () => { role = who(false); expect(await offered()).toEqual([0, 0]); });
});

describe('a location form', () => {
  const YARD = { id: 's1', name: 'North Yard', address: '1 Yard Rd', companies: ['co1'], radiusM: 150 };
  const open = async (ui) => {
    fn.getWorkSites = () => Promise.resolve([YARD]);
    fn.getEntities = () => Promise.resolve([CO]);
    const heard = vi.fn();
    show(<GroupDirtyContext.Provider value={makeGroupReporter(heard)}>{ui}</GroupDirtyContext.Provider>);
    fireEvent.click(await screen.findByRole('button', { name: /Edit/ }));
    await screen.findByDisplayValue('North Yard');
    return heard;
  };
  const type = (value) => fireEvent.change(screen.getByDisplayValue(/Yard$|Lot$/), { target: { value } });
  const library = <WorkSiteLibrary toastOk={noop} toastErr={noop} />;
  const own = <CompanyWorkSitesTab entity={CO} sites={[YARD]} onChanged={noop} toastOk={noop} toastErr={noop} />;

  it.each([['the library', library], ['a company', own]])('in %s says it has unsaved work, and how to save it', async (_, ui) => {
    fn.updateWorkSite = vi.fn(() => Promise.resolve({}));
    const heard = await open(ui);
    expect(heard).not.toHaveBeenCalledWith(true, expect.anything());
    type('South Lot');
    await waitFor(() => expect(heard).toHaveBeenLastCalledWith(true, [expect.any(Function)]));
    const save = heard.mock.lastCall[1][0];
    fn.updateWorkSite.mockRejectedValueOnce(new Error('no'));
    expect(await save()).toBe(false);
    expect(await heard.mock.lastCall[1][0]()).toBe(true);
    await waitFor(() => expect(heard).toHaveBeenLastCalledWith(false, []));
  });

  it('Back asks before typed work goes, and only then', async () => {
    await open(library);
    type('South Lot');
    ask.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(screen.getByDisplayValue('South Lot')).toBeInTheDocument();
    type('North Yard');                                   // back as it was: nothing to ask about
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.queryByDisplayValue('North Yard')).toBeNull());
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('a read that failed', () => {
  it("a company's locations say so with Retry", async () => {
    const again = vi.fn();
    show(<CompanyWorkSitesTab entity={CO} sites={null} failed onChanged={again} toastOk={noop} toastErr={noop} />);
    expect(screen.getByText("Couldn't load locations right now.")).toBeInTheDocument();
    expect(screen.queryByText(/No locations for/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(again).toHaveBeenCalled();
  });

  it('the questionnaires say so with Retry, and New waits for the list', async () => {
    let ok = false;
    fn.ivTemplates = () => (ok ? Promise.resolve([{ id: 't1', name: 'Analyst', questions: [], roleIds: [] }]) : Promise.reject(new Error('down')));
    fn.hiringAllRoles = () => Promise.resolve({ roles: [] });
    show(<QuestionnairesModal onClose={noop} toastOk={noop} toastErr={noop} />);
    expect(await screen.findByText("Couldn't load the questionnaires right now.")).toBeInTheDocument();
    expect(screen.queryByText(/No questionnaires yet/)).toBeNull();
    expect(screen.queryByRole('button', { name: /New Questionnaire/ })).toBeNull();
    ok = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Analyst')).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load the questionnaires right now.")).toBeNull();
  });
});
