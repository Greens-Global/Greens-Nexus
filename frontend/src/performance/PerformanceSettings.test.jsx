import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// Settings > Performance (01/01/2027): three groups share one saved row, so
// each sends only what changed, resets only its own settings and says "its
// own" about those - sending the whole copy back refused everyone but a Super
// Administrator, and one reset wiped the other two.

const m = { perfSettings: vi.fn(), perfSettingsSave: vi.fn(), perfBonusPlans: vi.fn(), perfBonusPlanHistory: vi.fn() };
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => m[k] || (async () => []) }) }));
const { PerformanceReminderSettings, PerformanceKudosSettings } = await import('./PerformanceSettings');
const { BonusPlanSettings } = await import('./BonusPlans');

const meta = (own, over = {}) => ({ company: 'c1', override: own.length > 0, overrideKeys: own, canEdit: true, companies: [],
  settings: { checkinEveryDays: 14, oneOnOneReminder: true, kudosValues: ['Ownership'], kudosTeams: { id: 'ch' }, kudosTeamsChatId: '', ...over } });
beforeEach(() => { m.perfSettingsSave.mockImplementation(() => Promise.resolve(meta(['oneOnOneReminder'], { oneOnOneReminder: false }))); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Performance settings', () => {
  it('a switch sends itself alone and leaves a half-typed number', async () => {
    m.perfSettings.mockResolvedValue(meta([]));
    render(<PerformanceReminderSettings company="c1" />);
    const days = await screen.findByLabelText('Days between updates');
    fireEvent.change(days, { target: { value: '30' } });
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(m.perfSettingsSave).toHaveBeenCalledWith({ company: 'c1', settings: { oneOnOneReminder: false }, reset: false }));
    await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled());
    expect(screen.getByLabelText('Days between updates')).toHaveValue(30);
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }, { timeout: 4000 }));
    await waitFor(() => expect(m.perfSettingsSave).toHaveBeenLastCalledWith({ company: 'c1', settings: { checkinEveryDays: 30 }, reset: false }));
  });

  it('Use the Default names its own settings', async () => {
    m.perfSettings.mockResolvedValue(meta(['kudosValues', 'kudosTeams']));
    render(<PerformanceKudosSettings company="c1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the Default' }));
    await waitFor(() => expect(m.perfSettingsSave).toHaveBeenCalledWith({ company: 'c1', settings: {}, reset: true, resetKeys: ['kudosValues'] }));
  });

  it("another group's own settings are not this one's", async () => {
    m.perfSettings.mockResolvedValue(meta(['kudosTeams']));
    const onOverride = vi.fn();
    render(<PerformanceReminderSettings company="c1" onOverride={onOverride} />);
    expect(await screen.findByText('This company uses the default.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use the Default' })).toBeNull();
    await waitFor(() => expect(onOverride).toHaveBeenLastCalledWith(false));   // told just after the words are drawn
  });
});

describe('Bonus plan history', () => {
  it('a failed read says so with Retry - never "No saves recorded yet."', async () => {
    m.perfBonusPlans.mockResolvedValue({ roles: [{ id: 'r1', name: 'Analyst', members: 1, canEdit: true, plan: { id: 'p1', active: true, targetPct: 5, period: 'monthly' } }] });
    m.perfBonusPlanHistory.mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
    render(<BonusPlanSettings company="c1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'History' }));
    expect(await screen.findByText("Couldn't load this plan's history right now.")).toBeInTheDocument();
    expect(screen.queryByText('No saves recorded yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No saves recorded yet.')).toBeInTheDocument();
  });
});
