// A course reads like Documentation (Neil, 12/24/2026: the courses "look cheap
// and unprofessional compared to the documentation module"): the lesson is
// built from Documentation's own page parts, and a course may run in parts.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('../../lib/useIsMobile', () => ({ useIsMobile: () => false, default: () => false }));
vi.mock('../../lib/useActionCounts', () => ({ useActionCounts: () => ({}), tabCount: () => 0, moduleCount: () => 0, withBadges: (t) => t, DATA_WRITTEN: 'nexus:data-written' }));

const doc = { type: 'doc', content: [
  { type: 'paragraph', content: [{ type: 'text', text: 'Lead paragraph.' }] },
  { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'The Three Signals' }] },
  { type: 'paragraph', content: [{ type: 'text', text: 'Body.' }] },
  { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Key Points' }] },
  { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One.' }] }] }] },
] };
const heads = [{ level: 2, text: 'The Three Signals', anchor: 'h-1' }, { level: 2, text: 'Key Points', anchor: 'h-3' }];
const COURSE = {
  id: 'crs_1', title: 'Nexus Fundamentals', description: 'How to succeed in Nexus.', status: 'published', my_status: 'Not Started', my_pct: 0, est_minutes: 30, delivery: 'online', level: 'foundations',
  overview: ['Get set up on day one'],
  lessons: [
    { _id: 'l1', title: 'Your First Day in Nexus', summary: 'Sign in.', part: 'Start Here', type: 'text', done: false, reading_minutes: 3, blocks: doc, headings: heads, docs: ['getting-started', 'no-such-page'] },
    { _id: 'l2', title: 'Find Anything in Two Seconds', summary: '', part: 'Start Here', type: 'text', done: false, reading_minutes: 4, blocks: doc, headings: heads },
    { _id: 'l3', title: 'Punch In, Break, Punch Out', summary: '', part: 'Get Paid Correctly', type: 'text', done: false, reading_minutes: 4, blocks: doc, headings: heads },
  ],
  quiz: { question_count: 10, draw: 5, pass_pct: 80, tries_allowed: 3, tries_used: 0, passed: false, locked: true },
  can_edit: false, teaches: [], tags: [], sessions: [],
};
vi.mock('../../api', () => {
  const named = { kbCourse: () => Promise.resolve(COURSE) };
  const api = new Proxy({}, { get: (_, k) => named[k] || (() => Promise.resolve([])) });
  return { api, default: api, saveBlob: () => {}, API_BASE: 'http://localhost:8000' };
});

// the same rule as the Documentation tab decides which pages a reader may open
vi.mock('../../contexts/RoleContext', async (importOriginal) => ({ ...(await importOriginal()), useRole: () => ({ isExternal: false, can: () => false, myGrantedModules: new Set() }) }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));

const { default: CoursePlayer } = await import('./CoursePlayer');
const { ToastProvider } = await import('../components/Toast');
afterEach(cleanup);

describe('a course reads like Documentation', () => {
  it('opens on a Documentation page with the outline in parts', async () => {
    render(<ToastProvider><CoursePlayer id="crs_1" me={{}} /></ToastProvider>);
    expect(await screen.findByRole('heading', { level: 1, name: 'Nexus Fundamentals' })).toBeTruthy();
    expect(document.querySelector('.kb-course-home .docs-article .docs-page-head')).toBeTruthy();
    expect([...document.querySelectorAll('.kb-course-facts dt')].map((e) => e.textContent)).toEqual(['Lessons', 'Time', 'Final Quiz', 'When You Finish']);
    // a part is named once, over its first lesson
    expect([...document.querySelectorAll('.kb-outline-part')].map((e) => e.textContent)).toEqual(['Start Here', 'Get Paid Correctly']);
    expect(document.querySelector('.docs-gains.kb-course-gains').textContent).toContain('Get set up on day one');
  });

  it('draws a lesson from the path, the facts and On This Page', async () => {
    render(<ToastProvider><CoursePlayer id="crs_1" lesson="l1" me={{}} /></ToastProvider>);
    expect(await screen.findByRole('heading', { level: 1, name: 'Your First Day in Nexus' })).toBeTruthy();
    expect(document.querySelector('.kb-player.kb-course .docs-article.kb-lesson-article')).toBeTruthy();
    expect(document.querySelector('.docs-crumb').textContent).toBe('Nexus Fundamentals/Lesson 1 of 3');
    expect([...document.querySelectorAll('.docs-facts--3 dt')].map((e) => e.textContent)).toEqual(['Reading Time', 'Course Progress', 'Up Next']);
    expect([...document.querySelectorAll('.docs-toc-item')].map((e) => e.textContent)).toEqual(['The Three Signals', 'Key Points']);
    expect([...document.querySelectorAll('.kb-course-part')].map((e) => e.textContent)).toEqual(['Start Here', 'Get Paid Correctly']);
    // the closing sections are named, so the page can dress them
    expect(document.querySelector('h2[data-h="key-points"]')).toBeTruthy();
    // one line a lesson: its minutes sit beside its name
    expect(document.querySelector('.kb-lesson.on .kb-lesson-line').textContent).toBe('Your First Day in Nexus3 min');
    fireEvent.click(screen.getAllByText('Find Anything in Two Seconds')[0]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Find Anything in Two Seconds' })).toBeTruthy();
  });

  it('lists the Documentation pages a lesson teaches from, each opening that page', async () => {
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    render(<ToastProvider><CoursePlayer id="crs_1" lesson="l1" me={{}} /></ToastProvider>);
    const row = await screen.findByRole('button', { name: /Getting Started/ });
    expect(document.querySelectorAll('.kb-lesson-doclist li').length).toBe(1);   // a page id the guide does not have is never shown
    fireEvent.click(row);
    window.removeEventListener('nexus:navigate', on);
    expect(seen).toEqual([{ view: 'support', sub: 'documentation' }]);
  });
});

