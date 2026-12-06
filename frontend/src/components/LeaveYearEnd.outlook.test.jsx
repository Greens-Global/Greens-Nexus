// Time Off in Outlook (Neil, 12/05/2026): one switch, off until a company
// turns it on, saved on change.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const timeOffOutlookGet = vi.fn();
const timeOffOutlookSet = vi.fn();
vi.mock('../api', () => ({ api: { timeOffOutlookGet: (...a) => timeOffOutlookGet(...a), timeOffOutlookSet: (...a) => timeOffOutlookSet(...a) } }));

import { TimeOffOutlookSettings } from './LeaveYearEnd';

const READY = { ready: true, reason: '' };

describe('Time Off in Outlook setting', () => {
  beforeEach(() => { timeOffOutlookGet.mockReset(); timeOffOutlookSet.mockReset(); });

  it('reads off by default and saves the moment it is switched on, for the company picked', async () => {
    timeOffOutlookGet.mockResolvedValue({ on: false, company: 'c1', hasOverride: false, outlook: READY });
    timeOffOutlookSet.mockResolvedValue({ on: true, company: 'c1', hasOverride: true, outlook: READY });
    const toastOk = vi.fn();
    render(<TimeOffOutlookSettings company="c1" toastOk={toastOk} />);
    const sw = await screen.findByRole('switch', { name: /Show Approved Time Off in Outlook/ });
    expect(sw.checked).toBe(false);
    expect(timeOffOutlookGet).toHaveBeenCalledWith('c1');
    fireEvent.click(sw);
    await waitFor(() => expect(timeOffOutlookSet).toHaveBeenCalledWith({ on: true }, 'c1'));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Approved time off now shows in Outlook.'));
    expect(await screen.findByText('This company has its own setting.')).toBeTruthy();
  });

  it('says so in plain words when Nexus cannot write to Outlook yet', async () => {
    timeOffOutlookGet.mockResolvedValue({ on: true, company: '', hasOverride: false,
      outlook: { ready: false, reason: 'The Entra app lacks the Calendars.ReadWrite application permission.' } });
    render(<TimeOffOutlookSettings />);
    expect(await screen.findByText(/Nexus cannot write to Outlook calendars yet, so nothing is added until it can\. The Entra app lacks/)).toBeTruthy();
  });

  it('Use the Default drops the company\'s own switch', async () => {
    timeOffOutlookGet.mockResolvedValue({ on: true, company: 'c1', hasOverride: true, outlook: READY });
    timeOffOutlookSet.mockResolvedValue({ on: false, company: 'c1', hasOverride: false, outlook: READY });
    render(<TimeOffOutlookSettings company="c1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the Default' }));
    await waitFor(() => expect(timeOffOutlookSet).toHaveBeenCalledWith({ on: false, reset: true }, 'c1'));
  });
});
