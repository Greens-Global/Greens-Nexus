import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// One notes timeline (Neil, Oct 14): newest first, each with who and when;
// anyone who can see the candidate adds a note.

let history = [
  { kind: 'move', fromStage: '', toStage: 'applied', note: 'Candidate added', byName: 'Hana Hr', createdAt: '2026-10-01T16:00:00Z' },
  { kind: 'note', fromStage: 'applied', toStage: 'applied', note: 'Strong resume', byName: 'Hana Hr', createdAt: '2026-10-02T16:00:00Z' },
  { kind: 'interview', fromStage: '', toStage: 'interview', note: 'Scored 82/100. Clear and organized.', byName: 'Neil K', createdAt: '2026-10-05T16:00:00Z' },
];
const add = vi.fn(() => { history = [...history, { kind: 'note', note: 'Checked references', byName: 'Hana Hr', createdAt: '2026-10-06T16:00:00Z' }]; return Promise.resolve({ ok: true }); });
vi.mock('../api', () => ({ api: {
  getCandidateHistory: () => Promise.resolve(history),
  addCandidateNote: (...a) => add(...a),
  getPeopleDirectory: () => Promise.resolve([{ email: 'neil@greensglobal.com', photoUrl: 'https://x.supabase.co/neil.jpg' }]),
} }));
const { default: CandidateNotes } = await import('./CandidateNotes');

describe('CandidateNotes', () => {
  it('shows every note, move and interview with who wrote it, and adds a note', async () => {
    render(<CandidateNotes candidateId="c1" />);
    await waitFor(() => expect(screen.getByText('Strong resume')).toBeTruthy());
    expect(screen.getByText('Interview finished')).toBeTruthy();
    expect(screen.getByText(/Scored 82\/100/)).toBeTruthy();
    expect(screen.getAllByText(/Hana Hr ·/).length).toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'Checked references' } });
    fireEvent.click(screen.getByText('Add Note'));
    await waitFor(() => expect(screen.getByText('Checked references')).toBeTruthy());
    expect(add).toHaveBeenCalledWith('c1', 'Checked references');
  });

  it('a stage note with no move reads once: no stray dash, the name not twice', async () => {
    history = [{ kind: 'move', fromStage: 'offer', toStage: 'offer', note: 'Verified and sent by Charmi Desai', byName: 'Charmi Desai', createdAt: '2026-10-07T16:00:00Z' }];
    const { container } = render(<CandidateNotes candidateId="c2" />);
    await waitFor(() => expect(screen.getByText('Verified and sent by Charmi Desai')).toBeTruthy());
    const line = container.textContent;
    expect(line).not.toMatch(/- Verified/);
    expect(line.split('Charmi Desai').length - 1).toBe(1);
  });

  // Neil, 12/08/2026: "Anytime anyone makes a comment, it should always show their profile picture."
  it('a note shows its writer\'s profile photo; an edit reads as Details Changed', async () => {
    history = [
      { kind: 'note', fromStage: 'decision', toStage: 'decision', note: 'Strong on ops', byEmail: 'neil@greensglobal.com', byName: 'Neil K', createdAt: '2026-12-08T16:00:00Z' },
      { kind: 'edit', fromStage: 'decision', toStage: 'decision', note: 'Role changed from A to B.', byEmail: 'hana@greensglobal.com', byName: 'Hana Hr', createdAt: '2026-12-08T17:00:00Z' },
    ];
    const { container } = render(<CandidateNotes candidateId="c3" />);
    await waitFor(() => expect(container.querySelector('img[src="https://x.supabase.co/neil.jpg"]')).toBeTruthy());
    expect(screen.getByText('Details changed')).toBeTruthy();
    expect(screen.getByText(/Role changed from A to B\./)).toBeTruthy();
  });

  // 12/28/2026: grouped by the UTC day, a note at 5:30 PM in California sat under tomorrow.
  it('a note stands under the reader\'s own day', async () => {
    const at = new Date(2026, 11, 28, 23, 30);
    history = [{ kind: 'note', note: 'Late one', byName: 'Hana Hr', createdAt: at.toISOString() },
      { kind: 'note', note: 'Early one', byName: 'Hana Hr', createdAt: new Date(2026, 11, 28, 0, 30).toISOString() }];
    render(<CandidateNotes candidateId="c4" />);
    await waitFor(() => expect(screen.getByText('Late one')).toBeTruthy());
    expect(screen.getAllByText('12/28/2026')).toHaveLength(1);
    expect(screen.queryByText(/12\/2[79]\/2026/)).toBeNull();
  });
});
