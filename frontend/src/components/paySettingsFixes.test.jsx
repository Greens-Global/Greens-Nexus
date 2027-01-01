// The Settings review's pay, leave, shift and analytics panels (01/01/2027): a
// failed load never becomes a form that saves over the real values, a save
// sends only what changed, and unsaved work is heard by the Settings shell.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({ api: {}, role: {} }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => h.api[k] }) }));
vi.mock('../tasks/components', async (orig) => ({ ...(await orig()),
  DateField: ({ value, onChange, title }) => <input aria-label={title} value={value || ''} onChange={e => onChange(e.target.value)} /> }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => h.role }));

import { GroupDirtyContext, makeGroupReporter } from '../lib/groupDirty';
import { ReadinessThresholds } from './PayrollReadiness';
import PayPremiums from './PayPremiums';
import PayrollExportCodes from './PayrollExportCodes';
import IndiaContractorPolicySettings from './IndiaContractorPolicySettings';
import { MinWageForm } from './CaReview';
import { CaVacationSettings } from './CaliforniaVacation';
import { MonitoringPolicy } from './TimeTrackingAdmin';
import { RatingsList, RatingsModal } from './TimeInsights';
import { TimeOffReasons } from './shifts/ShiftSettingsSections';

const fails = () => vi.fn().mockRejectedValue(new Error('No network'));
const group = { dirty: false, saves: [] };
const inGroup = (ui) => render(
  <GroupDirtyContext.Provider value={makeGroupReporter((dirty, saves) => { group.dirty = dirty; group.saves = saves; })}>{ui}</GroupDirtyContext.Provider>);

beforeEach(() => {
  h.api = {};
  h.role = { isGlobalAdmin: true, can: () => true, canAccessModule: () => true, hrScope: null, hrTeam: false };
  group.dirty = false; group.saves = [];
});
afterEach(cleanup);

