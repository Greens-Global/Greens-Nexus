import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

// What is typed in the Interview Room is never wiped (12/28/2026): while Nexus
// waits for the Teams transcript the room looks again every 15 seconds, and
// that look used to put the server's copy over the box being typed in.

const round = (over) => ({ id: 'iv1', status: 'live', at: '2026-12-28T17:00:00Z', followupStatus: 'waiting',
  followupNote: 'Waiting for Teams', answers: [{ qid: 'q1', q: 'Why storage?', group: 'competence', groupLabel: 'Competence', answer: '' },
    { qid: 'q2', q: 'When can you start?', group: 'competence', groupLabel: 'Competence', answer: '' }], ...over });
const ctl = { server: null, patches: [], hold: null };
vi.mock('../api', () => ({
  api: {
    hiringOptions: () => Promise.resolve({ aiEnabled: false }),
    ivList: () => Promise.resolve([ctl.server]),
    ivPatch: (id, data) => { ctl.patches.push(data); const out = { ...ctl.server, ...data }; return ctl.hold ? ctl.hold.then(() => out) : Promise.resolve(out); },
    getCandidateHistory: () => Promise.resolve([]),
  },
}));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: vi.fn(), prompt: vi.fn(), alert: vi.fn() } }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'hr@x.com' }) }));
const { InterviewPanel } = await import('./Interviews');

const boxes = () => screen.getAllByPlaceholderText('Their answer');
const later = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open(over) {
  vi.useFakeTimers();
  ctl.server = round(over); ctl.patches = []; ctl.hold = null;
  render(<InterviewPanel candidate={{ id: 'c1', firstName: 'Ana', lastName: 'Bell' }} onClose={() => {}} />);
  await later(0);
}
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('the Interview Room keeps what is typed', () => {
  it.each(['live', 'completed'])('through the 15-second look while the round is %s, and still brings in the rest', async (status) => {
    await open({ status });
    fireEvent.change(boxes()[0], { target: { value: 'Ten years in storage' } });
    ctl.server = round({ status, answers: [ctl.server.answers[0], { ...ctl.server.answers[1], answer: 'From the transcript' }] });
    await later(15_000);
    expect(boxes()[0].value).toBe('Ten years in storage');
    expect(boxes()[1].value).toBe('From the transcript');
  });

  it('once saved, the server\'s copy is shown again', async () => {
    await open({ status: 'live' });
    fireEvent.change(boxes()[0], { target: { value: 'Ten years' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Save/ })); });
    expect(ctl.patches[0].answers[0].answer).toBe('Ten years');
    ctl.server = round({ status: 'live', answers: [{ ...ctl.server.answers[0], answer: 'Ten years, two sites' }, ctl.server.answers[1]] });
    await later(15_000);
    expect(boxes()[0].value).toBe('Ten years, two sites');
  });

  it('words typed while a save is on its way are kept', async () => {
    await open({ status: 'live' });
    fireEvent.change(boxes()[0], { target: { value: 'Ten' } });
    let release;
    ctl.hold = new Promise(r => { release = r; });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    fireEvent.change(boxes()[0], { target: { value: 'Ten years' } });
    await act(async () => { release(); });
    await later(0);
    expect(boxes()[0].value).toBe('Ten years');
  });
});
