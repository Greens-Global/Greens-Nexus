// The Sheet page on a phone (Neil, 12/01/2026): ONE header row - Back, the
// name, the save state, Share and the Sheet Menu. Variables and Version
// History live in that menu; Full Width is a computer's.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

const apiMock = vi.hoisted(() => ({
  getDocument: vi.fn(), documentHead: vi.fn(), documentMergeValues: vi.fn(), getDocVariables: vi.fn(),
  getDocumentVersions: vi.fn(), getPeopleDirectory: vi.fn(),
}));
const phone = vi.hoisted(() => ({ on: true }));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('../lib/supabase', () => ({ supabase: null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'viewer@greensglobal.com' }) }));
vi.mock('../tasks/components', async (orig) => ({ ...(await orig()), usePeople: () => [] }));
vi.mock('../lib/useIsMobile', () => ({ useIsMobile: () => phone.on }));

import SheetWorkspace from './SheetWorkspace';
import { newSheetContent } from '../sheets';

beforeEach(() => {
  Object.values(apiMock).forEach((f) => f.mockReset());
  apiMock.documentMergeValues.mockResolvedValue({ values: {}, employeeId: '', entityId: '' });
  apiMock.getDocVariables.mockResolvedValue([]);
  apiMock.documentHead.mockResolvedValue({ rev: 1 });
  apiMock.getDocumentVersions.mockResolvedValue([]);
  apiMock.getDocument.mockResolvedValue({ id: 'd1', title: 'Budget', kind: 'sheet', status: 'draft', access: 'view', currentVersion: 1, sharedWith: [], content: newSheetContent() });
});

describe('SheetWorkspace on a phone', () => {
  it('is one header row: Back, the name, Share and the Sheet Menu', async () => {
    phone.on = true;
    render(<SheetWorkspace docId="d1" onClose={() => {}} />);
    await screen.findByRole('grid');
    const head = document.querySelector('.dl-sheet-head');
    expect(document.querySelector('.dl-sheet-page.is-phone')).toBeTruthy();
    expect(within(head).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Back to Documents', 'Share', 'Sheet Menu']);
    expect(within(head).getByLabelText('Sheet name').value).toBe('Budget');
    expect(within(head).getByText('View Only')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Full (Screen|Width)/ })).toBeNull();
  });

  it('keeps Variables and Version History in the Sheet Menu, beside the computer\'s menus', async () => {
    phone.on = true;
    render(<SheetWorkspace docId="d1" onClose={() => {}} />);
    await screen.findByRole('grid');
    fireEvent.click(screen.getByRole('button', { name: 'Sheet Menu' }));
    const menu = await screen.findByRole('menu', { name: 'Menu' });
    expect(within(menu).getAllByRole('menuitem').map((b) => b.textContent)).toEqual(['Sheet', 'File', 'Edit', 'Insert', 'Format', 'Data', 'View']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Sheet' }));
    const sheet = screen.getByRole('menu', { name: 'Sheet' });
    expect(within(sheet).getByRole('menuitem', { name: 'Variables' })).toBeTruthy();
    expect(within(sheet).getByRole('menuitem', { name: 'Version History' })).toBeTruthy();
  });

  it('leaves a computer\'s header as it was', async () => {
    phone.on = false;
    render(<SheetWorkspace docId="d1" onClose={() => {}} />);
    await screen.findByRole('grid');
    const head = document.querySelector('.dl-sheet-head');
    expect(document.querySelector('.dl-sheet-page.is-phone')).toBeNull();
    expect(within(head).getByRole('button', { name: /Variables/ })).toBeTruthy();
    expect(within(head).getByRole('button', { name: 'Version History' })).toBeTruthy();
    expect(within(head).queryByRole('button', { name: 'Sheet Menu' })).toBeNull();
  });
});
