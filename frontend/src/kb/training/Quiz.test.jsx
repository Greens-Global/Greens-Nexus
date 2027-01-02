// Neil, 01/01/2027: "it told me I passed but never showed me what I missed",
// and See Your Certificate did nothing.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('../../lib/useIsMobile', () => ({ useIsMobile: () => false, default: () => false }));
const Q = [{ _id: 'q1', type: 'single', q: 'Is incognito private?', options: ['True', 'False'] }, { _id: 'q2', type: 'single', q: 'Who checks the work?', options: ['You', 'Claude'] }];
const row = (id, q, mine, right, correct, reveal = true) => ({ id, type: 'single', q, correct, explanation: `Why ${id}.`, lesson_id: 'l1', lesson_title: 'Projects', yours: [], unanswered: false,
  options: Q.find((x) => x._id === id).options.map((t) => ({ text: t, picked: t === mine, ...(reveal ? { right: t === right } : {}) })) });
const base = { id: 'c1', title: 'AI Fundamentals', status: 'published', my_status: 'In Progress', my_pct: 90, est_minutes: 30, delivery: 'online', overview: [], tags: [], sessions: [], owner_name: 'Alex Rivera', completed_at: '',
  lessons: [{ _id: 'l1', title: 'Projects', type: 'text', done: true, reading_minutes: 3, blocks: { type: 'doc', content: [] }, headings: [] }],
  quiz: { question_count: 2, draw: 2, pass_pct: 50, tries_allowed: 3, tries_used: 0, tries_left: 3, passed: false, locked: false } };
const done = { ...base, my_status: 'Completed', my_pct: 100, completed_at: '2027-01-02T07:33:00Z', quiz: { ...base.quiz, passed: true, score: 50 },
  certificate: { id: 'cert1', serial: 'CERT-2027-00001', issued_on: '2027-01-01', expires_at: '', user_name: 'Neil Kadakia', course_title: 'AI Fundamentals', score: 50 } };
const api = vi.hoisted(() => ({ kbCourse: vi.fn(), kbQuizStart: vi.fn(), kbQuizSubmit: vi.fn(), kbQuizReview: vi.fn(), kbCertificatePdf: vi.fn() }));
vi.mock('../../api', () => ({ api, default: api, saveBlob: vi.fn(), API_BASE: '' }));
const { default: CoursePlayer } = await import('./CoursePlayer');
const { ToastProvider } = await import('../components/Toast');
const show = () => render(<ToastProvider><CoursePlayer id="c1" me={{ name: 'Neil Kadakia' }} /></ToastProvider>);
beforeEach(() => { sessionStorage.clear(); Object.values(api).forEach((f) => f.mockReset()); api.kbQuizStart.mockResolvedValue({ attempt_id: 'a1', questions: Q, pass_pct: 50, try_number: 1 }); });
afterEach(cleanup);
const answer = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Start the Quiz' }));
  fireEvent.click(await screen.findByLabelText('True'));
  fireEvent.click(screen.getByLabelText('You'));
  fireEvent.click(screen.getByRole('button', { name: 'Submit Answers' }));
};

describe('the final quiz', () => {
  it('a pass opens the certificate itself, with what was missed, the right answer and why', async () => {
    api.kbCourse.mockResolvedValueOnce(base).mockResolvedValue(done);
    api.kbQuizSubmit.mockResolvedValue({ passed: true, score: 50 });
    api.kbQuizReview.mockResolvedValue({ found: true, score: 50, correct: 1, total: 2, review: [row('q1', Q[0].q, 'True', 'False', false), row('q2', Q[1].q, 'You', 'You', true)] });
    show();
    await answer();
    expect(await screen.findByRole('img', { name: /Certificate of Completion\. Neil Kadakia, AI Fundamentals\. Completed 01\/01\/2027/ })).toBeTruthy();
    const missed = (await screen.findByText('What You Missed')).closest('section');
    expect(within(missed).getByText('False').closest('li').textContent).toContain('Right answer');
    expect(within(missed).getByText('True').closest('li').textContent).toContain('Your answer');
    expect(within(missed).getByText('Why q1.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download Certificate' })).toBeTruthy();
    expect(screen.getByText('How Was This Course?')).toBeTruthy();   // nobody could reach it before
    fireEvent.click(within(missed).getByRole('button', { name: 'Reread Projects' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Projects' })).toBeTruthy();
  });

  it('a miss names what to reread and never the right answer', async () => {
    api.kbCourse.mockResolvedValue(base);
    api.kbQuizSubmit.mockResolvedValue({ passed: false, score: 0, correct: 0, total: 2, pass_pct: 50, tries_left: 2, review: [row('q1', Q[0].q, 'True', 'False', false, false)] });
    show();
    await answer();
    expect(await screen.findByRole('heading', { name: 'Not Yet' })).toBeTruthy();
    expect(screen.queryByText('Right answer')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reread Projects' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try Again' })).toBeTruthy();
  });

  it('answers picked before a reload are still picked', async () => {
    api.kbCourse.mockResolvedValue(base);
    const a = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Start the Quiz' }));
    fireEvent.click(await screen.findByLabelText('True'));
    a.unmount();
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Start the Quiz' }));
    await waitFor(() => expect(screen.getByLabelText('True').checked).toBe(true));
  });
});
