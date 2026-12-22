import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// AMA, change request 13 (Charmi, Oct 22 call): the other side of each line on
// the first screen, Notes typed in the grid, and the GL reclass - the answerer
// picks the GL and a vendor or customer, it waits for the bookkeeper, and only
// the bookkeeper approves and pushes it.

const ME = 'neil@greensglobal.com';
const E1 = '11111111-1111-4111-8111-111111111111';
const E2 = '22222222-2222-4222-8222-222222222222';
const line = (over = {}) => ({
  id: 'line:L1', kind: 'line', entityCode: '12001', entryId: E1, entryNo: 'IA-1294340', lineId: 'L1', accountNo: '63501', accountTitle: '? Ask My Accountant',
  date: '2026-09-30', debit: 3000, credit: 0, amount: 3000, description: 'DDA Withdrawal', memo: '', party: '', journal: 'IA', source: 'ama', status: 'Open',
  question: '', askedBy: '', accountant: '', reclassed: false, lastReplyAt: '', replies: 0, department: '4100 Storage', departmentId: '4100', vendor: '', note: '', reclass: null, ...over,
});
const items = (over = {}) => ({
  from: '2025-10-22', to: '2026-10-22', entity: '', accounts: [{ code: '63501', title: '? Ask My Accountant' }], autoDetected: true, ledgerError: null, canEdit: false, me: ME,
  rows: [line(), line({ id: 'line:L2', lineId: 'L2', entryId: E2, entryNo: 'IA-1293973', amount: -2000, debit: 0, credit: 2000, description: 'ZELLE from DINA' })],
  counts: { Open: 2, Answered: 0, Resolved: 0, All: 2 }, isBookkeeper: false, pushToIntacct: false, ...over,
});
const offsets = {
  [E1]: { offsets: [{ accountNo: '11000', accountTitle: 'Chase Checking', entityCode: '12001', amount: -2500 }, { accountNo: '11050', accountTitle: 'Wells Checking', entityCode: '12001', amount: -500 }], hidden: 0 },
  [E2]: { offsets: [{ accountNo: '11050', accountTitle: 'Wells Checking', entityCode: '30001', amount: 2000 }], hidden: 0 },
};
const review = (over = {}) => ({
  id: 'R1', lineRef: 'L1', status: 'Awaiting Bookkeeper', reclassRef: 'R-0a1b2c3d', toAccount: '61000', toAccountTitle: 'Repairs', partyKind: '', partyId: '', partyName: '',
  reclassMemo: '', proposedBy: ME, proposedByName: 'Neil K', proposedAt: '2026-10-23T15:00:00Z', reviewNote: '', approvedBy: '', approvedAt: '', pushMode: '', intacctRef: '', pushError: '', history: [], note: '', ...over,
});

// The house dialog: a live push is a press-and-hold confirm (11/11/2026, picture 10).
const held = vi.hoisted(() => []);
vi.mock('../../ui/dialog', () => ({ dialog: {
  confirm: vi.fn(async (msg, o = {}) => { held.push({ msg, hold: !!o.hold }); if (o.onConfirm) await o.onConfirm(); return true; }),
  alert: vi.fn(async () => {}), undo: vi.fn() } }));
vi.mock('../../api', () => ({
  api: {
    getAskItems: vi.fn(),
    getAskOffsets: vi.fn(),
    getAskGlAccounts: vi.fn(async () => ({ accounts: [{ code: '11000', title: 'Chase Checking' }, { code: '61000', title: 'Repairs' }, { code: '40100', title: 'Rental Income' }] })),
    getAccountingDimensionValues: vi.fn(async (kind) => ({ values: kind === 'department' ? [{ code: '4100', name: 'Storage' }, { code: '5200', name: 'Construction' }] : [] })),
    getAccountingPartners: vi.fn(async (kind) => ({ partners: kind === 'customer' ? [{ id: 'C100', name: 'Client Co', displayName: 'Client Co' }] : [{ id: 'V01812', name: 'Greens Global, Inc.', displayName: 'Greens Global, Inc.' }] })),
    saveAskNote: vi.fn(),
    proposeAskReclass: vi.fn(),
    pushAskReclass: vi.fn(),
    previewAskPush: vi.fn(),
    pushAskBatch: vi.fn(),
    getAskPushLog: vi.fn(async () => ({ log: [] })),
    sendBackAskReclass: vi.fn(),
    exportAskReclasses: vi.fn(),
    getAskThread: vi.fn(),
    getAskSettings: vi.fn(async () => ({})),
    getPeopleDirectory: vi.fn(async () => []),
    getAccountingLocations: vi.fn(async () => ({ entities: [] })),
    getAccountingPrefs: vi.fn(async () => ({ prefs: {} })),
    saveAccountingPrefs: vi.fn(async () => ({})),
  },
}));

