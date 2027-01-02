import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// A company's Main Phone is the one phone box (Neil, 12/29/2026): it opens
// whole, its code starts at the company's country, and a number nobody typed
// in is sent exactly as it is stored.

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ hrTeam: false, hrScope: null, can: () => true, canAccessModule: () => true, myEmail: 'hr@x.com', myLevel: 5,
    myRole: 'administrator', myGrantedModules: new Map([['hr', 'full']]), isExternal: false }),
}));
const fn = {};
vi.mock('../api', () => {
  const api = new Proxy({}, { get: (_, key) => (...args) => (fn[key] ? fn[key](...args) : Promise.resolve([])) });
  return { api, default: api };
});

const { CompanySetupPage } = await import('../components/settings/CompanySetup');

afterEach(() => { cleanup(); for (const k of Object.keys(fn)) delete fn[k]; });

const open = (entity) => {
  fn.updateEntity = vi.fn(() => Promise.resolve({}));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CompanySetupPage entities={[entity]} entityId={entity.id} tabs={['overview']} onChangedEntities={() => Promise.resolve()} onChangedSites={() => {}} toastOk={() => {}} toastErr={() => {}} />
    </QueryClientProvider>,
  );
};
const save = async () => {
  fireEvent.click(screen.getByRole('button', { name: /Save/ }));
  await waitFor(() => expect(fn.updateEntity).toHaveBeenCalledTimes(1));
  return fn.updateEntity.mock.calls[0][1];
};

describe('Company Setup - Main Phone', () => {
  it('opens the stored number in the phone box and leaves it as stored when nobody typed in it', async () => {
    open({ id: 'co1', name: 'Greens India', country: 'IN', mainPhone: '9876543210', mainPhoneType: 'phone' });
    const box = await screen.findByLabelText('Main Phone');
    expect(screen.getByLabelText('Main Phone Country Code').value).toBe('+91');   // the company's country
    expect(box.value).toBe('98765 43210');
    fireEvent.change(screen.getByDisplayValue('Greens India'), { target: { value: 'Greens India Pvt' } });
    expect(await save()).toEqual({ name: 'Greens India Pvt' });      // only what changed is sent (01/01/2027)
  });

  it('a number typed is saved in the standard form, with its code', async () => {
    open({ id: 'co2', name: 'Greens Co', country: 'US', mainPhone: '+1 7003313331', mainPhoneType: 'phone' });
    const box = await screen.findByLabelText('Main Phone');
    expect(box.value).toBe('(700) 331-3331');
    fireEvent.change(box, { target: { value: '9494003330' } });
    expect((await save()).main_phone).toBe('+1 (949) 400-3330');
  });
});
