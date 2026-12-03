import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// The folder box on MRE, Loans and Leasing (Neil, 12/02/2026): an Egnyte
// address pasted in it becomes the folder at once and the box says what Egnyte
// answered; the folder picker stays open on a click outside.

vi.mock('../../api', () => ({ api: { egnyteFolder: vi.fn(), egnyteFolderByLink: vi.fn(), egnyteStatus: vi.fn(async () => ({ configured: true })) } }));
vi.mock('../../egnyte/EgnyteFolderBrowser', () => ({ default: ({ initialPath }) => <div data-testid="browser">{initialPath}</div> }));
import { api } from '../../api';
import { EgnyteField } from './LoanDialogs';
import FolderPickModal from '../../egnyte/EgnyteFolderPick';

const LINK = 'https://greensglobal.egnyte.com/app/index.do#storage/files/1/Shared/%23Entities/DRK%20MD%20Inc';
function Box({ start = '' }) {
  const [v, setV] = useState(start);
  return <EgnyteField id="f" labelText="Documents Folder" value={v} url={null} onChange={setV} />;
}
const paste = (el, text) => fireEvent.paste(el, { clipboardData: { getData: () => text } });

beforeEach(() => { vi.clearAllMocks(); });

describe('EgnyteField', () => {
  it('a pasted address becomes the folder and the box says Folder found with Open in Egnyte', async () => {
    api.egnyteFolder.mockResolvedValueOnce({ path: '/Shared/#Entities/DRK MD Inc', webUrl: LINK });
    render(<Box />);
    const box = screen.getByLabelText('Documents Folder');
    paste(box, LINK);
    expect(box.value).toBe('/Shared/#Entities/DRK MD Inc');
    await waitFor(() => expect(screen.getByTestId('egnyte-found').textContent).toContain('Folder found'));
    expect(screen.getByRole('link', { name: 'Open in Egnyte' }).getAttribute('href')).toBe(LINK);
  });

  it('says so when Egnyte has no such folder, and stays quiet when Egnyte cannot be asked', async () => {
    api.egnyteFolder.mockRejectedValue(Object.assign(new Error('nf'), { status: 404 }));
    const { unmount } = render(<Box />);
    paste(screen.getByLabelText('Documents Folder'), LINK);
    await waitFor(() => expect(screen.getByTestId('egnyte-found').textContent).toMatch(/Could not open that folder in Egnyte/));
    unmount();
    api.egnyteFolder.mockReset();
    api.egnyteFolder.mockRejectedValue(Object.assign(new Error('off'), { status: 503 }));
    render(<Box />);
    const box = screen.getByLabelText('Documents Folder');
    paste(box, LINK);
    expect(box.value).toBe('/Shared/#Entities/DRK MD Inc');
    await waitFor(() => expect(screen.queryByTestId('egnyte-found')).toBeNull());
  });

  it('an address typed or left in the box is read when the box is left, and Browse opens there', async () => {
    api.egnyteFolder.mockResolvedValue({ path: '/Shared/#Entities/DRK MD Inc', webUrl: LINK });
    render(<Box start={LINK} />);
    const box = screen.getByLabelText('Documents Folder');
    fireEvent.click(screen.getByRole('button', { name: 'Browse for Documents Folder' }));
    expect((await screen.findByTestId('browser')).textContent).toBe('/Shared/#Entities/DRK MD Inc');
    fireEvent.blur(box);
    await waitFor(() => expect(box.value).toBe('/Shared/#Entities/DRK MD Inc'));
  });
});

describe('FolderPickModal', () => {
  it('a pasted address jumps to the folder at once, with no second click', async () => {
    api.egnyteFolder.mockResolvedValueOnce({ path: '/Shared/#Entities/DRK MD Inc', webUrl: LINK });
    render(<FolderPickModal startPath="/Shared" onPick={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('browser').textContent).toBe('/Shared');
    paste(screen.getByPlaceholderText(/Paste a folder path/), LINK);
    expect(screen.getByTestId('browser').textContent).toBe('/Shared/#Entities/DRK MD Inc');
  });

  it('stays open on a click outside and lights up Close; Close closes it', () => {
    const onClose = vi.fn();
    render(<FolderPickModal startPath="/Shared" onPick={vi.fn()} onClose={onClose} />);
    const close = screen.getByRole('button', { name: /Close/ });
    fireEvent.click(document.querySelector('.nx-popup').parentElement);
    expect(onClose).not.toHaveBeenCalled();
    expect(close.className).toMatch(/nx-close-nudge-[ab]/);
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
