import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Review & Push (12/09/2026, Neil: "it has to work perfectly 100% of the
// time"): a change held because Cubby's rate moved, one Cubby reads back
// differently and one sent with no answer each read as plain words in their
// color on the row's own line (never a pill), with what to do next - Check
// Again on a sent, unconfirmed change; never Mark Entered or Withdraw on one
// that may have landed.
const api = { getOpsCmaReview: vi.fn(), opsCmaCheck: vi.fn(), opsCmaWithdraw: vi.fn(), retryOpsCmaChange: vi.fn(), markOpsCmaEntered: vi.fn(), applyOpsCmaReview: vi.fn() };
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => api[k](...a) }) }));
vi.mock('../../tasks/components', () => ({
  Modal: ({ children }) => <div>{children}</div>,
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value} onChange={(e) => onChange(e.target.value)} />,
  AvatarName: ({ name }) => <span>{name}</span>,
  usePeople: () => [],
}));

const { default: CmaReview } = await import('./CmaReview');
const { dialog } = await import('../../ui/dialog');

const change = (id, status, detail, extra = {}) => ({
  id, requestId: `r-${id}`, kind: 'rate', unitType: `Group ${id}`, groupId: `pg_${id}`, oldWeb: 11450, newWeb: 11950,
  oldStandard: 11400, newStandard: 11900, promo: {}, promoText: '', reason: '', effective: '2026-11-01', affects: '',
  status, needsOwner: false, guardNotes: [], proposedBy: '', proposedAt: '', approverRole: 'ops_manager',
  approvedBy: 'manager@greensglobal.com', approvedAt: '2026-10-20T10:00:00+00:00', sendMode: 'effective', note: '',
  detail, readbackWeb: null, readbackStandard: null, doneBy: '', doneAt: '', revertOf: '', revertedBy: '', revertedAt: '', ...extra,
});

const view = (extra = {}) => ({
  facilityId: 'fac_f', facility: 'Fairfield', name: 'Greens Storage Fairfield', asOf: '2026-10-20',
  rates: [], promos: [], unitTypes: [], roles: { ops_manager: true, owner: false },
  roleLabels: { ops_manager: 'Ops Manager', owner: 'Owner' }, canPropose: true, calculations: {},
  pushOn: true, pushReady: true, pushHere: true, writeConfigured: true, mayPush: true,
  decided: [
    change('held', 'held', "Cubby's rate changed since this was approved (web $115.00, standard $114.00 now, web $114.50, standard $114.00 when approved), so nothing was sent - review it again."),
    change('mismatch', 'mismatch', 'Cubby took the change but reads back web $125.00, standard $119.00.'),
    change('unknown', 'unknown', 'Cubby did not answer, so the change may have landed. Press Check Again.'),
    change('pushed', 'pushed', 'Cubby shows the new rates (read back)', { doneAt: '2026-10-20T11:00:00+00:00', doneBy: 'manager@greensglobal.com' }),
  ],
  ...extra,
});

const row = (name) => screen.getByText(name).closest('tr');

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
});