describe('a failed load', () => {
  it('Payroll Readiness: Retry loads the picked company, and Save sends it only what changed', async () => {
    const settings = { variancePct: 25, varianceHours: 8, anomalyPct: 40, anomalyHours: 10, otJumpHours: 4, missingOutCount: 2 };
    h.api.payrollReadinessSettings = fails();
    h.api.payrollReadinessSaveSettings = vi.fn().mockResolvedValue({ settings: { ...settings, variancePct: 33 }, override: true });
    render(<ReadinessThresholds company="co-a" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    h.api.payrollReadinessSettings = vi.fn((company) => Promise.resolve({ company, settings, limits: {}, canEdit: true, canEditDefault: true, companies: [] }));
    fireEvent.click(retry);
    fireEvent.change((await screen.findAllByRole('spinbutton'))[0], { target: { value: '33' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.api.payrollReadinessSaveSettings).toHaveBeenCalledWith({ company: 'co-a', settings: { variancePct: 33 }, reset: false }));
    expect(h.api.payrollReadinessSettings).toHaveBeenCalledWith('co-a');
  });

  it('Shift Differentials and Export Codes keep the picked company when the company list fails', async () => {
    h.api.getEntities = fails();
    h.api.timePremiumsGet = vi.fn().mockResolvedValue({ enabled: false, differentials: [], sites: [] });
    h.api.timeExportCodesGet = vi.fn().mockResolvedValue({ classes: [] });
    render(<><PayPremiums company="co-a" /><PayrollExportCodes company="co-a" /></>);
    await waitFor(() => expect(h.api.timeExportCodesGet).toHaveBeenCalled());
    await waitFor(() => expect(h.api.timePremiumsGet).toHaveBeenCalled());
    expect(h.api.timePremiumsGet.mock.calls.every(([c]) => c === 'co-a')).toBe(true);
    expect(h.api.timeExportCodesGet.mock.calls.every(([c]) => c === 'co-a')).toBe(true);
  });

  it('with no company fixed, a failed company list is an error, never the no-company rules', async () => {
    h.api.getEntities = fails();
    h.api.timePremiumsGet = vi.fn();
    render(<PayPremiums />);
    expect(await screen.findByText('No network')).toBeTruthy();
    expect(h.api.timePremiumsGet).not.toHaveBeenCalled();
    h.api.getEntities = vi.fn().mockResolvedValue([{ id: 'co-b', name: 'B' }]);
    h.api.timePremiumsGet = vi.fn().mockResolvedValue({ enabled: false, differentials: [], sites: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(h.api.timePremiumsGet).toHaveBeenCalledWith('co-b'));
  });

  it('Time Off Reasons: no box to add to until the list is in, and one save at a time', async () => {
    h.api.timeOffTypes = fails();
    render(<TimeOffReasons />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByLabelText('New time off reason')).toBeNull();
    h.api.timeOffTypes = vi.fn().mockResolvedValue({ custom: ['Holiday', 'Closed'] });
    h.api.timeOffTypesSave = vi.fn(() => new Promise(() => {}));
    fireEvent.click(retry);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Holiday' }));
    expect(h.api.timeOffTypesSave).toHaveBeenCalledWith({ custom: ['Closed'] }, 'default');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Closed' })).toBeDisabled());
  });

  it('Workforce Analytics Policy says so, with Retry', async () => {
    h.api.timeCompanyMonitoringPolicy = fails();
    render(<MonitoringPolicy companyId="co-a" />);
    expect(await screen.findByText('No network')).toBeTruthy();
    h.api.timeCompanyMonitoringPolicy = vi.fn().mockResolvedValue({ enabled: true, intervalMinutes: 5 });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Capture interval')).toBeTruthy();
  });
});

describe('unsaved work', () => {
  const POLICY = { enabled: true, intervalMinutes: 5, randomize: true, trackScreens: true, trackWindows: true, trackInput: true, trackSites: true,
    idlePromptMin: 10, idleAlertMin: 45, unusualAlertMin: 30 };

  it('the Workforce Analytics Policy is heard by the group, and saves only what changed', async () => {
    h.api.timeCompanyMonitoringPolicy = vi.fn().mockResolvedValue(POLICY);
    h.api.timeSetCompanyMonitoringPolicy = vi.fn().mockResolvedValue({ ...POLICY, intervalMinutes: 7 });
    inGroup(<MonitoringPolicy companyId="co-a" />);
    const box = await screen.findByLabelText('Capture interval');
    expect(group.dirty).toBe(false);
    fireEvent.change(box, { target: { value: '7' } });
    await waitFor(() => expect(group.dirty).toBe(true));
    await expect(group.saves[0]()).resolves.toBe(true);
    expect(h.api.timeSetCompanyMonitoringPolicy).toHaveBeenCalledWith('co-a', { interval_minutes: 7 });
    await waitFor(() => expect(group.dirty).toBe(false));
  });

  it('a minutes box left blank is never saved as off', async () => {
    h.api.timeCompanyMonitoringPolicy = vi.fn().mockResolvedValue(POLICY);
    h.api.timeSetCompanyMonitoringPolicy = vi.fn();
    inGroup(<MonitoringPolicy companyId="co-a" />);
    fireEvent.change(await screen.findByLabelText('Idle alert'), { target: { value: '' } });
    await waitFor(() => expect(group.dirty).toBe(true));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await expect(group.saves[0]()).resolves.toBe(false);
    expect(h.api.timeSetCompanyMonitoringPolicy).not.toHaveBeenCalled();
  });

  it('the India policy switch keeps a start date picked beside it', async () => {
    const row = { mode: 'on', enabled: true, startDate: '2026-11-01', companyCountry: 'IN', hasOverride: true };
    h.api.timeIndiaPolicyGet = vi.fn().mockResolvedValue(row);
    h.api.timeIndiaPolicySet = vi.fn((b) => Promise.resolve({ ...row, mode: b.mode, enabled: b.mode === 'on', startDate: b.startDate }));
    inGroup(<IndiaContractorPolicySettings company="co-a" />);
    await screen.findByRole('switch');
    fireEvent.change(screen.getByRole('textbox', { name: 'Policy Starts' }), { target: { value: '2026-11-15' } });
    await waitFor(() => expect(group.dirty).toBe(true));
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(h.api.timeIndiaPolicySet).toHaveBeenCalledWith({ mode: 'off', startDate: '2026-11-01' }, 'co-a'));
    await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked());
    expect(group.dirty).toBe(true);
    await expect(group.saves[0]()).resolves.toBe(true);
    expect(h.api.timeIndiaPolicySet).toHaveBeenLastCalledWith({ mode: 'off', startDate: '2026-11-15' }, 'co-a');
  });
});

describe('California', () => {
  it('a minimum wage is saved with the day it starts, and lists what applies when', async () => {
    h.api.caReviewSettings = vi.fn().mockResolvedValue({ minWage: 16.9, minWages: [{ from: '', minWage: 16.9 }, { from: '2027-07-01', minWage: 17.5 }] });
    h.api.caReviewSaveSettings = vi.fn().mockResolvedValue({});
    render(<MinWageForm />);
    expect(await screen.findByText('Before 07/01/2027')).toBeTruthy();
    expect(screen.getByText('$17.50/hr')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Remove the amount from 07\/01\/2027/ })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Minimum Wage'), { target: { value: '18' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Starts On' }), { target: { value: '2028-01-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.api.caReviewSaveSettings).toHaveBeenCalledWith({ minWage: 18, startsOn: '2028-01-01' }));
  });

  it('a vacation policy not in force yet can be withdrawn; one in force cannot', async () => {
    const at = (effectiveDate) => ({ effectiveDate, capMultiplier: 1.5, levels: [{ fromYears: 1, annualHours: 40, warningHours: 50 }] });
    h.api.caVacation = vi.fn().mockResolvedValue({ policies: [at('2027-02-01'), at('2027-06-01')], ahead: ['2027-06-01'], template: at('2027-02-01'), canEdit: true, people: [] });
    render(<CaVacationSettings />);
    expect(await screen.findByText(/^On since 02\/01\/2027/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Withdraw the policy starting 06\/01\/2027/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Withdraw the policy starting 02\/01\/2027/ })).toBeNull();
  });
});

