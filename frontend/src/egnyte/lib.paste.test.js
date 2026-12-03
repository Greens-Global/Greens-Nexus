import { describe, it, expect, vi, beforeEach } from 'vitest';

// The one reader of what a person pastes in a folder box (Neil, 12/02/2026:
// "Make it work with the standard Egnyte web url (it has "%") in the URLs").

vi.mock('../api', () => ({ api: { egnyteFolder: vi.fn(), egnyteFolderByLink: vi.fn() } }));
import { api } from '../api';
import { findEgnyteFolder, readEgnytePaste } from './lib';

const BASE = 'https://greensglobal.egnyte.com/app/index.do';
const notFound = () => Object.assign(new Error('Not found'), { status: 404 });

beforeEach(() => { vi.clearAllMocks(); });

describe('readEgnytePaste', () => {
  it('reads the address bar form with its % codes', () => {
    expect(readEgnytePaste(`${BASE}#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra`)).toEqual({ path: '/Shared/#Entities/31850 Paseo Navarra', alt: '' });
    expect(readEgnytePaste(`${BASE}#storage/files/1/Shared/%23Entities/A%26B%2C%20LLC/`)).toEqual({ path: '/Shared/#Entities/A&B, LLC', alt: '' });
  });
  it('reads a link whose # arrived as %23 (through Teams or Outlook), and one without https://', () => {
    expect(readEgnytePaste(`${BASE}%23storage/files/1/Shared/%23Entities/DRK%20MD%20Inc`).path).toBe('/Shared/#Entities/DRK MD Inc');
    expect(readEgnytePaste('greensglobal.egnyte.com/app/index.do#storage/files/1/Shared/Loans').path).toBe('/Shared/Loans');
  });
  it('offers both readings when the codes were encoded twice', () => {
    expect(readEgnytePaste(`${BASE}#storage/files/1/Shared/%2523Entities/DRK%2520MD`)).toEqual({ path: '/Shared/%23Entities/DRK%20MD', alt: '/Shared/#Entities/DRK MD' });
  });
  it('reads a plain path, and a path that still has % codes', () => {
    expect(readEgnytePaste('/Shared/#Entities/DRK MD Inc/')).toEqual({ path: '/Shared/#Entities/DRK MD Inc', alt: '' });
    expect(readEgnytePaste('Shared/Loans')).toEqual({ path: '/Shared/Loans', alt: '' });
    expect(readEgnytePaste('/Shared/%23Entities/DRK%20MD%20Inc')).toEqual({ path: '/Shared/#Entities/DRK MD Inc', alt: '/Shared/%23Entities/DRK%20MD%20Inc' });
  });
  it('knows the folder-number link, and says null to anything else', () => {
    const link = 'https://greensglobal.egnyte.com/navigate/folder/8b7ec80c-767a-4ec0-a1ae-e47f2e7791e5';
    expect(readEgnytePaste(link)).toEqual({ link });
    expect(readEgnytePaste('https://example.com/Shared/x')).toBeNull();
    expect(readEgnytePaste('')).toBeNull();
    expect(readEgnytePaste('hello')).toBeNull();
  });
});

describe('findEgnyteFolder', () => {
  it('opens the folder and gives its address', async () => {
    api.egnyteFolder.mockResolvedValueOnce({ path: '/Shared/#Entities/DRK MD Inc', webUrl: `${BASE}#storage/files/1/Shared/%23Entities/DRK%20MD%20Inc` });
    const f = await findEgnyteFolder(`${BASE}#storage/files/1/Shared/%23Entities/DRK%20MD%20Inc`);
    expect(api.egnyteFolder).toHaveBeenCalledWith('/Shared/#Entities/DRK MD Inc', { count: 1 });
    expect(f).toEqual({ path: '/Shared/#Entities/DRK MD Inc', webUrl: `${BASE}#storage/files/1/Shared/%23Entities/DRK%20MD%20Inc` });
  });
  it('takes the other reading when Egnyte has that one', async () => {
    api.egnyteFolder.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ path: '/Shared/#Entities/DRK MD', webUrl: 'u' });
    expect(await findEgnyteFolder(`${BASE}#storage/files/1/Shared/%2523Entities/DRK%2520MD`)).toEqual({ path: '/Shared/#Entities/DRK MD', webUrl: 'u' });
  });
  it('an address that points at a file opens the folder it is in', async () => {
    api.egnyteFolder.mockRejectedValueOnce(notFound()).mockResolvedValueOnce({ path: '/Shared/Loans', webUrl: 'u' });
    expect(await findEgnyteFolder(`${BASE}#storage/files/1/Shared/Loans/Note.pdf`)).toEqual({ path: '/Shared/Loans', webUrl: 'u' });
  });
  it('says missing when Egnyte has no such folder, and unchecked when Egnyte cannot be asked', async () => {
    api.egnyteFolder.mockRejectedValueOnce(notFound());
    expect(await findEgnyteFolder('/Shared/Nope')).toEqual({ path: '/Shared/Nope', missing: true });
    api.egnyteFolder.mockRejectedValueOnce(Object.assign(new Error('Egnyte is not connected'), { status: 503 }));
    expect(await findEgnyteFolder('/Shared/Loans')).toEqual({ path: '/Shared/Loans', unchecked: true });
  });
  it('looks a folder-number link up in Egnyte', async () => {
    api.egnyteFolderByLink.mockResolvedValueOnce({ path: '/Shared/#Entities', name: '#Entities', webUrl: 'u' });
    expect(await findEgnyteFolder('https://greensglobal.egnyte.com/navigate/folder/8b7ec80c-767a-4ec0-a1ae-e47f2e7791e5')).toEqual({ path: '/Shared/#Entities', webUrl: 'u' });
  });
});
