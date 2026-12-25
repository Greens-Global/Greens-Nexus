import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';

// Support > Documentation: every module page must render (it is one big data
// file, so a typo in one entry would otherwise only show up when someone
// clicks that module), search must narrow the index, and the content must
// follow the house style.

// Real NAV, so the gating under test is the same rule the left menu uses.
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
const role = { admin: false, supervisor: false, external: false, grants: new Set() };
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({
    isExternal: role.external,
    can: (r) => (r === 'administrator' ? role.admin : r === 'supervisor' ? role.admin || role.supervisor : false),
    myGrantedModules: role.grants,
  }),
}));
const as = (next) => Object.assign(role, { admin: false, supervisor: false, external: false, grants: new Set() }, next);

// The Lessons line (12/24/2026) asks the server which lessons teach from a page.
vi.mock('../api', async (importOriginal) => {
  const m = await importOriginal();
  const kbLearnDoc = (doc) => Promise.resolve(doc === 'getting-started'
    ? { courses: [{ id: 'crs_1', title: 'Nexus Fundamentals', lessons: [{ id: 'l1', title: 'Your First Day in Nexus' }, { id: 'l2', title: 'Find Anything in Two Seconds' }] }] }
    : { courses: [] });
  return { ...m, api: { ...m.api, kbLearnDoc } };
});

const SupportDocs = (await import('./SupportDocs')).default;
const { DOCS, DOC_GROUPS } = await import('./docsContent');
const { default: DocShot, shotLegend, SHOT_KEYS } = await import('./DocShots');

const indexButtons = (container) => [...container.querySelectorAll('.docs-index-item')];