describe('Review & Push states', () => {
  it('reads held, mismatch and unknown as plain words on the row, with their detail', async () => {
    api.getOpsCmaReview.mockResolvedValue(view());
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    await screen.findByTestId('decided-table');
    const table = screen.getByTestId('decided-table');
    expect(table.querySelector('.status-badge')).toBeNull();
    expect(within(row('Group held')).getByText('Held for Review').style.color).toBe('var(--warn-fg)');
    expect(within(row('Group mismatch')).getByText('Cubby Shows Different Rates').style.color).toBe('var(--bad-fg)');
    expect(within(row('Group unknown')).getByText('Not Confirmed Yet').style.color).toBe('var(--warn-fg)');
    expect(within(row('Group held')).getByText(/changed since this was approved/)).toBeTruthy();
    expect(within(row('Group pushed')).getByText('Pushed to Cubby').style.color).toBe('var(--ok-fg)');
  });

  it('offers Check Again only on a sent, unconfirmed change, and never Mark Entered or Withdraw on an unknown one', async () => {
    api.getOpsCmaReview.mockResolvedValue(view());
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    await screen.findByTestId('decided-table');
    const unknown = row('Group unknown');
    expect(within(unknown).getByRole('button', { name: /Check Group unknown Again/ })).toBeTruthy();
    expect(within(unknown).queryByRole('button', { name: /Entered in Cubby/ })).toBeNull();
    expect(within(unknown).queryByRole('button', { name: /Withdraw/ })).toBeNull();
    expect(within(unknown).queryByRole('button', { name: /Push/ })).toBeNull();
    const mismatch = row('Group mismatch');
    expect(within(mismatch).getByRole('button', { name: /Check Group mismatch Again/ })).toBeTruthy();
    expect(within(mismatch).getByRole('button', { name: /Withdraw/ })).toBeTruthy();
    const held = row('Group held');
    expect(within(held).queryByRole('button', { name: /Check/ })).toBeNull();
    expect(within(held).getByRole('button', { name: /Push Again/ })).toBeTruthy();
    expect(within(held).getByRole('button', { name: /Mark Group held Entered in Cubby/ })).toBeTruthy();
    expect(within(row('Group pushed')).queryByRole('button', { name: /Check|Withdraw|Push/ })).toBeNull();
  });

  it('Check Again reads Cubby and shows the answer', async () => {
    api.getOpsCmaReview.mockResolvedValue(view());
    const after = view();
    after.decided[2] = change('unknown', 'pushed', 'Cubby shows the new rates, confirmed by a later read');
    api.opsCmaCheck.mockResolvedValue(after);
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    await screen.findByTestId('decided-table');
    fireEvent.click(within(row('Group unknown')).getByRole('button', { name: /Check Group unknown Again/ }));
    await waitFor(() => expect(api.opsCmaCheck).toHaveBeenCalledWith('unknown'));
    await waitFor(() => expect(within(row('Group unknown')).getByText('Pushed to Cubby')).toBeTruthy());
  });

  it('a person below Manager sees no Check Again', async () => {
    api.getOpsCmaReview.mockResolvedValue(view({ mayPush: false }));
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    await screen.findByTestId('decided-table');
    expect(screen.queryByRole('button', { name: /Check .* Again/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Push Again/ })).toBeNull();
  });

  it('offers Mark Entered only to someone who may propose (the server asks for an editor)', async () => {
    api.getOpsCmaReview.mockResolvedValue(view({ canPropose: false }));
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    await screen.findByTestId('decided-table');
    expect(within(screen.getByTestId('decided-table')).queryByRole('button', { name: /Entered in Cubby/ })).toBeNull();
    expect(within(row('Group held')).getByRole('button', { name: /Withdraw/ })).toBeTruthy();
  });

  it('an approved promotion can be withdrawn as well as marked entered', async () => {
    const promo = change('promo', 'approved', 'Enter it in Cubby by hand', {
      kind: 'promo_add', unitType: '', promo: { name: 'Fall Special', unitTypes: ["10' x 10'"] }, promoText: '10% off',
    });
    api.getOpsCmaReview.mockResolvedValue(view({ decided: [promo] }));
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    await screen.findByTestId('decided-table');
    const r = screen.getByText('Fall Special').closest('tr');
    expect(within(r).getByRole('button', { name: /Mark Fall Special Entered in Cubby/ })).toBeTruthy();
    expect(within(r).getByRole('button', { name: /Withdraw the promotion Fall Special/ })).toBeTruthy();
    expect(within(r).queryByRole('button', { name: /Push|Check/ })).toBeNull();
  });

  it('a copy that is not production says so in one quiet line and offers no push', async () => {
    api.getOpsCmaReview.mockResolvedValue(view({ pushHere: false, pushReady: false }));
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    expect((await screen.findByTestId('push-not-here')).textContent)
      .toBe('This copy of Nexus does not push to Cubby - push from nexus.greensglobal.com.');
    expect(screen.queryByText(/no Cubby key/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Push Again|Push Now/ })).toBeNull();
  });

  const rate = (extra = {}) => ({ type: 'rate', unitType: '10x10', nowWeb: 11450, newWeb: 11950, nowStandard: 11400, newStandard: 11900, why: 'x', effective: '2027-01-01',
    affects: '', revDelta: 0, notes: [], blocks: [], needsOwner: false, inCubby: false, change: 'Rate Increase', proposedBy: 'a@greensglobal.com', ...extra });

  it('Approve & Push asks with a hold, sends the rates on screen, and keeps one id for a second try', async () => {
    const ask = vi.spyOn(dialog, 'confirm').mockResolvedValueOnce(false).mockResolvedValue(true);
    api.getOpsCmaReview.mockResolvedValue(view({ rates: [rate(), rate({ unitType: '5x5', inCubby: true })], decided: [] }));
    api.applyOpsCmaReview.mockRejectedValueOnce(new Error("Can't reach Nexus")).mockResolvedValue({ results: [], review: view({ decided: [] }) });
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    const go = await screen.findByRole('button', { name: /Approve & Push 1 Change/ });
    fireEvent.click(go);
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask.mock.calls[0][1]).toMatchObject({ hold: true, holdMs: 1800 });
    expect(api.applyOpsCmaReview).not.toHaveBeenCalled();
    fireEvent.click(go);
    expect(await screen.findByText("Can't reach Nexus")).toBeTruthy();
    const first = api.applyOpsCmaReview.mock.calls[0][0];
    expect(first.seen).toEqual({ '10x10': { nowWeb: 11450, newWeb: 11950, nowStandard: 11400, newStandard: 11900 } });
    await waitFor(() => expect(api.getOpsCmaReview).toHaveBeenCalledTimes(2));     // read again: it may have gone through
    fireEvent.click(await screen.findByRole('button', { name: /Approve & Push 1 Change/ }));
    await waitFor(() => expect(api.applyOpsCmaReview).toHaveBeenCalledTimes(2));
    expect(api.applyOpsCmaReview.mock.calls[1][0].request_id).toBe(first.request_id);
    ask.mockRestore();
  });

  it('says a rate is already in Cubby, that a revert is waiting, and that Cubby could not be read', async () => {
    api.getOpsCmaReview.mockResolvedValue(view({ rates: [rate({ inCubby: true })], waiting: ['8x10'], groupsError: 'Cubby is down',
      decided: [change('one', 'entered', '', { revertWaiting: true })] }));
    render(<CmaReview facility={{ id: 'fac_f' }} onSection={() => {}} />);
    expect(await screen.findByText('Already in Cubby - Mark Entered to record it')).toBeTruthy();
    expect(screen.getByText('Revert waiting for approval above')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Revert Group one' })).toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/could not be read \(Cubby is down\), so 8x10/);
  });
});
