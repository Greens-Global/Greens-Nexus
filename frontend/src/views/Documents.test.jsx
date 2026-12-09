import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

// Render-smoke for the Documents module shell and each of its DMS tabs.
// The module is the app's largest view by far and had no test at all, so a
// crash-on-render (the white-screen class of bug ViewErrorBoundary exists to
// contain) could only be found by opening it. Every tab is mounted here.

const getDocumentLibrary = vi.fn(() => Promise.resolve([]));
const getDocFolders = vi.fn(() => Promise.resolve([]));
const getDocTemplates = vi.fn(() => Promise.resolve([]));
const getDocLetterheads = vi.fn(() => Promise.resolve([]));
const getEmployees = vi.fn(() => Promise.resolve([]));
// The HR Records probe (Oct 14): 403 for anyone who is not HR.
const listPacketDocuments = vi.fn(() => Promise.reject(new Error('403')));
const getFormEntries = vi.fn(() => Promise.resolve({ items: [], total: 0, page: 1, pageSize: 50 }));
const createDocument = vi.fn(() => Promise.resolve({ id: 'new-1', title: 'Untitled Document', status: 'draft' }));
vi.mock('../api', () => ({
  api: {
    getDocumentLibrary: (...a) => getDocumentLibrary(...a),
    getDocFolders: (...a) => getDocFolders(...a),
    getDocTemplates: (...a) => getDocTemplates(...a),
    getDocLetterheads: (...a) => getDocLetterheads(...a),
    getEmployees: (...a) => getEmployees(...a),
    listPacketDocuments: (...a) => listPacketDocuments(...a),
    // Form entries (Neil, 11/02/2026): the library's Form Entries view and the Forms tab.
    getFormEntries: (...a) => getFormEntries(...a),
    createDocument: (...a) => createDocument(...a),
    getFormEntry: (id) => Promise.resolve({ id, title: 'Vehicle Check', status: 'submitted', templateId: '', answers: {} }),
    getWorkSites: () => Promise.reject(new Error('403')),
    getPeopleDirectory: () => Promise.resolve([]),
    searchDocuments: () => Promise.resolve([]),
    // The Documents tour (Oct 1) as already seen, so these tests see the module itself.
    getToursSeen: () => Promise.resolve({ seen: { documents: '2026-10-01' } }),
    markTourSeen: () => Promise.resolve({}),
    updateDocument: () => Promise.resolve({}),
    // Filing & Sorting (Nov 2026): unconfigured Egnyte is the first-class
    // empty state the tab must render from.
    filingStatus: () => Promise.resolve({ configured: false, scanRoots: [], templates: [], mayConfigure: false }),
    filingActivity: () => Promise.resolve({ rows: [] }),
  },
}));

vi.mock('../lib/queries', () => ({ useEntities: () => ({ data: [] }) }));
const roleNow = { current: { can: () => true } };
vi.mock('../contexts/RoleContext', () => ({ useRole: () => roleNow.current }));
// Hiring Documents (11/04/2026) is the Settings panel itself - stubbed, it is HiringPacket's own test's job.
vi.mock('../components/HiringPacket', () => ({ PacketsModal: () => <div>hiring documents panel</div> }));

// E-Sign and the PDF editor are separate subsystems (pdf.js worker, an
// iframed vanilla engine) - neither is renderable in jsdom, and neither is
// what this file is guarding. Their tabs are still mounted, via these stubs.
vi.mock('../components/ESign', () => ({ default: () => <div>esign tab</div> }));
vi.mock('./PdfEditorModule', () => ({ default: () => <div>pdf tools tab</div> }));
vi.mock('../components/DocumentBuilder', () => ({ default: () => <div>document builder</div> }));
vi.mock('../components/EgnyteBrowser', () => ({ default: () => <div>egnyte</div> }));
vi.mock('../components/accounting/prefs', () => ({ useAccountingPrefs: () => [{}, () => {}] }));

const Documents = (await import('./Documents')).default;
const { HeaderTabsProvider, useHeaderTabs } = await import('../components/ModuleTabs');

// The tab strip is published to the header (and, on phones, drawn by
// MobileNav's DOCUMENT_ACTIONS) rather than rendered in the page, so read it
// where TopHeader reads it.
function PublishedTabs() {
  const entry = useHeaderTabs();
  return <div data-testid="published-tabs">{(entry?.tabs || []).map(t => t.label).join('|')}</div>;
}
const renderDocs = (activeSub, onSubChange = () => {}) => render(
  <HeaderTabsProvider>
    <Documents activeSub={activeSub} onSubChange={onSubChange} />
    <PublishedTabs />
  </HeaderTabsProvider>,
);
const publishedTabs = () => screen.getByTestId('published-tabs').textContent;

