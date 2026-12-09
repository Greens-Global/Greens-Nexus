// The quiz and the checkpoint (12/09/2026): a checkpoint says right or not
// under each question and names the answer, with Try These Again; the quiz
// keeps its answers on this device until it is submitted, a Submit with
// questions left points at the first one, and "Reread" opens the lesson.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../lib/useIsMobile', () => ({ useIsMobile: () => false, default: () => false }));
vi.mock('../../lib/useActionCounts', () => ({ useActionCounts: () => ({}), tabCount: () => 0, moduleCount: () => 0, withBadges: (t) => t, DATA_WRITTEN: 'nexus:data-written' }));

const para = (t) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
const base = {
  id: 'crs_q', title: 'Self-Storage Fundamentals', status: 'published', my_status: 'In Progress', my_pct: 50, est_minutes: 30, delivery: '',
  can_edit: false, teaches: [], tags: [], sessions: [],
};
const CP_COURSE = {
  ...base,
  lessons: [
    { _id: 'l1', title: 'Units and Sizes', type: 'lesson', done: true, reading_minutes: 4, blocks: para('Units body.') },
    { _id: 'cp', title: 'Check Yourself', type: 'checkpoint', done: false, question_count: 2 },
  ],
  quiz: { question_count: 10, draw: 5, pass_pct: 80, tries_allowed: 3, tries_used: 0, passed: false, locked: true },
};
const QUIZ_COURSE = {
  ...base,
  lessons: [
    { _id: 'l1', title: 'Units and Sizes', type: 'lesson', done: true, reading_minutes: 4, blocks: para('Units body.') },
    { _id: 'l2', title: 'The Lien Process', type: 'lesson', done: true, reading_minutes: 6, blocks: para('Lien body.') },
  ],
  quiz: { question_count: 10, draw: 2, pass_pct: 80, tries_allowed: 3, tries_used: 1, passed: false, locked: false,
    last: { score: 50, missed: [{ id: 'q9', lesson_id: 'l2', lesson_title: 'The Lien Process' }] } },
};
const QS = [
  { _id: 'q1', type: 'single', q: 'Which unit fits a one-bedroom?', options: ['5 x 5', '10 x 10'] },
  { _id: 'q2', type: 'tf', q: 'A lien sale needs a notice.', options: ['True', 'False'] },
];
let current = CP_COURSE;
const calls = { cpStart: 0 };
vi.mock('../../api', () => {
  const named = {
    kbCourse: () => Promise.resolve(current),
    kbCheckpointStart: () => { calls.cpStart += 1; return Promise.resolve({ attempt_id: `cp${calls.cpStart}`, questions: QS }); },
    kbCheckpointSubmit: () => Promise.resolve({ correct: 1, total: 2, missed: [], results: [
      { id: 'q1', ok: false, explanation: 'A 10 x 10 holds a one-bedroom.', answer: ['10 x 10'] },
      { id: 'q2', ok: true, explanation: '', answer: [] },
    ] }),
    kbQuizStart: () => Promise.resolve({ attempt_id: 'qa_1', questions: QS, pass_pct: 80, tries_left: 1 }),
  };
  const api = new Proxy({}, { get: (_, k) => named[k] || (() => Promise.resolve([])) });
  return { api, default: api, saveBlob: () => {}, API_BASE: 'http://localhost:8000' };
});

const { default: CoursePlayer } = await import('./CoursePlayer');
const { ToastProvider } = await import('../components/Toast');
beforeEach(() => { window.localStorage.clear(); calls.cpStart = 0; });
afterEach(cleanup);

describe('a checkpoint', () => {
  it('explains each answer after Check and can be tried again', async () => {
    current = CP_COURSE;
    render(<ToastProvider><CoursePlayer id="crs_q" lesson="cp" me={{}} /></ToastProvider>);
    await screen.findByText(/Which unit fits a one-bedroom/);
    const check = screen.getByRole('button', { name: /Check My Answers/ });
    expect(check.disabled).toBe(true);   // every question first
    fireEvent.click(screen.getByLabelText('5 x 5'));
    fireEvent.click(screen.getByLabelText('True'));
    fireEvent.click(screen.getByRole('button', { name: /Check My Answers/ }));
    expect(await screen.findByText('1 of 2 right')).toBeTruthy();
    expect(screen.getByText('Not quite.')).toBeTruthy();
    expect(screen.getByText('10 x 10', { selector: 'b' })).toBeTruthy();
    expect(screen.getByText('Right.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Try These Again/ }));
    await waitFor(() => expect(calls.cpStart).toBe(2));
    expect(await screen.findByRole('button', { name: /Check My Answers/ })).toBeTruthy();
  });
});

describe('the final quiz', () => {
  it('opens the lesson to reread, keeps answers on the device and points at what is left', async () => {
    current = QUIZ_COURSE;
    window.localStorage.setItem('nx-kb-quiz:qa_1', JSON.stringify({ at: Date.now(), answers: { q2: [0], gone: [1] } }));
    const { unmount } = render(<ToastProvider><CoursePlayer id="crs_q" me={{}} /></ToastProvider>);
    expect(await screen.findByRole('button', { name: /Reread The Lien Process/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Continue the Quiz|Start the Quiz/ }));
    expect(await screen.findByText(/1 of 2 answered/)).toBeTruthy();   // q2 came back from the draft
    expect(screen.getByLabelText('True').checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Submit Answers/ }));
    await waitFor(() => expect(document.querySelector('#kb-q-q1.nudge')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('10 x 10'));
    expect(JSON.parse(window.localStorage.getItem('nx-kb-quiz:qa_1')).answers).toEqual({ q2: [0], q1: [1] });
    unmount();
  });

  it('Reread opens that lesson', async () => {
    current = QUIZ_COURSE;
    render(<ToastProvider><CoursePlayer id="crs_q" me={{}} /></ToastProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /Reread The Lien Process/ }));
    expect(await screen.findByText('Lien body.')).toBeTruthy();
  });
});
