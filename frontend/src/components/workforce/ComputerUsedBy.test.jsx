import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Shared computers (12/11/2026): Used By lists who was on a PC on a day,
// clock-in to clock-out, and the Computers row says who is on it now.

const usage = vi.fn(() => Promise.resolve({ sessions: [
  { email: 'ana@x.com', name: 'Ana Lee', start: '2026-12-11T15:00:00', end: '2026-12-11T19:30:00', autoClosed: true, minutes: 270, screenshots: 3 },
  { email: 'bo@x.com', name: 'Bo Ray', start: '2026-12-11T19:31:00', end: '', autoClosed: false, minutes: 40, screenshots: 0 },
] }));
vi.mock('../../api', () => ({ api: { timeAgentDeviceUsage: (...a) => usage(...a) } }));
vi.mock('../PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('leaflet', () => ({ default: {} }));
vi.mock('leaflet/dist/leaflet.css', () => ({}));

const { default: ComputerUsedBy, localDay } = await import('./ComputerUsedBy');
const { PairingLine } = await import('../TimeTrackingAdmin');

describe('Used By', () => {
  it('lists each person on the computer and opens their screenshots', async () => {
    const open = vi.fn();
    render(<ComputerUsedBy device={{ id: 'd1', deviceName: 'GSVC02' }} onClose={() => {}} onOpenShots={open} />);
    expect(await screen.findByText('Ana Lee')).toBeTruthy();
    expect(screen.getByText('Bo Ray')).toBeTruthy();
    expect(screen.getByText('Closed Automatically')).toBeTruthy();
    expect(screen.getByText('Still Clocked In')).toBeTruthy();
    expect(screen.getByText(/4h 30m/)).toBeTruthy();
    expect(usage).toHaveBeenCalledWith('d1', localDay());
    fireEvent.click(screen.getByText('3 Screenshots'));
    expect(open).toHaveBeenCalledWith('ana@x.com', localDay());
  });
});

describe('Computer status line', () => {
  it('names who is on it now', () => {
    render(<PairingLine d={{ pairingStatus: 'bound', activeName: 'Ana Lee', activeSince: '' }} />);
    expect(screen.getByText('Now: Ana Lee')).toBeTruthy();
  });
  it('warns when someone on its network did not pair', () => {
    render(<PairingLine d={{ pairingStatus: 'idle', shared: true, online: true, unpairedNearby: true }} />);
    expect(screen.getByText(/did not pair/)).toBeTruthy();
  });
  it('says an online shared computer is free', () => {
    render(<PairingLine d={{ pairingStatus: 'idle', shared: true, online: true }} />);
    expect(screen.getByText('Nobody clocked in here')).toBeTruthy();
  });
});
