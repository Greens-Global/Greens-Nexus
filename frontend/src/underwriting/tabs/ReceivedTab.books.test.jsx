// Received: twelve months from our own books (12/09/2026). The button is there
// only for someone the server says may read that entity's ledger, it brings
// the reading in as a draft, and nothing about it is worded as the seller's.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const uwPackages = vi.fn();
const uwDealBooks = vi.fn();
const uwBooksReading = vi.fn();
vi.mock('../../api', () => ({ api: {
  uwPackages: (...a) => uwPackages(...a), uwDealBooks: (...a) => uwDealBooks(...a), uwBooksReading: (...a) => uwBooksReading(...a),
  uwOwnFacilities: () => Promise.resolve({ facilities: [] }), nexusMcpTokens: () => Promise.resolve({ enabled: false, tokens: [] }),
} }));

import ReceivedTab from './ReceivedTab';
import { buildStarter } from '../engine/starters';
import { analyze } from '../engine/analyze';

const model = buildStarter('storage_expansion', { price: 5_000_000, state: 'TX' });
const result = analyze(model);
const DEAL = { id: 'd1', name: 'Greens Austin Expansion', propertyAssetId: 'austin', facilityId: '' };
const SRC = 'Intacct 67000, 12/01/2025 to 11/30/2026';
const READING = {
  id: 'r1', source: 'books', status: 'draft', kept: {}, readerName: 'Jordan Avery', createdAt: '2026-12-09T17:00:00Z',
  data: {
    facts: [{ key: 't12Revenue', value: 912000, source: SRC }, { key: 't12Expenses', value: 318000, source: SRC }],
    income: [{ label: '40000 Rental Income', amount: 912000, source: `${SRC}, account 40000` }],
    expenses: [{ label: '60000 Payroll', amount: 318000, source: `${SRC}, account 60000` }],
    notes: [{ text: 'These are our own books for 67000 Greens Austin, LLC, 12/01/2025 to 11/30/2026 - not a seller\'s figures.', source: SRC }],
  },
};
const PACKAGE = {
  id: 'p1', dealId: 'd1', name: 'Greens Austin, LLC - Books, 12/01/2025 to 11/30/2026', sender: 'Intacct', createdAt: '2026-12-09T17:00:00Z', createdByName: 'Jordan Avery',
  files: [], readings: [READING],
};
const ALLOWED = { allowed: true, entity: { code: '67000', name: 'Greens Austin, LLC' }, from: '2025-12-01', to: '2026-11-30' };

const toastOk = vi.fn();
const toastErr = vi.fn();
const show = (props = {}) => render(
  <ReceivedTab deal={DEAL} model={model} result={result} market={null} canEdit me={{ ai: false }} replace={() => {}} updateMarket={() => {}}
    patchDeal={() => {}} toastOk={toastOk} toastErr={toastErr} {...props} />,
);

beforeEach(() => {
  vi.clearAllMocks();
  uwPackages.mockResolvedValue({ packages: [] });
  uwDealBooks.mockResolvedValue(ALLOWED);
});

describe('Received: twelve months from the books', () => {
  it('offers the button with the entity and US dates, and files a draft that waits on the tab', async () => {
    uwBooksReading.mockResolvedValue({ package: PACKAGE, reading: READING, again: false });
    const { container } = show();
    const button = await screen.findByTestId('uw-from-books');
    expect(uwDealBooks).toHaveBeenCalledWith('d1');
    expect(button.textContent).toContain('Read Twelve Months From the Books');
    expect(button.getAttribute('title')).toBe('Greens Austin, LLC, 12/01/2025 to 11/30/2026, by account');
    expect(screen.getByTestId('uw-books-line').textContent).toBe('From the books: Greens Austin, LLC, 12/01/2025 to 11/30/2026, by account. It comes in as a draft like any other.');
    fireEvent.click(button);
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Twelve months from the books are waiting to be gone through.'));
    expect(uwBooksReading).toHaveBeenCalledWith('d1');
    const row = await screen.findByTestId('uw-package');
    expect(row.textContent).toContain('No file was uploaded: this is twelve months from our own books as they stood when it was brought in.');
    expect(row.textContent).toContain('Read From the Books by Jordan Avery');
    expect(row.textContent).toContain('Waiting for you to go through it');
    // Beside our year 1 it is our books, never "As Presented".
    expect(container.textContent).toContain('Our Books Beside Our Year 1');
    expect(container.textContent).not.toContain('As Presented');
    // Gone through, it reads as ours - the only "seller" on the sheet is the server's own note saying it is not one.
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const sheet = await screen.findByTestId('uw-reading-review');
    for (const word of ['The Property as Our Books Show It', 'In Our Books', 'Income and Expenses From Our Books', '40000 Rental Income', 'Things to Know']) expect(sheet.textContent, word).toContain(word);
    expect(sheet.textContent.replace(READING.data.notes[0].text, '')).not.toMatch(/seller|broker|—/i);
  });

  it('says so when nothing new has posted, and shows the server\'s words when it refuses', async () => {
    uwPackages.mockResolvedValue({ packages: [PACKAGE] });
    uwBooksReading.mockResolvedValueOnce({ package: PACKAGE, reading: READING, again: true });
    show();
    fireEvent.click(await screen.findByTestId('uw-from-books'));
    await waitFor(() => expect(toastOk).toHaveBeenCalledWith('Nothing new has posted - this is the reading already here.'));
    expect(screen.getAllByTestId('uw-package')).toHaveLength(1);
    uwBooksReading.mockRejectedValueOnce(Object.assign(new Error('The books did not answer just now. Try again in a minute.'), { status: 424 }));
    await waitFor(() => expect(screen.getByTestId('uw-from-books').disabled).toBe(false));
    fireEvent.click(screen.getByTestId('uw-from-books'));
    await waitFor(() => expect(toastErr).toHaveBeenCalledWith('The books did not answer just now. Try again in a minute.'));
  });

  it('draws nothing for someone who may not, whatever the reason, when the question fails, and for a viewer', async () => {
    for (const answer of [
      () => Promise.resolve({ allowed: false, reason: 'Tie this deal to one of our properties to read its books.' }),
      () => Promise.resolve({ allowed: false, reason: 'The books for this deal\'s property are not open to you.' }),
      () => Promise.reject(new Error('Network')),
    ]) {
      uwDealBooks.mockImplementation(answer);
      const { container, unmount } = show();
      await screen.findByTestId('uw-received-words');
      await waitFor(() => expect(uwDealBooks).toHaveBeenCalled());
      await Promise.resolve();
      expect(container.querySelector('[data-testid="uw-from-books"]')).toBeNull();
      expect(container.textContent).not.toMatch(/books/i);
      unmount();
      uwDealBooks.mockClear();
    }
    uwDealBooks.mockResolvedValue(ALLOWED);
    const { container } = show({ canEdit: false });
    await screen.findByTestId('uw-received-words');
    expect(uwDealBooks).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="uw-from-books"]')).toBeNull();
  });
});
