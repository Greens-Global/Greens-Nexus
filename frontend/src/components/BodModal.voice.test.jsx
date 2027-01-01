// BOD / EOD by voice (Neil, Oct 30 2026): the mic on the task list makes
// each spoken phrase its own line, under what is already there, so the Teams
// post still reads one task per line; the message mic types inline.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ accounts: [{ name: 'Neil Kadakia', username: 'neil@greensglobal.com' }] }) }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com', actingAs: null, realEmail: 'neil@greensglobal.com' }) }));
vi.mock('../msalInstance', () => ({ msalInstance: { getActiveAccount: () => ({ username: 'neil@greensglobal.com' }) } }));
vi.mock('../lib/geoPosition', () => ({ getPosition: vi.fn(async () => null), PUNCH_GEO_MS: { in: 10 } }));
vi.mock('../lib/punchLocation', () => ({ locationPermission: vi.fn(async () => 'granted') }));
vi.mock('../lib/bodQueue', () => ({ bodDurable: vi.fn(async () => ({})), newBodId: () => 'bod_1' }));
const tasksDelta = vi.hoisted(() => ({ rows: [] }));
vi.mock('../api', () => {
  const named = { timeMyChat: async () => ({ chatId: '', chatName: '' }), getTasks: async () => [], getTasksDelta: async () => ({ tasks: tasksDelta.rows }), timeStatus: async () => null, timeWhere: async () => ({ label: '' }) };
  return { api: new Proxy({}, { get: (_, k) => named[k] || (async () => ({})) }) };
});

const { default: BodModal, addSpokenLine, taskLinesOf } = await import('./BodModal');

afterEach(() => { cleanup(); delete window.webkitSpeechRecognition; try { localStorage.clear(); } catch { /* none */ } });

describe('addSpokenLine', () => {
  it('puts each phrase on its own capitalized line', () => {
    expect(addSpokenLine('', 'call the vendor')).toBe('Call the vendor');
    expect(addSpokenLine('Call the vendor\n', 'order the gravel')).toBe('Call the vendor\nOrder the gravel');
    expect(addSpokenLine('Call the vendor', '   ')).toBe('Call the vendor');
  });
});

describe('the task list in the post', () => {
  it('drops typed numbering and keeps a number the task starts with', () => {
    expect(taskLinesOf('1. Call Bo\n2) Order gravel\n3: Walk the site\n4)Invoice')).toEqual(['Call Bo', 'Order gravel', 'Walk the site', 'Invoice']);
    const own = ['3 vendor calls', '2026 budget review', '10/12 site visit', '10:30 call', '2.5 tons of base'];
    expect(taskLinesOf(own.join('\n'))).toEqual(own);
  });
});

describe('the draft kept in the tab', () => {
  afterEach(() => sessionStorage.clear());
  const open = (savedAt) => {
    sessionStorage.setItem('nexus:bodDraft:eod', JSON.stringify({ id: 'x', savedAt, message: 'Wrapped up', tasks: '', pending: '' }));
    return act(async () => { render(<BodModal mode="eod" onClose={vi.fn()} />); });
  };
  it('comes back within the workday', async () => {
    await open(Date.now() - 3600000);
    expect(screen.getByDisplayValue('Wrapped up')).toBeTruthy();
  });
  it("never hands yesterday's to today's post", async () => {
    await open(Date.now() - 24 * 3600000);
    expect(screen.queryByDisplayValue('Wrapped up')).toBeNull();
  });
  it('does not keep the list Nexus filled in', async () => {
    tasksDelta.rows = [{ title: 'Close the gate', assigneeId: 'neil@greensglobal.com', completed: true, completedAt: new Date().toISOString() }];
    await act(async () => { render(<BodModal mode="eod" onClose={vi.fn()} />); });
    expect(await screen.findByDisplayValue('Close the gate')).toBeTruthy();
    expect(JSON.parse(sessionStorage.getItem('nexus:bodDraft:eod')).tasks).toBe('');
  });
});

describe('BodModal dictation', () => {
  it('says each task onto its own line', async () => {
    let rec;
    window.webkitSpeechRecognition = function SR() { rec = this; this.start = vi.fn(); this.stop = vi.fn(() => this.onend?.()); this.abort = vi.fn(); };
    await act(async () => { render(<BodModal mode="bod" onClose={vi.fn()} />); });
    fireEvent.click(screen.getByRole('button', { name: /Say Each Task/ }));
    expect(rec.start).toHaveBeenCalled();
    await act(async () => { rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'walk the Temecula site' } }] }); });
    await act(async () => { rec.onresult({ resultIndex: 1, results: [{ isFinal: true, 0: { transcript: 'walk the Temecula site' } }, { isFinal: true, 0: { transcript: 'order the gravel' } }, { isFinal: true, 0: { transcript: 'call the inspector' } }] }); });
    const tasks = screen.getAllByRole('textbox').find((t) => t.value.includes('Walk the Temecula site'));
    expect(tasks.value).toBe('Walk the Temecula site\nOrder the gravel\nCall the inspector');
  });
});