describe('app ratings', () => {
  it('a refused rating goes back and says why', async () => {
    h.api.timeRatings = vi.fn().mockResolvedValue([{ key: 'slack', kind: 'app', label: 'Slack', rating: 'productive' }]);
    h.api.timeSetRating = vi.fn().mockRejectedValue(new Error('This rating applies to every company.'));
    render(<RatingsList seed={[]} />);
    fireEvent.click(await screen.findByTitle('Unproductive'));
    expect(await screen.findByText('Slack: This rating applies to every company.')).toBeTruthy();
    expect(screen.getByTitle('Productive').style.color).toBe('rgb(255, 255, 255)');
  });

  it('a failed load is an error, never an empty list', async () => {
    h.api.timeRatings = fails();
    render(<RatingsList seed={[]} />);
    expect(await screen.findByText('No network')).toBeTruthy();
    expect(screen.queryByText(/No apps or websites tracked yet/)).toBeNull();
  });

  it('someone limited to their company rates for it, never for every company', async () => {
    h.role = { ...h.role, hrTeam: true };
    h.api.timeMonitoringCompanies = vi.fn().mockResolvedValue([{ id: 'co-a', name: 'A' }]);
    h.api.timeRatings = vi.fn();
    h.api.timeCompanyRatings = vi.fn().mockResolvedValue([]);
    render(<RatingsModal seed={[]} onClose={() => {}} />);
    await waitFor(() => expect(h.api.timeCompanyRatings).toHaveBeenCalledWith('co-a'));
    expect(screen.queryByRole('option', { name: 'Every company' })).toBeNull();
    expect(h.api.timeRatings).not.toHaveBeenCalled();
  });
});
