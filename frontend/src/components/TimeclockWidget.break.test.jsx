// The time clock engine's break prompts (Oct 14 2026): Start Break from the
// sidebar chip, the capsule or the phone sheet asks for the reason - the
// same "Going on break" prompt the Time Clock screen holds the punch behind -
// and End Break offers the resuming-work note; the punch records once the
// message is sent, the X cancels it. The sidebar chip had skipped both.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

const punchMock = vi.hoisted(() => ({ punchDurable: vi.fn(), holdPunch: vi.fn((_, run) => run()), signedIn: vi.fn(async () => true), replayPending: vi.fn(async () => null), replayNotice: vi.fn(() => 'Your saved clock-out is not on your time sheet.'), readPending: vi.fn(() => null), parkedPunch: vi.fn(() => null), subscribeParked: vi.fn(() => () => {}), parkedText: (p) => (p ? `saved ${p.kind}` : ''), retryLabel: (k) => ({ break_end: 'Retry End Break', out: 'Retry Punch Out', break_start: 'Retry Start Break', in: 'Retry Punch In' }[k]) }));
const timeStatus = vi.hoisted(() => ({ status: null, applyPunch: vi.fn() }));
vi.mock('../lib/useTimeStatus', () => ({ useTimeStatus: () => ({ status: timeStatus.status, reload: vi.fn() }), applyPunch: timeStatus.applyPunch, savedLine: (s) => (s?.savedAt ? 'Opened from this phone.' : '') }));
vi.mock('../lib/punchQueue', () => punchMock);
vi.mock('../lib/geoPosition', () => ({ punchPosition: vi.fn(async () => ({ lat: 1, lng: 2, accuracy_m: 5 })), keepPositionWarm: vi.fn() }));
vi.mock('../lib/bodQueue', () => ({ replayPendingBods: vi.fn(async () => {}), bodDurable: vi.fn(async () => ({})), bodsWaiting: () => false, BOD_PARKED_EVENT: 'nexus:bod-parked' }));
vi.mock('../lib/pollWhileVisible', () => ({ pollWhileVisible: () => () => {} }));
vi.mock('../api', () => ({ api: { timeMySchedule: vi.fn(async () => ({ scheduled: [] })), timeShotUpload: vi.fn(async () => ({})) } }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));
vi.mock('./BodModal', () => ({
  default: ({ mode, onSent, onClose }) => (
    <div data-testid="bod-modal">{mode}<button onClick={onSent}>Send</button><button onClick={onClose}>Close</button></div>
  ),
}));

const { default: TimeclockWidget } = await import('./TimeclockWidget');
const { dialog } = await import('../ui/dialog');
const { claimTimeclockSurface, useTimeclock } = await import('../lib/timeclockStore');

const stamp = (d) => d.toISOString().slice(0, 19);
const minsAgo = (m) => new Date(Date.now() - m * 60000);
const TODAY = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const clockedIn = (extra = {}) => ({
  lastPunch: { kind: 'in', at: stamp(minsAgo(90)), localDate: TODAY }, allowed: ['out', 'break_start'], staleOpenShift: false, days: {}, ...extra,
});
const onBreak = () => clockedIn({ lastPunch: { kind: 'break_start', at: stamp(minsAgo(10)), localDate: TODAY }, allowed: ['break_end', 'out'] });

// The phone / desktop capsule: the pill opens the chip.
const openChip = () => fireEvent.click(screen.getByTitle('Time clock - tap for controls'));

beforeEach(() => { punchMock.punchDurable.mockReset(); timeStatus.applyPunch.mockReset(); timeStatus.status = clockedIn(); delete window.__nexusCapture; });
afterEach(() => { cleanup(); delete window.__nexusCapture; });

