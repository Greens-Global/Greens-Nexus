import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// Documents > a document's side panel > Duplicate as Template (Pranshu,
// 12/15/2026): the document, exactly as it looks, becomes a DRAFT template and
// opens under Templates, where it is published.

const CONTENT = { pages: [{ id: 'p1', json: { type: 'doc', content: [{ type: 'paragraph' }] } }], header: { type: 'doc' }, footer: null, pageSetup: { size: 'letter', margins: 'narrow' }, trackChanges: true };
const calls = {};
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_, key) => (...args) => {
      calls[key] = args;
      if (key === 'getDocument') return Promise.resolve({ id: 'd1', title: 'Lease Agreement', content: CONTENT, letterheadId: 'lh1' });
      if (key === 'createDocTemplate') return Promise.resolve({ id: 't9', name: args[0].name });
      return Promise.resolve([]);
    },
  }),
}));

const { default: DocumentSidePanel } = await import('./DocumentSidePanel');
const { takePendingOpen } = await import('../lib/pendingOpen');

afterEach(() => { cleanup(); });

describe('Duplicate as Template', () => {
  it('copies the document as a draft template and opens it under Templates', async () => {
    const went = vi.fn();
    window.addEventListener('nexus:navigate', went);
    const toastOk = vi.fn();
    render(<DocumentSidePanel row={{ kind: 'document', id: 'd1', title: 'Lease Agreement', status: 'draft', canManage: true }}
      onClose={() => {}} onEdit={() => {}} onOrganize={() => {}} onChanged={() => {}} toastOk={toastOk} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Duplicate as Template' }));

    await waitFor(() => expect(went).toHaveBeenCalled());
    expect(calls.getDocument).toEqual(['d1']);
    const body = calls.createDocTemplate[0];
    expect(body).toMatchObject({ name: 'Lease Agreement', status: 'draft', letterheadId: 'lh1', requiresLetterhead: true });
    expect(body.content).toEqual({ ...CONTENT, trackChanges: false });       // pages, header, footer and page setup as they are
    expect(went.mock.calls[0][0].detail).toEqual({ view: 'documents', sub: 'documents-templates' });
    expect(takePendingOpen('doc-template')).toBe('t9');
    expect(toastOk.mock.calls[0][0]).toMatch(/draft under Templates/);
    window.removeEventListener('nexus:navigate', went);
  });

  it('is not offered on a sheet', async () => {
    render(<DocumentSidePanel row={{ kind: 'document', docKind: 'sheet', id: 's1', title: 'Budget', status: 'draft', canManage: true }}
      onClose={() => {}} onEdit={() => {}} onOrganize={() => {}} onChanged={() => {}} toastOk={() => {}} toastErr={() => {}} />);
    expect(await screen.findByRole('button', { name: 'Duplicate' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Duplicate as Template' })).toBeNull();
  });
});
