import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { GroupDirtyContext, makeGroupReporter, saveAll } from '../lib/groupDirty';

// The unsaved-changes prompt leaves the page only when a form's save says
// `true` (lib/groupDirty.js): both forms here used to save and answer nothing.
const api = vi.hoisted(() => ({}));
vi.mock('../api', () => ({ api }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, canAccessModule: () => true }) }));
vi.mock('../operations/UnitClasses', () => ({ default: () => null }));
vi.mock('../components/TimeInsights', () => ({ RatingsList: () => null }));

const { RefiSpreadPanel, TicketPropertyRulesPanel } = await import('./SettingsPanels');
afterEach(cleanup);

// Renders a form as Settings does and hands back the saves the prompt would run.
function mount(ui) {
  const heard = { saves: [] };
  const report = makeGroupReporter((dirty, saves) => { heard.saves = dirty ? saves : []; });
  render(<GroupDirtyContext.Provider value={report}>{ui}</GroupDirtyContext.Provider>);
  return heard;
}

describe('Save and Leave', () => {
  it('the refinance spread says true once saved, false when refused', async () => {
    api.markets = () => Promise.resolve({ refiSpreadPct: 2 });
    api.saveRefiSpread = vi.fn(() => Promise.reject(new Error('No')));
    const heard = mount(<RefiSpreadPanel />);
    fireEvent.change(await screen.findByLabelText('Refinance spread'), { target: { value: '2.5' } });
    await waitFor(() => expect(heard.saves).toHaveLength(1));
    expect(await saveAll(heard.saves)).toBe(false);
    api.saveRefiSpread = vi.fn(() => Promise.resolve({ refiSpreadPct: 2.5 }));
    expect(await saveAll(heard.saves)).toBe(true);
    expect(api.saveRefiSpread).toHaveBeenCalledWith(2.5);
  });

  it('the ticket property rules save from the prompt too', async () => {
    api.getTicketPropertyRulesFresh = () => Promise.resolve({ requiredServiceAreas: [], requiredTopics: [] });
    api.saveTicketPropertyRules = vi.fn(() => Promise.resolve({ requiredServiceAreas: [], requiredTopics: ['Gate Access'] }));
    const heard = mount(<TicketPropertyRulesPanel />);
    fireEvent.change(await screen.findByLabelText('Help Topics That Need a Property'), { target: { value: 'Gate Access' } });
    await waitFor(() => expect(heard.saves).toHaveLength(1));
    expect(await saveAll(heard.saves)).toBe(true);
  });
});