import AskAccountantTab from './AskAccountantTab';
import { NoteCell, ReclassDialog, glMatches, lineBody, otherSideText, pickOffsets, reclassLabel, sideFor } from './AmaReclass';
import { amaFiltersFrom, amaSearchFor } from './AskAccountantTab';
import { api } from '../../api';
import { resetAccountingPrefs } from './prefs';

beforeEach(() => {
  vi.clearAllMocks();
  resetAccountingPrefs();
  try { localStorage.clear(); } catch { /* private mode */ }
  api.getAskItems.mockImplementation(async () => items());
  api.getAskOffsets.mockImplementation(async (ids) => ({ offsets: Object.fromEntries(ids.filter((i) => offsets[i]).map((i) => [i, offsets[i]])), errors: {} }));
});

describe('the other side (pure)', () => {
  it('picks the opposite side, largest first, never the row\'s own account', () => {
    const side = pickOffsets(line(), offsets[E1], 'largest');
    expect(side.shown.map((o) => o.accountNo)).toEqual(['11000']);
    expect(side.all.map((o) => o.accountNo)).toEqual(['11000', '11050']);
    expect(pickOffsets(line(), offsets[E1], 'all').shown).toHaveLength(2);
    expect(otherSideText(side)).toBe('11000 Chase Checking; 11050 Wells Checking');
    // Nothing on the opposite side: every other account.
    expect(pickOffsets(line({ amount: -5 }), offsets[E1]).all).toHaveLength(2);
    expect(pickOffsets(line({ accountNo: '11000' }), offsets[E1]).all.map((o) => o.accountNo)).toEqual(['11050']);
    expect(pickOffsets(line(), undefined)).toBeNull();
    expect(pickOffsets(line(), { error: 'Outside your accounting access.' }).error).toBeTruthy();
    expect(sideFor(line({ entryId: '' }), {})).toEqual({ error: '', shown: [], all: [] });
  });

  it('names an account once when the entry has it in two entities', () => {
    const entry = { offsets: [
      { accountNo: '22201', accountTitle: 'Chase Reserve', entityCode: '100', amount: -60 },
      { accountNo: '22201', accountTitle: 'Chase Reserve', entityCode: '200', amount: -40 },
    ] };
    const side = pickOffsets(line(), entry, 'all');
    expect(side.all).toEqual([{ accountNo: '22201', accountTitle: 'Chase Reserve', entityCode: '100, 200', amount: -100 }]);
    expect(otherSideText(side)).toBe('22201 Chase Reserve');
  });

  it('builds the line the server keys and the status label', () => {
    expect(lineBody(line({ departmentId: '', department: '4300 Real Estate' }))).toMatchObject({ entityCode: '12001', lineId: 'L1', amount: 3000, departmentId: '4300', description: 'DDA Withdrawal' });
    expect(reclassLabel(review())).toBe('Awaiting Bookkeeper');
    expect(reclassLabel(review({ readyToPush: true }))).toBe('Ready to Push');   // a bookkeeper's own change (Neil, 12/17/2026)
    expect(reclassLabel(review({ status: 'Pushed', pushMode: 'intacct' }))).toBe('Pushed To Intacct');
    expect(reclassLabel(review({ status: 'Pushed', pushMode: 'import' }))).toBe('Approved For Import');
    expect(reclassLabel(review({ status: 'Pushed', pushMode: 'edit' }))).toBe('Edited In Intacct');
  });
});