// 11/17/2026: the capsule (z 1190) sat on the right end of a popup's footer.
describe('TimeclockWidget capsule', () => {
  it('installs the one rule that takes the capsule away while a popup is open', () => {
    const rule = document.getElementById('tc-capsule-rules')?.textContent || '';
    expect(rule).toContain('.modal-overlay:not(.is-closing)');
    expect(rule).toContain('.nx-overlay:not(.is-closing)');
    expect(rule).toMatch(/\.tc-capsule \{ display: none/);
    render(<TimeclockWidget />);
    expect(document.querySelector('.tc-capsule')).toBeTruthy();   // the element the rule names
    expect(document.querySelectorAll('#tc-capsule-rules')).toHaveLength(1);
  });
});

describe('TimeclockWidget and a punch saved offline', () => {
  it('tells the person when it could not be added, on whatever screen they are', async () => {
    punchMock.parkedPunch.mockReturnValue({ kind: 'out', at: stamp(minsAgo(900)) });
    punchMock.replayPending.mockResolvedValueOnce({ dropped: true, entry: {}, error: new Error('x') });
    const said = vi.spyOn(dialog, 'alert').mockResolvedValue();
    render(<TimeclockWidget />);
    await waitFor(() => expect(said).toHaveBeenCalledWith(expect.stringMatching(/is not on your time sheet/), { title: 'Saved Punch Not Recorded' }));
    said.mockRestore();
    punchMock.parkedPunch.mockReturnValue(null);
  });
});

describe('TimeclockWidget break prompts', () => {
  it('Start Break opens the reason prompt; the punch records once it is sent, with the moment the button was pressed, and the chip flips on the answer', async () => {
    const punch = { kind: 'break_start', at: stamp(new Date()), localDate: TODAY };
    punchMock.punchDurable.mockResolvedValue({ ok: true, punch, result: {} });
    render(<TimeclockWidget />);
    openChip();
    fireEvent.click(screen.getByRole('button', { name: 'Start Break' }));
    expect(await screen.findByTestId('bod-modal')).toHaveTextContent('break');
    expect(punchMock.punchDurable).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(punchMock.punchDurable).toHaveBeenCalledTimes(1));
    expect(punchMock.punchDurable.mock.calls[0][0]).toMatchObject({ kind: 'break_start', pos: { lat: 1, lng: 2 } });
    expect(punchMock.punchDurable.mock.calls[0][0].clickedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(timeStatus.applyPunch).toHaveBeenCalledWith(punch);      // folded into the shared status before any re-read
    expect(screen.queryByTestId('bod-modal')).toBeNull();
  });

  it('closing the prompt cancels the punch and frees the button for another try', async () => {
    render(<TimeclockWidget />);
    openChip();
    fireEvent.click(screen.getByRole('button', { name: 'Start Break' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('bod-modal')).toBeNull();
    expect(punchMock.punchDurable).not.toHaveBeenCalled();
    openChip();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Break' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Start Break' }));
    expect(await screen.findByTestId('bod-modal')).toHaveTextContent('break');
  });

  it('End Break gets the resuming-work prompt', async () => {
    timeStatus.status = onBreak();
    punchMock.punchDurable.mockResolvedValue({ ok: true, punch: { kind: 'break_end', at: stamp(new Date()) }, result: {} });
    render(<TimeclockWidget />);
    openChip();
    fireEvent.click(screen.getByRole('button', { name: 'End Break' }));
    expect(await screen.findByTestId('bod-modal')).toHaveTextContent('break_end');
    expect(punchMock.punchDurable).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(punchMock.punchDurable).toHaveBeenCalledTimes(1));
    expect(punchMock.punchDurable.mock.calls[0][0].kind).toBe('break_end');
  });

  it('a role-flagged person (bodExempt) starts the break with no prompt', async () => {
    timeStatus.status = clockedIn({ bodExempt: true });
    punchMock.punchDurable.mockResolvedValue({ ok: true, punch: { kind: 'break_start', at: stamp(new Date()) }, result: {} });
    render(<TimeclockWidget />);
    openChip();
    fireEvent.click(screen.getByRole('button', { name: 'Start Break' }));
    await waitFor(() => expect(punchMock.punchDurable).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('bod-modal')).toBeNull();
    expect(punchMock.punchDurable.mock.calls[0][0].clickedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);   // the tap, prompt or no prompt
  });

  it('with the sidebar chip holding the shift, the engine draws nothing but still opens the prompt for its Start Break', async () => {
    const release = claimTimeclockSurface();
    // The sidebar chip: a subscriber that presses the engine's own action.
    function Chip() { const vm = useTimeclock(); return <button onClick={() => vm.actions?.toggleBreak()}>Chip Break</button>; }
    punchMock.punchDurable.mockResolvedValue({ ok: true, punch: { kind: 'break_start', at: stamp(new Date()) }, result: {} });
    try {
      const { container } = render(<><TimeclockWidget /><Chip /></>);
      expect(container.querySelector('.tc-capsule')).toBeNull();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Chip Break' })); });
      expect(await screen.findByTestId('bod-modal')).toHaveTextContent('break');
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(punchMock.punchDurable).toHaveBeenCalledTimes(1));
    } finally { release(); }
  });

  it('a punch-out the server refuses says why instead of doing nothing', async () => {
    punchMock.punchDurable.mockResolvedValue({ ok: false, error: { status: 409, message: 'Your shift is already closed.' } });
    render(<TimeclockWidget />);
    openChip();
    fireEvent.click(screen.getByRole('button', { name: 'Punch Out' }));
    expect(await screen.findByText(/Your shift is already closed\./)).toBeTruthy();
    expect(timeStatus.applyPunch).not.toHaveBeenCalled();
  });

  it('a refused break punch says why (no server words: a plain fallback)', async () => {
    timeStatus.status = clockedIn({ bodExempt: true });
    punchMock.punchDurable.mockResolvedValue({ ok: false, error: {} });
    render(<TimeclockWidget />);
    openChip();
    fireEvent.click(screen.getByRole('button', { name: 'Start Break' }));
    expect(await screen.findByText(/Punch failed\./)).toBeTruthy();
  });

  it('a double tap on Punch Out records one punch, not two', async () => {
    let resolve;
    punchMock.punchDurable.mockImplementation(() => new Promise((r) => { resolve = r; }));
    render(<TimeclockWidget />);
    openChip();
    const btn = screen.getByRole('button', { name: 'Punch Out' });
    // Both taps land before React re-renders the button busy.
    act(() => { btn.click(); btn.click(); });
    await waitFor(() => expect(punchMock.punchDurable).toHaveBeenCalledTimes(1));
    await act(async () => { resolve({ ok: true, punch: { kind: 'out', at: stamp(new Date()) }, result: {} }); });
    expect(punchMock.punchDurable).toHaveBeenCalledTimes(1);
  });

  it('a double tap on Start Break opens one prompt and records one punch', async () => {
    timeStatus.status = clockedIn({ bodExempt: true });
    punchMock.punchDurable.mockResolvedValue({ ok: true, punch: { kind: 'break_start', at: stamp(new Date()) }, result: {} });
    render(<TimeclockWidget />);
    openChip();
    const btn = screen.getByRole('button', { name: 'Start Break' });
    await act(async () => { btn.click(); btn.click(); });
    await waitFor(() => expect(punchMock.punchDurable).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(punchMock.punchDurable).toHaveBeenCalledTimes(1);
  });
});

