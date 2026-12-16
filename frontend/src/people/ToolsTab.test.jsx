import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

const person = (id, name, company, items) => ({ id, name, jobTitle: 'Tech', company, gaps: items.map(i => i[1]), items: items.map(([kind, words]) => ({ kind, words })) });
const audit = {
  checked: 12,
  people: [
    person('p1', 'Ana Ames', 'c1', [['picture_id', 'No picture ID on file'], ['manager', 'No manager']]),
    person('p2', 'Bo Banks', 'c1', [['picture_id_expired', 'Picture ID expired 11/30/2026']]),
    person('p3', 'Cy Cole', 'c2', [['picture_id', 'No picture ID on file']]),
  ],
};
vi.mock('../api', () => ({ api: { getRecordsAudit: () => Promise.resolve(audit), intacctCodesPreview: () => new Promise(() => {}) } }));
const { default: ToolsTab } = await import('./ToolsTab');
const names = { c1: 'Greens Storage', c2: 'Greens Development' };

describe('People > Tools', () => {
  it('Records Audit: counts by kind, a phrase filters, a gap opens the tab that fixes it', async () => {
    const open = vi.fn();
    render(<ToolsTab entityName={id => names[id]} onOpenPerson={open} />);
    expect(await screen.findByText('3 of 12 people')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Greens Storage' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Greens Development' })).toBeTruthy();
    // "2 no picture ID" narrows the list to those two.
    fireEvent.click(screen.getByRole('button', { name: '2 no picture ID' }));
    expect(screen.queryByText('Bo Banks')).toBeNull();
    expect(screen.getByText('Cy Cole')).toBeTruthy();
    // A missing manager is fixed on Overview, a picture ID on Documents.
    const ana = screen.getByText('Ana Ames').closest('div').parentElement;
    fireEvent.click(within(ana).getByRole('button', { name: 'No manager' }));
    expect(open).toHaveBeenLastCalledWith('p1', 'overview');
    fireEvent.click(within(ana).getByRole('button', { name: 'No picture ID on file' }));
    expect(open).toHaveBeenLastCalledWith('p1', 'documents');
  });

  it('offers Employee Codes From Intacct only to those who may sync codes', async () => {
    const { unmount } = render(<ToolsTab entityName={id => names[id]} />);
    await screen.findByText('3 of 12 people');
    expect(screen.queryByRole('tab', { name: 'Employee Codes From Intacct' })).toBeNull();
    unmount();
    render(<ToolsTab entityName={id => names[id]} canSyncCodes />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Employee Codes From Intacct' }));
    expect(screen.queryByText('3 of 12 people')).toBeNull();
  });
});
