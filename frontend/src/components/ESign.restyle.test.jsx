import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Nexus Sign on the 11/17 design rule (Neil, 12/01/2026): headings by weight,
// rows parted by hairlines, a state as words on the row's own line. A signer's
// color stays where it does a job - the numbered dot and that person's fields.
const api = vi.hoisted(() => ({
  mySignatures: vi.fn(async () => []), getSignRequests: vi.fn(async () => []), getSignTemplates: vi.fn(async () => []),
  signDrafts: vi.fn(async () => []), getCandidates: vi.fn(async () => []), getEsignExcludedCategories: vi.fn(async () => []),
  getEsignDocumentClasses: vi.fn(async () => []),
}));
vi.mock('../api', () => ({ api: new Proxy(api, { get: (t, k) => (k in t ? t[k] : vi.fn(async () => [])) }) }));
vi.mock('./esign/PdfDoc', () => {
  const PdfDoc = ({ file, renderOverlay }) => <div data-testid="pdf" data-src={file?.name || ''} style={{ position: 'relative' }}>{renderOverlay?.(0)}</div>;
  return { PdfDoc, default: PdfDoc };
});
vi.mock('./esign/suggestFields', async () => ({ ...(await vi.importActual('./esign/suggestFields')), suggestFromPdf: vi.fn(async () => []) }));
vi.mock('./PdfEditor', () => ({ PdfEditor: () => null }));
vi.mock('./EgnyteBrowser', () => ({ default: () => null }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'neil@greensglobal.com' }) }));

const { default: ESign } = await import('./ESign');
const { DialogHost } = await import('../ui/dialog');
const mount = (prefill, navSub = 'documents-esign') => render(<><DialogHost />
  <ESign employees={[]} entities={[]} prefill={prefill} navSub={navSub} onPrefillConsumed={vi.fn()} toastOk={vi.fn()} toastErr={vi.fn()} /></>);
const soon = () => new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);

beforeEach(() => { for (const f of Object.values(api)) f.mockClear(); });

describe('the source carries nothing the rule bans', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const files = ['ESign.jsx', ...readdirSync(join(here, 'esign')).filter(f => /\.jsx$/.test(f) && !/test/.test(f)).map(f => join('esign', f))];
  it('has no uppercase eyebrow anywhere in Nexus Sign', () => {
    for (const f of files) expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/textTransform:\s*'uppercase'/);
  });
  it('has no colored bar down the side of a row or card', () => {
    for (const f of files) expect(readFileSync(join(here, f), 'utf8'), f).not.toMatch(/borderLeft:\s*`\d+px solid \$\{/);
  });
});

describe('the Inbox and Drafts', () => {
  it('says whose turn it is and when it runs out in words on the row, with no bar or pill', async () => {
    api.mySignatures.mockResolvedValue([
      { partyId: 'a', title: 'Gate Access Policy', from: 'neil@greensglobal.com', myTurn: true, expiresOn: soon() },
      { partyId: 'b', title: 'Service Agreement', from: 'charmi@greensglobal.com', myTurn: false, expiresOn: '' },
    ]);
    mount(null);
    await waitFor(() => expect(document.querySelectorAll('[data-inbox-row]')).toHaveLength(2));
    const [mine, theirs] = document.querySelectorAll('[data-inbox-row]');
    expect(mine.textContent).toContain('Your turn to sign');
    expect(mine.textContent).toContain('expires in 2 days');
    expect(mine.style.borderLeft).toBe('');
    expect(mine.style.borderRadius).toBe('');
    expect([...mine.querySelectorAll('span')].some(el => el.style.borderRadius && el.style.background)).toBe(false);
    expect(theirs.textContent).toContain('Waiting on others');
    expect(theirs.textContent).not.toContain('Your turn');
    expect(screen.getByRole('button', { name: /Review & Sign/ })).toBeTruthy();
  });

  it('lists drafts as rows', async () => {
    api.signDrafts.mockResolvedValue([{ id: 'd1', title: 'Joining Letter', recipients: 1, updatedAt: '2026-12-01T20:00:00Z', payload: {} }]);
    mount(null);
    fireEvent.click(await screen.findByRole('button', { name: /Drafts/ }));
    const row = await waitFor(() => { const el = document.querySelector('[data-draft-row]'); expect(el).toBeTruthy(); return el; });
    expect(row.style.borderRadius).toBe('');
    expect(row.style.background).toBe('');
    expect(row.textContent).toContain('Joining Letter');
  });
});

describe('the Send wizard', () => {
  it('draws the field types as an icon and a word and the signers without a box', async () => {
    mount({ title: 'Addendum', source: 'pdf', file: new File([new Uint8Array([37, 80, 68, 70])], 'Addendum.pdf', { type: 'application/pdf' }), parties: [] });
    await screen.findByTestId('pdf');
    expect(screen.getByText('Fields For')).toBeTruthy();
    expect(screen.getByText('Who Signs')).toBeTruthy();
    const types = [...document.querySelectorAll('[data-field-type]')];
    expect(types.length).toBeGreaterThan(5);
    for (const b of types) expect(b.style.cssText).not.toMatch(/solid|dashed/);
    // Nothing is in hand until a type is picked (B1, 12/10/2026).
    const sign = types.find(b => b.getAttribute('data-field-type') === 'sign');
    expect(sign.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(sign);
    expect(sign.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(types.find(b => b.getAttribute('data-field-type') === 'date'));
    expect(sign.getAttribute('aria-pressed')).toBe('false');
    const signer = document.querySelector('[data-signer-row]');
    expect(signer.style.borderLeft).toBe('');
    expect(signer.style.borderRadius).toBe('');
  });

  it('labels the review in Title Case', async () => {
    mount({ title: 'Addendum', source: 'pdf', file: new File([new Uint8Array([37, 80, 68, 70])], 'Addendum.pdf', { type: 'application/pdf' }), parties: [] });
    await screen.findByTestId('pdf');
    fireEvent.click(screen.getByRole('button', { name: /Document/ }));
    expect(await screen.findByText('Or Choose a PDF or Word Document')).toBeTruthy();
    expect(screen.getByText('Start From a Template')).toBeTruthy();
  });
});