// 01/01/2027: a break that ended at 12:30 with no signal went in as 1:00,
// because pressing End Break again recorded a new one over the saved one -
// and the button that said Retry punched the person out.
describe('TimeclockWidget with a break punch saved on the phone', () => {
  const held = { kind: 'break_end', at: stamp(minsAgo(30)) };
  beforeEach(() => {
    timeStatus.status = onBreak();
    punchMock.readPending.mockReturnValue(held); punchMock.parkedPunch.mockReturnValue(held);
    punchMock.replayPending.mockReset().mockResolvedValue(null);
  });
  afterEach(() => { punchMock.readPending.mockReturnValue(null); punchMock.parkedPunch.mockReturnValue(null); punchMock.replayPending.mockReset().mockResolvedValue(null); });
  const settled = async () => { await waitFor(() => expect(screen.getByRole('button', { name: 'Punch Out' }).disabled).toBe(false)); punchMock.replayPending.mockClear(); };

  it('End Break sends the saved one and stops there', async () => {
    render(<TimeclockWidget />);
    openChip();
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'End Break' }));
    await waitFor(() => expect(punchMock.replayPending).toHaveBeenCalledTimes(1));
    await settled();
    expect(screen.queryByTestId('bod-modal')).toBeNull();
    expect(punchMock.punchDurable).not.toHaveBeenCalled();
  });

  it('Retry End Break sends it and never punches out', async () => {
    punchMock.replayPending.mockResolvedValue({ restored: true, entry: held, punch: held });
    punchMock.parkedPunch.mockReturnValue(held);
    render(<TimeclockWidget />);
    openChip();
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry End Break' }));
    await waitFor(() => expect(punchMock.replayPending).toHaveBeenCalledTimes(1));
    expect(punchMock.punchDurable).not.toHaveBeenCalled();
  });

  it('Punch Out lands it first, and waits while it cannot', async () => {
    render(<TimeclockWidget />);
    openChip();
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'Punch Out' }));
    await waitFor(() => expect(punchMock.replayPending).toHaveBeenCalledTimes(1));
    await settled();
    expect(punchMock.punchDurable).not.toHaveBeenCalled();
  });
});