describe('Support documentation', () => {
  it('opens on Getting Started', () => {
    as({});
    render(<SupportDocs />);
    expect(screen.getByRole('heading', { level: 2, name: 'Getting Started' })).toBeTruthy();
    expect(screen.getByText('Find Anything in Two Seconds')).toBeTruthy();
  });

  it('renders every module page without crashing (admins see them all)', () => {
    as({ admin: true });
    const { container } = render(<SupportDocs />);
    expect(indexButtons(container)).toHaveLength(DOCS.length);
    for (const doc of DOCS) {
      const btn = indexButtons(container).find((b) => b.textContent === doc.name);
      fireEvent.click(btn);
      const article = container.querySelector('.docs-article');
      expect(within(article).getByRole('heading', { level: 2, name: doc.name })).toBeTruthy();
      for (const w of doc.walkthroughs) expect(within(article).getAllByText(w.title).length).toBeGreaterThan(0);
    }
  });

  it('an employee only sees documentation for modules in their own menu', () => {
    as({});
    const { container } = render(<SupportDocs />);
    const names = indexButtons(container).map((b) => b.textContent);
    for (const n of ['Getting Started', 'Dashboard', 'Workday', 'Team', 'Knowledge Base', 'Item Management', 'Construction', 'Help Center']) {
      expect(names).toContain(n);
    }
    for (const n of ['Tasks', 'Tickets', 'People', 'Accounting', 'Investor Relations', 'Passwords', 'Settings', 'Workforce Analytics']) {
      expect(names).not.toContain(n);
    }
    // Search cannot reach a hidden module either.
    fireEvent.change(screen.getByLabelText('Search the documentation'), { target: { value: 'capital call' } });
    expect(indexButtons(container)).toHaveLength(0);
    expect(screen.queryByRole('heading', { level: 2, name: 'Investor Relations' })).toBeNull();
  });

  it('a grant adds that module documentation', () => {
    as({ grants: new Set(['tasks']) });
    const { container } = render(<SupportDocs />);
    const names = indexButtons(container).map((b) => b.textContent);
    expect(names).toContain('Tasks');
    expect(names).not.toContain('Tickets');
  });

  it('external guests see only what they were granted', () => {
    as({ external: true, grants: new Set(['documents']) });
    const { container } = render(<SupportDocs />);
    expect(indexButtons(container).map((b) => b.textContent)).toEqual(['Getting Started', 'Documents']);
  });

  it('a remembered page the person cannot open falls back to Getting Started', () => {
    localStorage.setItem('nexus-support-docs-last', 'accounting');
    as({});
    render(<SupportDocs />);
    expect(screen.getByRole('heading', { level: 2, name: 'Getting Started' })).toBeTruthy();
    localStorage.removeItem('nexus-support-docs-last');
  });

  it('search narrows the index to matching modules', () => {
    as({ admin: true });
    const { container } = render(<SupportDocs />);
    fireEvent.change(screen.getByLabelText('Search the documentation'), { target: { value: 'punch in' } });
    const names = indexButtons(container).map((b) => b.textContent);
    expect(names).toContain('Workday');
    expect(names).not.toContain('Investor Relations');
  });

  it('search understands the words people use, not just the words on the page', () => {
    as({ admin: true });
    const { container } = render(<SupportDocs />);
    fireEvent.change(screen.getByLabelText('Search the documentation'), { target: { value: 'pto' } });
    expect(indexButtons(container).map((b) => b.textContent)).toContain('Workday');
  });

  it('opens at a section a help search asked for (before mounting, and while open)', async () => {
    const { openDoc } = await import('./openDoc');
    const { sectionDomId, walkthroughAnchor } = await import('./docsSearch');
    as({});
    openDoc('workday', walkthroughAnchor('Request Time Off'));   // tab not mounted yet
    const { container } = render(<SupportDocs />);
    expect(screen.getByRole('heading', { level: 2, name: 'Workday' })).toBeTruthy();
    expect(container.querySelector(`#${sectionDomId('workday', walkthroughAnchor('Request Time Off'))}`)).toBeTruthy();
    // openDoc repeats its target as an event a tick later (for a tab already open): let it land first
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('nexus:docs-open', { detail: { docId: 'item-management', anchor: null } }));
    });
    expect(screen.getByRole('heading', { level: 2, name: 'Item Management' })).toBeTruthy();
  });

  it('gives administrators an Implementation Guide tab, and nobody else', async () => {
    as({});
    const { unmount } = render(<SupportDocs canImplement={false} />);
    expect(screen.queryByRole('tab', { name: /Implementation Guide/ })).toBeNull();
    unmount();
    as({ admin: true });
    render(<SupportDocs canImplement />);
    expect(screen.getByRole('tab', { name: /Module Guides/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: /Implementation Guide/ }));
    expect(screen.getByRole('tab', { name: /Implementation Guide/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('navigation', { name: 'On this page' })).toBeNull();      // the module layout gives way to the guide
    expect(screen.queryByLabelText('Search the documentation')).toBeNull();   // the module search is for module guides
    fireEvent.click(screen.getByRole('tab', { name: /Module Guides/ }));
    expect(screen.getByLabelText('Search the documentation')).toBeTruthy();
  });

  it('opens the page named in a ?doc= link, then drops it from the URL', () => {
    as({});
    window.history.replaceState(null, '', '/support/documentation?doc=item-management&section=tips');
    render(<SupportDocs />);
    expect(screen.getByRole('heading', { level: 2, name: 'Item Management' })).toBeTruthy();
    expect(window.location.search).toBe('');
  });

  it('shows the Managers & Admins callout from Supervisor up, not to every reader', () => {
    const openWorkday = (container) => fireEvent.click(indexButtons(container).find((b) => b.textContent.includes('Workday')));
    as({});
    const first = render(<SupportDocs />);
    openWorkday(first.container);
    expect(screen.getByRole('heading', { level: 2, name: 'Workday' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Managers & Admins' })).toBeNull();
    first.unmount();
    as({ supervisor: true });
    const second = render(<SupportDocs />);
    openWorkday(second.container);
    expect(screen.getAllByRole('heading', { name: 'Managers & Admins' }).length).toBeGreaterThan(0);
  });

  it('content is complete and follows the house style', () => {
    const ids = new Set();
    for (const doc of DOCS) {
      expect(ids.has(doc.id)).toBe(false);
      ids.add(doc.id);
      expect(DOC_GROUPS).toContain(doc.group);
      expect(doc.walkthroughs.length).toBeGreaterThan(0);
      expect(doc.features.length).toBeGreaterThan(0);
      if (doc.shot) expect(shotLegend(doc.shot).length).toBeGreaterThan(0);
      // Em dashes read as AI-generated (CLAUDE.md) - plain hyphens only.
      expect(JSON.stringify(doc)).not.toMatch(/—/);
    }
  });

  // Neil, 12/22/2026: every picture annotated and simple. An article's picture
  // has a numbered legend of at most five lines; a How-To's picture is numbered
  // by its steps, so it has none. Every picture is used, and each one draws.
  it('every picture is used, drawn and annotated', () => {
    const used = new Set();
    for (const doc of DOCS) {
      if (doc.shot) {
        used.add(doc.shot);
        expect(SHOT_KEYS).toContain(doc.shot);
        expect(shotLegend(doc.shot).length).toBeLessThanOrEqual(5);
      }
      for (const w of doc.walkthroughs) {
        if (!w.shot) continue;
        used.add(w.shot);
        expect(SHOT_KEYS).toContain(w.shot);
        expect(shotLegend(w.shot)).toEqual([]);
      }
    }
    expect(SHOT_KEYS.filter((k) => !used.has(k))).toEqual([]);
    for (const k of SHOT_KEYS) {
      const { container, unmount } = render(<DocShot shot={k} />);
      expect(container.textContent.length).toBeGreaterThan(0);
      unmount();
    }
  });

  it('names the lessons that teach from a page, each opening on itself', async () => {
    as({});
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    const { container } = render(<SupportDocs />);
    fireEvent.click(indexButtons(container).find((b) => b.textContent === 'Getting Started'));
    const line = (await screen.findByText('Your First Day in Nexus')).closest('.docs-lessons');
    expect(line.textContent).toBe('Lessons in Nexus Fundamentals: Your First Day in Nexus, Find Anything in Two Seconds');
    fireEvent.click(within(line).getByRole('button', { name: 'Find Anything in Two Seconds' }));
    window.removeEventListener('nexus:navigate', on);
    expect(seen).toEqual([{ view: 'sop', sub: 'course:crs_1~l2' }]);
  });
});

