import { it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

const h = vi.hoisted(() => ({ up: null }));
vi.mock('../../lib/upload.js', () => ({ storeAssetDocument: vi.fn(() => new Promise((r) => { h.up = r; })) }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [] }) }));
const { RecordModal } = await import('./RecordModal.jsx');
afterEach(cleanup);

// 01/01/2027: Save pressed while an invoice was uploading kept the record without it.
it('Save waits for a document that is still uploading', async () => {
  const onSave = vi.fn();
  render(<RecordModal coll="vdocs" row={{ id: '1', title: 'Title' }} active={{ id: 'v', kind: 'vehicle' }} onSave={onSave} onClose={vi.fn()} />);
  fireEvent.change(document.querySelector('input[type=file]'), { target: { files: [new File(['x'], 'inv.pdf', { type: 'application/pdf' })] } });
  expect(screen.getByRole('button', { name: 'Uploading…' }).disabled).toBe(true);
  await act(async () => h.up({ url: 'https://x.test/inv.pdf' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(onSave.mock.calls[0][0].docFile).toBe('https://x.test/inv.pdf');
});

it('work in no one unit is saved as no unit', () => {
  const onSave = vi.fn();
  render(<RecordModal coll="maintenance" row={{ id: '1', unit: 'Suite 1', date: '2026-12-01', system: 'Roofing', description: 'Patch' }} active={{ id: 'p', kind: 'property', tenantUnits: [{ id: 'u', label: 'Suite 1' }] }} onSave={onSave} onClose={vi.fn()} />);
  const unit = screen.getByLabelText('Unit / Suite');
  expect([...unit.options].map((o) => o.text)).toEqual(['Common Area / Whole Property', 'Suite 1']);
  fireEvent.change(unit, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(onSave.mock.calls[0][0].unit).toBe('');
});