beforeEach(() => {
  getDocumentLibrary.mockClear();
});

// 11/17/2026: after the bolt's New > Document was used once, every later
// return to the Documents tab made and opened another "Untitled Document" -
// the signal counter stayed non-zero and the library acted on it at each mount.
describe('New Document from Quick Actions', () => {
  it('makes ONE document however often the tab is left and returned to; a second click makes the next', async () => {
    createDocument.mockClear();
    const tree = (sub) => (
      <HeaderTabsProvider>
        <Documents activeSub={sub} onSubChange={() => {}} />
        <PublishedTabs />
      </HeaderTabsProvider>
    );
    const view = render(tree('documents-new'));
    await waitFor(() => expect(createDocument).toHaveBeenCalledTimes(1));
    view.rerender(tree('documents-browse'));       // the address goes back to the tab
    view.rerender(tree('documents-templates'));    // another Files tab: the library unmounts
    view.rerender(tree('documents-browse'));       // ...and back: it mounts again
    await screen.findByRole('button', { name: 'New' });
    await new Promise((r) => setTimeout(r, 30));
    expect(createDocument).toHaveBeenCalledTimes(1);
    view.rerender(tree('documents-new'));          // New Document again
    await waitFor(() => expect(createDocument).toHaveBeenCalledTimes(2));
  });
});