describe('AMA grid (CR-13)', () => {
  it('shows the other side on the first screen without opening the entry', async () => {
    render(<AskAccountantTab />);
    const tr = (await screen.findByText('DDA Withdrawal')).closest('tr');
    await waitFor(() => expect(within(tr).getByText('Chase Checking')).toBeTruthy());
    // Neil, 23 Oct: "Show all offsetting accounts" - every one, no "+1 more".
    expect(within(tr).getByText(/Wells Checking/)).toBeTruthy();
    expect(within(tr).queryByText(/\+1 more/)).toBeNull();
    expect(api.getAskOffsets).toHaveBeenCalledTimes(1);
    expect(api.getAskOffsets.mock.calls[0][0].sort()).toEqual([E1, E2].sort());
    const tr2 = screen.getByText('ZELLE from DINA').closest('tr');
    expect(within(tr2).getByText('Wells Checking')).toBeTruthy();
  });

  it('saves Notes typed in the grid without opening the row', async () => {
    api.saveAskNote.mockImplementation(async (b) => review({ status: '', note: b.note }));
    render(<AskAccountantTab />);
    const box = await screen.findByRole('textbox', { name: 'Note for IA-1294340' });
    fireEvent.click(box);
    fireEvent.change(box, { target: { value: 'Paid the laborers' } });
    fireEvent.blur(box);
    await waitFor(() => expect(api.saveAskNote).toHaveBeenCalledWith(expect.objectContaining({ lineId: 'L1', entityCode: '12001', note: 'Paid the laborers' })));
    expect(screen.queryByRole('dialog', { name: 'Ask My Accountant Line' })).toBeNull();
    expect(await screen.findByDisplayValue('Paid the laborers')).toBeTruthy();
  });

  // Neil, 12/02/2026: "all fields can be edited and a proposed change can be
  // reviewed by the accountant and then made" - the vendor is a field like any other.
  it('the answerer picks the GL and a vendor; it waits for the bookkeeper, no push', async () => {
    api.proposeAskReclass.mockImplementation(async (b) => review({ toAccount: b.toAccount, fields: b.fields }));
    render(<AskAccountantTab />);
    // The cell takes a typed GL (12/17/2026); the sheet with every field is behind More.
    fireEvent.click((await screen.findAllByRole('button', { name: 'More changes to IA-1294340' }))[0]);
    const dlg = await screen.findByRole('dialog', { name: 'Change This Line' });
    expect(within(dlg).queryByRole('button', { name: /Approve/ })).toBeNull();
    fireEvent.change(within(dlg).getByLabelText('GL Account'), { target: { value: 'repa' } });
    fireEvent.click(await within(dlg).findByRole('option', { name: /61000/ }));
    fireEvent.change(within(dlg).getByLabelText('Vendor'), { target: { value: 'gre' } });
    fireEvent.click(await within(dlg).findByRole('option', { name: /V01812/ }));
    expect(within(dlg).getByRole('button', { name: 'Keep the vendor as it is' })).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Send To Bookkeeper' }));
    await waitFor(() => expect(api.proposeAskReclass).toHaveBeenCalledWith(expect.objectContaining({
      lineId: 'L1', toAccount: '61000', partyKind: '', fields: { vendor: { id: 'V01812', name: 'Greens Global, Inc.' } } })));
    expect(await within(dlg).findByText(/This change is with the bookkeeper/)).toBeTruthy();
    expect(within(dlg).getByText(/V01812 Greens Global, Inc\./)).toBeTruthy();
    expect(within(dlg).queryByRole('button', { name: /Push/ })).toBeNull();
    expect(api.pushAskReclass).not.toHaveBeenCalled();
    // The row shows it waiting, the vendor column too.
    expect(screen.getByRole('button', { name: /GL reclass 61000 Awaiting Bookkeeper/ })).toBeTruthy();
    expect(screen.getAllByText(/V01812 Greens Global, Inc\./).length).toBeGreaterThan(0);
  });

  it('offers customers for income lines', async () => {
    render(<ReclassDialog row={line({ amount: -2000 })} side={null} isBookkeeper={false} pushToIntacct={false} onClose={() => {}} />);
    const dlg = await screen.findByRole('dialog', { name: 'Change This Line' });
    fireEvent.focus(within(dlg).getByLabelText('Customer'));
    expect(await within(dlg).findByRole('option', { name: /C100/ })).toBeTruthy();
    expect(api.getAccountingPartners).toHaveBeenLastCalledWith('customer', '');
  });

  it('a line on any account can have its fields changed, never its GL', async () => {
    api.proposeAskReclass.mockImplementation(async (b) => review({ toAccount: '', fields: b.fields, newMemo: b.newMemo }));
    render(<ReclassDialog row={line({ accountNo: '61000', accountTitle: 'Repairs', memo: 'Old words' })} side={null} isBookkeeper={false} pushToIntacct={false} canMoveGl={false} onClose={() => {}} />);
    const dlg = await screen.findByRole('dialog', { name: 'Change This Line' });
    expect(within(dlg).queryByLabelText('GL Account')).toBeNull();
    const send = within(dlg).getByRole('button', { name: 'Send To Bookkeeper' });
    expect(send.disabled).toBe(true);                         // nothing picked yet
    fireEvent.change(within(dlg).getByLabelText('Department'), { target: { value: 'constr' } });
    fireEvent.click(await within(dlg).findByRole('option', { name: /5200/ }));
    expect(within(dlg).queryByRole('option', { name: /4100/ })).toBeNull();
    fireEvent.change(within(dlg).getByLabelText('Memo'), { target: { value: 'New words' } });
    fireEvent.click(send);
    await waitFor(() => expect(api.proposeAskReclass).toHaveBeenCalledWith(expect.objectContaining({
      toAccount: '', newMemo: 'New words', fields: { department: { id: '5200', name: 'Construction' } } })));
    expect(await within(dlg).findByText(/Department:/)).toBeTruthy();
  });

  // Neil, 12/14/2026: "In ask my accountant we don't get the option to change the location".
  it('the location can be changed, picked from the entities the person can read', async () => {
    // A historical (H) entity is never offered (Neil, 12/22/2026).
    api.getAccountingLocations.mockImplementation(async () => ({ entities: [{ code: '12001', name: 'Greens Escondido' }, { code: '56000', name: 'MCD Services' },
      { code: '56100', name: 'MCD Old Storage (H)' }, { code: 'H5620', name: 'MCD Closed' }] }));
    api.proposeAskReclass.mockImplementation(async (b) => review({ toAccount: '', fields: b.fields }));
    render(<ReclassDialog row={line({ entityName: 'Greens Escondido' })} side={null} isBookkeeper={false} pushToIntacct={false} canMoveGl={false} onClose={() => {}} />);
    const dlg = await screen.findByRole('dialog', { name: 'Change This Line' });
    expect(within(dlg).getByTitle('12001 Greens Escondido')).toBeTruthy();      // where it is now
    expect(within(dlg).queryByText(/the entity never change/)).toBeNull();
    fireEvent.change(within(dlg).getByLabelText('Location'), { target: { value: 'mcd' } });
    expect(await within(dlg).findByRole('option', { name: /56000/ })).toBeTruthy();
    expect(within(dlg).queryByRole('option', { name: /56100/ })).toBeNull();
    expect(within(dlg).queryByRole('option', { name: /H5620/ })).toBeNull();
    fireEvent.click(within(dlg).getByRole('option', { name: /56000/ }));
    fireEvent.click(within(dlg).getByRole('button', { name: 'Keep the location as it is' }));
    fireEvent.focus(within(dlg).getByLabelText('Location'));
    expect(await within(dlg).findByRole('option', { name: /56000/ })).toBeTruthy();
    expect(within(dlg).queryByRole('option', { name: /12001/ })).toBeNull();       // where it already is: not offered
    fireEvent.click(within(dlg).getByRole('option', { name: /56000/ }));
    expect(api.getAccountingDimensionValues).not.toHaveBeenCalledWith('location');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Send To Bookkeeper' }));
    await waitFor(() => expect(api.proposeAskReclass).toHaveBeenCalledWith(expect.objectContaining({
      fields: { location: { id: '56000', name: 'MCD Services' } } })));
    expect(await within(dlg).findByText(/Location:/)).toBeTruthy();
  });

  it('a list it may not read still takes a typed id', async () => {
    api.getAccountingDimensionValues.mockImplementationOnce(async () => { throw new Error('Your accounting access is limited to certain entities.'); });
    render(<ReclassDialog row={line()} side={null} isBookkeeper={false} pushToIntacct={false} onClose={() => {}} />);
    const dlg = await screen.findByRole('dialog', { name: 'Change This Line' });
    fireEvent.change(within(dlg).getByLabelText('Employee'), { target: { value: 'E042' } });
    fireEvent.click(await within(dlg).findByRole('button', { name: 'Use E042 As The ID' }));
    expect(within(dlg).getByRole('button', { name: 'Keep the employee as it is' })).toBeTruthy();
  });

  it('new_entry mode (kept behind config): a bookkeeper approves and pushes; the list reloads', async () => {
    api.getAskItems.mockImplementation(async () => items({ isBookkeeper: true, reclassMode: 'new_entry', rows: [line({ reclass: review() })] }));
    api.pushAskReclass.mockImplementation(async () => review({ status: 'Pushed', pushMode: 'import', approvedBy: 'book@greensglobal.com', approvedByName: 'Urmi G', approvedAt: '2026-10-23T16:00:00Z' }));
    render(<AskAccountantTab />);
    // A bookkeeper may still change the pick in the cell; the sheet is behind More.
    expect((await screen.findByRole('combobox', { name: 'Pick GL Account for IA-1294340' })).value).toBe('61000 Repairs');
    fireEvent.click(screen.getByRole('button', { name: 'More changes to IA-1294340' }));
    const dlg = await screen.findByRole('dialog', { name: 'Change This Line' });
    expect(within(dlg).getByRole('button', { name: 'Send Back' })).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: /Approve & Record For Import/ }));
    await waitFor(() => expect(api.pushAskReclass).toHaveBeenCalledWith('R1'));
    expect(api.proposeAskReclass).not.toHaveBeenCalled();        // nothing changed, so no save first
    expect(await within(dlg).findByText(/Approved by/)).toBeTruthy();
    expect(within(dlg).getByText('Urmi G')).toBeTruthy();
    await waitFor(() => expect(api.getAskItems).toHaveBeenCalledTimes(2));
  });

  it('says Push To Intacct when the server pushes, and only after a preview', async () => {
    render(<ReclassDialog row={line({ reclass: review() })} side={null} isBookkeeper pushToIntacct onClose={() => {}} />);
    const btn = await screen.findByRole('button', { name: /Approve & Push To Intacct/ });
    expect(btn.disabled).toBe(true);
  });

  it('edit the original: preview shows before -> after, Push sends exactly that preview', async () => {
    const preview = {
      previewId: 'P1', ok: true, live: true, source: 'intacct', limit: 1, expiresAt: '2026-10-23T16:15:00Z',
      entries: [{ key: '5001', entryNo: '1294340', journal: 'IA', date: '2026-09-30', state: 'Posted', lineCount: 2, alreadyDone: false, problems: [],
        changes: [{ reviewId: 'R1', reclassRef: 'R-0a1b2c3d', lineNo: '1', accountBefore: '63501', accountBeforeTitle: '? Ask My Accountant', accountAfter: '61000', accountAfterTitle: 'Repairs',
          vendorBefore: '', vendorAfter: 'V01812', customerBefore: '', customerAfter: '', amount: 3000 }] }],
    };
    api.previewAskPush.mockImplementation(async () => preview);
    api.pushAskBatch.mockImplementation(async () => ({ dryRun: false, results: [{ key: '5001', entryNo: '1294340', outcome: 'edited', error: '' }],
      review: review({ status: 'Pushed', pushMode: 'edit', intacctRef: '5001', approvedBy: 'book@greensglobal.com', approvedByName: 'Urmi G', approvedAt: '2026-10-23T16:00:00Z' }) }));
    const onSaved = vi.fn();
    render(<ReclassDialog row={line({ reclass: review() })} side={null} isBookkeeper pushToIntacct onClose={() => {}} onSaved={onSaved} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Change' }));
    await waitFor(() => expect(api.previewAskPush).toHaveBeenCalledWith(['R1']));
    const table = await screen.findByLabelText('Push preview');
    expect(within(table).getByText('Repairs')).toBeTruthy();
    expect(within(table).getByText('(none) -> V01812')).toBeTruthy();
    const push = screen.getByRole('button', { name: /Approve & Push To Intacct/ });
    expect(push.disabled).toBe(false);
    fireEvent.click(push);
    await waitFor(() => expect(api.pushAskBatch).toHaveBeenCalledWith('P1', ['R1']));
    expect(held.at(-1)).toEqual({ msg: expect.stringMatching(/^Push this reclass to Intacct\?/), hold: true });
    expect(api.pushAskReclass).not.toHaveBeenCalled();
    expect(await screen.findByText(/Edited in Intacct/)).toBeTruthy();
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ status: 'Pushed', pushMode: 'edit' }));
  });

  it('a preview that stops the push shows why and offers no Push', async () => {
    api.previewAskPush.mockImplementation(async () => ({ previewId: null, ok: false, live: true, source: 'intacct', limit: 1,
      entries: [{ key: '5001', entryNo: '1294340', lineCount: 2, alreadyDone: false, problems: ['A line of the entry is reconciled (cleared).'], changes: [] }] }));
    render(<ReclassDialog row={line({ reclass: review() })} side={null} isBookkeeper pushToIntacct onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Change' }));
    expect(await screen.findByText(/reconciled/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Approve & Push To Intacct/ }).disabled).toBe(true);
  });

  it('the batch push never lets more lines be picked than the server allows', async () => {
    api.getAskItems.mockImplementation(async () => items({ isBookkeeper: true, pushBatchLimit: 1,
      rows: [line({ reclass: review() }), line({ id: 'line:L2', lineId: 'L2', entryId: E2, entryNo: 'IA-1293973', amount: -2000, reclass: review({ id: 'R2' }) })] }));
    render(<AskAccountantTab />);
    fireEvent.click(await screen.findByRole('button', { name: /Push Reclasses \(2\)/ }));
    const dlg = await screen.findByRole('dialog', { name: 'Push Reclasses' });
    const a = within(dlg).getByRole('checkbox', { name: 'Push IA-1294340' });
    const b = within(dlg).getByRole('checkbox', { name: 'Push IA-1293973' });
    fireEvent.click(a);
    expect(b.disabled).toBe(true);
    expect(within(dlg).getByRole('button', { name: /Record Dry Run/ }).disabled).toBe(true);
  });

  // 12/21/2026: one card summary among five picks greyed Push out for all five.
  it('the batch push sends the clean picks and keeps the held ones ticked', async () => {
    api.getAskItems.mockImplementation(async () => items({ isBookkeeper: true, pushBatchLimit: 2, pushToIntacct: true,
      rows: [line({ reclass: review() }), line({ id: 'line:L2', lineId: 'L2', entryId: E2, entryNo: 'IA-1293973', amount: -2000, reclass: review({ id: 'R2' }) })] }));
    api.previewAskPush.mockImplementation(async () => ({ previewId: 'P2', ok: false, live: true, source: 'intacct', limit: 2, pushIds: ['R1'], heldIds: ['R2'],
      entries: [
        { key: '5001', entryNo: '1294340', lineCount: 2, alreadyDone: false, problems: [],
          changes: [{ reviewId: 'R1', lineNo: '1', accountBefore: '63501', accountAfter: '61000', fields: [{ kind: 'department', label: 'Department', before: '9500', after: '1000' }], amount: 3000 }] },
        { key: '5002', entryNo: '1293973', lineCount: 2, alreadyDone: false, problems: ['Card transaction 27035 has a line carrying GLDIMFUND (F-1), which Nexus does not send back. Make this change in Intacct.'], changes: [] },
      ] }));
    api.pushAskBatch.mockImplementation(async () => ({ results: [{ key: '5001', entryNo: '1294340', outcome: 'edited', error: '' }] }));
    render(<AskAccountantTab />);
    fireEvent.click(await screen.findByRole('button', { name: /Push Reclasses \(2\)/ }));
    const dlg = await screen.findByRole('dialog', { name: 'Push Reclasses' });
    const a = within(dlg).getByRole('checkbox', { name: 'Push IA-1294340' });
    const b = within(dlg).getByRole('checkbox', { name: 'Push IA-1293973' });
    fireEvent.click(a);
    fireEvent.click(b);
    fireEvent.click(within(dlg).getByRole('button', { name: 'Preview Change' }));
    expect(await within(dlg).findByText('Push sends 1 of 2 lines. 1 line with a problem shown in red stays waiting and is not sent.')).toBeTruthy();
    expect(within(dlg).getByText('Stays Waiting - Not Pushed')).toBeTruthy();
    expect(within(dlg).getByText('1000')).toBeTruthy();
    const push = within(dlg).getByRole('button', { name: /Push To Intacct \(1\)/ });
    expect(push.disabled).toBe(false);
    fireEvent.click(push);
    await waitFor(() => expect(api.pushAskBatch).toHaveBeenCalledWith('P2', ['R1']));
    expect(held.at(-1).msg).toMatch(/^Push this reclass to Intacct\?/);
    await waitFor(() => expect(b.checked).toBe(true));
    expect(a.checked).toBe(false);
  });

  it('a bookkeeper sends it back with a note', async () => {
    api.sendBackAskReclass.mockImplementation(async (_id, note) => review({ status: 'Sent Back', reviewNote: note }));
    render(<ReclassDialog row={line({ reclass: review() })} side={null} isBookkeeper pushToIntacct={false} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }));
    fireEvent.change(screen.getByLabelText('Why It Goes Back'), { target: { value: 'Rent income' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Send Back' }).at(-1));
    await waitFor(() => expect(api.sendBackAskReclass).toHaveBeenCalledWith('R1', 'Rent income'));
    expect(await screen.findByText('Sent back: Rent income')).toBeTruthy();
  });
});

