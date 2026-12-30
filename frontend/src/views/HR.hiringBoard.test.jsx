import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// The Hiring board after a move or an edit (12/28/2026): it reads the server
// again, so a card never says "No Interview Booked" over one that is booked,
// or keeps an interview the move just withdrew.

const ctl = { rows: [], canEdit: true, moved: null, metaPending: false, metaFails: false };
const apiMock = vi.hoisted(() => ({ api: null }));
const updateCandidate = vi.fn();
vi.mock('../api', () => {
  const known = {
    getCandidates: () => Promise.resolve(ctl.rows),
    headcountMeta: () => (ctl.metaFails ? Promise.reject(new Error('down')) : ctl.metaPending ? new Promise(() => {}) : Promise.resolve({ canEditHiring: ctl.canEdit })),
    updateCandidate: (...a) => updateCandidate(...a),
    hiringOptions: () => Promise.resolve({ aiEnabled: false, roles: [], departments: [], sources: [], openings: [] }),
    getPackets: () => Promise.resolve({ rolesNeedingPacket: [] }),
  };
  apiMock.api = new Proxy(known, { get: (t, k) => t[k] || (() => Promise.resolve([])) });
  return { api: apiMock.api, default: apiMock.api };
});
const confirm = vi.fn(() => Promise.resolve(true));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: (...a) => confirm(...a), prompt: vi.fn(() => Promise.resolve('')), alert: vi.fn() } }));
vi.mock('../lib/queries', async (real) => ({ ...(await real()), useEntities: () => ({ data: [] }), usePeopleDirectory: () => ({ data: [] }) }));
vi.mock('../contexts/RoleContext', async (real) => ({ ...(await real()), useRole: () => ({ canAccessModule: () => true, can: () => true, myEmail: 'hr@x.com', myGrantedModules: new Set() }) }));
const { HiringTab } = await import('../components/hiring/HiringTab');

const jane = { id: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@gmail.com', roleTitle: 'Analyst', stage: 'interview', canSkip: true, canEdit: true,
  interview: { status: 'scheduled', at: '2027-01-05T18:00:00Z', interviewers: [] } };
const show = (over = {}) => render(<HiringTab toastOk={vi.fn()} toastErr={vi.fn()} onEmployeeCreated={vi.fn()} {...over} />);
const chip = () => document.querySelector('[data-candidate=c1] [data-step-chip]')?.textContent;
const drop = (lane) => {
  const data = { getData: () => 'c1', types: ['text/x-candidate'] };
  fireEvent.drop(screen.getByRole('list', { name: `${lane} lane` }), { dataTransfer: data });
};

describe('the Hiring board', () => {
  beforeEach(() => { ctl.rows = [jane]; ctl.canEdit = true; ctl.metaPending = false; ctl.metaFails = false; updateCandidate.mockReset(); confirm.mockClear(); });

  it('moved back, the interview the server withdrew is gone from the card', async () => {
    show();
    await waitFor(() => expect(chip()).toMatch(/01\/05\/2027/));
    updateCandidate.mockImplementation(() => { ctl.rows = [{ ...jane, stage: 'screening', interview: { status: 'canceled' } }]; return Promise.resolve({ id: 'c1', stage: 'screening' }); });
    drop('Screening');
    await waitFor(() => expect(chip()).toBe('Schedule Interview'));
  });

  it('reopening names where they land', async () => {
    ctl.rows = [{ ...jane, stage: 'rejected', interview: null }];
    show();
    await screen.findByRole('list', { name: 'Decision lane' });
    updateCandidate.mockResolvedValue({ id: 'c1', stage: 'applied' });
    drop('Decision');
    await waitFor(() => expect(confirm.mock.calls[0][0]).toBe('Reopen Jane Doe in Applied?'));
    await waitFor(() => expect(updateCandidate).toHaveBeenCalledWith('c1', expect.objectContaining({ stage: 'applied' })));
  });

  it('a People viewer has no + New and no card to drag', async () => {
    ctl.canEdit = false; ctl.rows = [{ ...jane, canEdit: false }];
    show();
    const card = await screen.findByRole('button', { name: /^Jane Doe/ });
    await waitFor(() => expect(screen.queryByRole('button', { name: /New/ })).toBeNull());
    expect(card.getAttribute('draggable')).toBe('false');
  });

  // People review, 12/29/2026: + New used to show until the server said no.
  it('+ New waits for the server: not offered while the answer is out, offered once it says yes', async () => {
    ctl.metaPending = true;
    const first = show();
    await screen.findByRole('button', { name: /^Jane Doe/ });
    expect(screen.queryByRole('button', { name: /New/ })).toBeNull();
    first.unmount();
    ctl.metaPending = false;
    show();
    expect(await screen.findByRole('button', { name: /New/ })).toBeTruthy();
  });

  it('a failed read does not hide + New for good: it follows what People knows about the caller', async () => {
    ctl.metaFails = true;
    const editor = show({ canEditFallback: true });
    expect(await screen.findByRole('button', { name: /New/ })).toBeTruthy();
    editor.unmount();
    show({ canEditFallback: false });                                      // a viewer: still nothing to press
    await screen.findByRole('button', { name: /^Jane Doe/ });
    await waitFor(() => expect(screen.queryByRole('button', { name: /New/ })).toBeNull());
  });
});