describe('Documents module', () => {
  it('opens on the library, with the six tabs (Neil, 10/31/2026; Forms 11/02/2026; Filing & Sorting 11/04/2026)', async () => {
    // A Files - Documents grant alone: the Documents half, no Browse Files.
    roleNow.current = { can: () => false, canAccessModule: (m) => m === 'documents' };
    try {
      renderDocs('');
      // The module title band was removed (Sep 17) - the tab strip is the proof
      // that the shell rendered.
      expect(publishedTabs()).toBe('Documents|Templates|Forms|Filing & Sorting|Nexus Sign|PDF Tools');
      await waitFor(() => expect(getDocumentLibrary).toHaveBeenCalled());
    } finally { roleNow.current = { can: () => true }; }
  });

  it('Hiring Documents opens the same setup as Settings for whoever may set it up (Pranshu, 11/04/2026)', async () => {
    renderDocs('documents-hiring');
    expect(publishedTabs()).toBe('Browse Files|Documents|Templates|Hiring Documents|Forms|Filing & Sorting|Nexus Sign|PDF Tools|Wiring');
    // The panel is the page (Pranshu, 11/13/2026): no Open button, no popup to dismiss.
    expect(await screen.findByText('hiring documents panel')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open Hiring Documents' })).toBeNull();
  });

  it('renders Filing & Sorting, explaining itself when Egnyte is unconfigured', async () => {
    render(<Documents activeSub="documents-filing" onSubChange={() => {}} />);
    expect(await screen.findByText(/Egnyte is not connected yet/)).toBeTruthy();
    // The header names the tab - the page never repeats it as a title (12/09/2026).
    expect(screen.queryByText('Filing & Sorting')).toBeNull();
    // The scan is disabled with nothing to scan - the screen renders, never blank.
    expect(screen.getByRole('button', { name: /Scan Now/ })).toBeTruthy();
  });

  it.each(['documents-dashboard', 'documents-hr-records'])('%s lands on the library', async (sub) => {
    render(<Documents activeSub={sub} onSubChange={() => {}} />);
    expect(await screen.findByRole('button', { name: 'New' })).toBeTruthy();
    await waitFor(() => expect(getDocumentLibrary).toHaveBeenCalled());
  });

  it('an unknown tab lands on the first tab the person has', async () => {
    roleNow.current = { can: () => false, canAccessModule: (m) => m === 'documents' };
    try {
      render(<Documents activeSub="documents-not-a-real-tab" onSubChange={() => {}} />);
      expect(await screen.findByRole('button', { name: 'New' })).toBeTruthy();
    } finally { roleNow.current = { can: () => true }; }
  });

  // Files (Neil, 11/10/2026): the Egnyte browser moved in as Browse Files,
  // first, with Wiring last for managers; each half needs its own grant.
  it('leads with Browse Files and ends with Wiring for a manager with both grants', () => {
    roleNow.current = { can: (r) => r !== 'administrator', canAccessModule: (m) => m === 'documents' || m === 'egnyte' };
    try {
      renderDocs('documents-browse');
      expect(publishedTabs()).toBe('Browse Files|Documents|Templates|Forms|Filing & Sorting|Nexus Sign|PDF Tools|Wiring');
    } finally { roleNow.current = { can: () => true }; }
  });

  it('shows only Browse Files to someone with the Files - Browse Files grant alone', () => {
    roleNow.current = { can: () => false, canAccessModule: (m) => m === 'egnyte' };
    try {
      renderDocs('');
      expect(publishedTabs()).toBe('Browse Files');
    } finally { roleNow.current = { can: () => true }; }
  });

  it('renders the library', async () => {
    render(<Documents activeSub="documents-browse" onSubChange={() => {}} />);
    expect(await screen.findByText('No documents yet.')).toBeTruthy();
  });

  it('renders Templates', async () => {
    render(<Documents activeSub="documents-templates" onSubChange={() => {}} />);
    await waitFor(() => expect(getDocTemplates).toHaveBeenCalled());
  });

  it('renders Forms - templates first, entries a segment away (Neil, 11/02/2026)', async () => {
    render(<Documents activeSub="documents-forms" onSubChange={() => {}} />);
    expect(await screen.findByRole('button', { name: 'New Form' })).toBeTruthy();
    await waitFor(() => expect(getDocTemplates).toHaveBeenCalled());
    screen.getAllByRole('button', { name: 'New Form' })[0].click();
    expect(await screen.findByRole('button', { name: 'Create and Build' })).toBeTruthy();
    screen.getByRole('button', { name: 'Cancel' }).click();
    screen.getByRole('tab', { name: 'Entries' }).click();
    await waitFor(() => expect(getFormEntries).toHaveBeenCalled());
  });

  it('the Forms templates table resizes every column, like every list', async () => {
    getDocTemplates.mockResolvedValueOnce([{ id: 'f1', name: 'Vehicle Check', docType: 'form', state: 'published', status: 'active',
      category: 'vehicle', audience: 'company', fieldDefs: [], updatedAt: '2026-11-02T10:00:00Z' }]);
    render(<Documents activeSub="documents-forms" onSubChange={() => {}} />);
    expect(await screen.findByText('Vehicle Check')).toBeTruthy();
    // Headers can paint a beat after the first row under full-suite load: wait for them.
    for (const name of ['Form', 'Category', 'Status', 'Who Fills It', 'Updated']) {
      expect(await screen.findByRole('columnheader', { name: new RegExp(`^${name}`) }, { timeout: 5000 })).toBeTruthy();
    }
    expect(screen.getAllByRole('separator').length).toBeGreaterThanOrEqual(5);
  });

  it('a bell or workflow link (documents-forms:entry:<id>) opens that entry beside the Entries list', async () => {
    render(<Documents activeSub="documents-forms:entry:e9" onSubChange={() => {}} />);
    expect(await screen.findByRole('tab', { name: 'Entries', selected: true })).toBeTruthy();
    await waitFor(() => expect(getFormEntries).toHaveBeenCalled());
    expect(await screen.findByText('Vehicle Check')).toBeTruthy();
  });

  it('renders Nexus Sign, including its deep-linked requests sub-tab', () => {
    const { unmount } = render(<Documents activeSub="documents-esign" onSubChange={() => {}} />);
    expect(screen.getByText('esign tab')).toBeTruthy();
    unmount();
    render(<Documents activeSub="documents-esign-requests" onSubChange={() => {}} />);
    expect(screen.getByText('esign tab')).toBeTruthy();
  });

  it('goes full-bleed on PDF Tools - no module title or tab strip', () => {
    renderDocs('documents-pdf');
    expect(screen.getByText('pdf tools tab')).toBeTruthy();
    expect(screen.queryByText('Documents')).toBeNull();
    expect(screen.queryByText('New Document')).toBeNull();
    expect(publishedTabs()).toBe('');   // nothing published either
  });

  it('still renders when every API call fails (403 for a documents-only grant)', async () => {
    getEmployees.mockRejectedValueOnce(new Error('403'));
    getDocumentLibrary.mockRejectedValueOnce(new Error('500'));
    renderDocs('documents-browse');
    expect(publishedTabs()).toContain('Documents');
    await waitFor(() => expect(getDocumentLibrary).toHaveBeenCalled());
  });

  it('HR Records is a view in the library, only when the server answers, never a tab', async () => {
    const first = renderDocs('documents-browse');
    await waitFor(() => expect(listPacketDocuments).toHaveBeenCalled());
    await screen.findByText('No documents yet.');
    expect(screen.queryByRole('button', { name: /^HR Records/ })).toBeNull();
    first.unmount();
    listPacketDocuments.mockResolvedValueOnce([]);
    renderDocs('documents-hr-records');
    expect(await screen.findByRole('button', { name: /^HR Records/ })).toBeTruthy();
    expect(publishedTabs()).not.toContain('HR Records');
  });
});