// Neil, 12/17/2026: the Nexus Note is cropped; type the GL number in the cell
// with the list in the cell, saved at once; the filters survive a refresh.
describe('Ask My Accountant, 12/17/2026', () => {
  it('the Nexus Note box fills its column, never narrower than before', () => {
    render(<NoteCell row={line()} />);
    const box = screen.getByRole('textbox', { name: 'Note for IA-1294340' });
    expect(box.style.width).toBe('100%');
    expect(box.style.minWidth).toBe('180px');
  });

  it('a typed number finds the accounts that start with it first, never an AMA account or the line\'s own', () => {
    const chart = [{ code: '40100', title: 'Rental 610 Income' }, { code: '61000', title: 'Repairs' }, { code: '63501', title: '? Ask My Accountant' }, { code: '61101', title: 'Supplies' }];
    expect(glMatches(chart, '610').map((o) => o.id)).toEqual(['61000', '40100']);
    expect(glMatches(chart, '61', { skip: new Set(['63501', '61101']) }).map((o) => o.id)).toEqual(['61000', '40100']);
    expect(glMatches(chart, 'repa').map((o) => o.id)).toEqual(['61000']);
  });

  it('a GL typed in the cell is picked from the list under it and saved at once', async () => {
    api.proposeAskReclass.mockImplementation(async (b) => review({ toAccount: b.toAccount, toAccountTitle: b.toAccountTitle }));
    render(<AskAccountantTab />);
    const box = await screen.findByRole('combobox', { name: 'Pick GL Account for IA-1294340' });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: '610' } });
    const list = await screen.findByRole('listbox', { name: 'GL account choices' });
    expect(within(list).queryByRole('option', { name: /63501/ })).toBeNull();
    expect(within(list).getAllByRole('option')).toHaveLength(1);
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(api.proposeAskReclass).toHaveBeenCalledWith(expect.objectContaining({
      lineId: 'L1', toAccount: '61000', toAccountTitle: 'Repairs', fields: {} })));
    expect(await screen.findByRole('button', { name: /GL reclass 61000 Awaiting Bookkeeper/ })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Change This Line' })).toBeNull();
    expect(api.getAskItems).toHaveBeenCalledTimes(1);           // no reread for a pick
  });

  it('a new GL in the cell keeps what else the change already sets', async () => {
    const rv = review({ status: 'Sent Back', fields: { department: { id: '5200', name: 'Construction' } }, reclassMemo: 'why', newMemo: 'New words' });
    api.getAskItems.mockImplementation(async () => items({ rows: [line({ reclass: rv })] }));
    api.proposeAskReclass.mockImplementation(async (b) => review({ toAccount: b.toAccount }));
    render(<AskAccountantTab />);
    const box = await screen.findByRole('combobox', { name: 'Pick GL Account for IA-1294340' });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: '401' } });
    fireEvent.click(await screen.findByRole('option', { name: /40100/ }));
    await waitFor(() => expect(api.proposeAskReclass).toHaveBeenCalledWith(expect.objectContaining({
      toAccount: '40100', fields: { department: { id: '5200', name: 'Construction' } }, memo: 'why', newMemo: 'New words' })));
  });

  it('a change with the bookkeeper stays a link for someone who is not one', async () => {
    api.getAskItems.mockImplementation(async () => items({ rows: [line({ reclass: review() })] }));
    render(<AskAccountantTab />);
    expect(await screen.findByRole('button', { name: /GL reclass 61000 Awaiting Bookkeeper/ })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Pick GL Account for IA-1294340' })).toBeNull();
  });

  it('the filters read from and write to the address, keeping other words', () => {
    expect(amaFiltersFrom('?entity=30001&status=Answered&whose=asked&q=chase&cols=%7B%22vendor%22%3A%22home%22%7D')).toEqual({
      entity: '30001', status: 'Answered', mine: 'asked', text: 'chase', cols: { vendor: 'home' }, answer: 'all' });
    expect(amaFiltersFrom('?status=Nope&whose=x&cols=bad')).toEqual({ entity: '', status: 'Open', mine: 'all', text: '', cols: {}, answer: 'all' });
    expect(amaSearchFor('?event=7', { entity: '30001', status: 'Open', mine: 'all', text: '', cols: { vendor: 'home', memo: '' } }))
      .toBe('?event=7&entity=30001&cols=%7B%22vendor%22%3A%22home%22%7D');
    expect(amaSearchFor('?entity=30001&status=All', {})).toBe('');
  });

  it('a refresh keeps the entity and the status', async () => {
    window.history.replaceState(null, '', '/accounting/ama?entity=12001&status=All');
    try {
      render(<AskAccountantTab />);
      await waitFor(() => expect(api.getAskItems).toHaveBeenCalledWith(expect.objectContaining({ entity: '12001' })));
      expect(await screen.findByRole('combobox', { name: 'Pick GL Account for IA-1293973' })).toBeTruthy();
      expect(window.location.search).toBe('?entity=12001&status=All');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});

// Vinod, 12/17/2026: after Change This Line was closed, the line's sheet would
// not close. The two sheets carried the same React key (the line's id), so
// closing the top one mounted a second line sheet under the first - X closed
// one and the other stayed.
describe('the line sheet after Change This Line', () => {
  it('closes with one press once Change This Line has been closed', async () => {
    api.getAskItems.mockImplementation(async () => items({ canEdit: true, isBookkeeper: true }));
    render(<AskAccountantTab />);
    fireEvent.click((await screen.findByText('DDA Withdrawal')).closest('tr'));
    const panel = await screen.findByRole('dialog', { name: 'Ask My Accountant Question' });
    fireEvent.click(within(panel).getByRole('button', { name: 'Pick GL Account for IA-1294340' }));
    const dlg = await screen.findByRole('dialog', { name: 'Change This Line' });
    fireEvent.click(within(dlg).getAllByRole('button', { name: 'Close' })[0]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Change This Line' })).toBeNull());
    expect(screen.getAllByRole('dialog', { name: 'Ask My Accountant Question' })).toHaveLength(1);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Ask My Accountant Question' })).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ask My Accountant Question' })).toBeNull());
  });
});
