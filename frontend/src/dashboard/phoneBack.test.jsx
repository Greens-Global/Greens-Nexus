// Back on a phone closes the Dashboard's own popups, not the screen under them
// (phone review, 01/01/2027): New Email from the bolt, and Add a Widget.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { useState } from 'react';
import { __resetBackToClose } from '../lib/useBackToClose';

vi.mock('../api', () => ({ api: new Proxy({}, { get: () => async () => [] }) }));
vi.mock('../m365', () => ({ sendMail: vi.fn(), createEvent: vi.fn() }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, canAccessModule: () => true, myGrantedModules: [] }) }));
vi.mock('../tasks/TasksContext', () => ({ TasksProvider: ({ children }) => <>{children}</>, useTasks: () => ({}) }));
vi.mock('../links/personalLinkModal.jsx', () => ({ PersonalLinkComposer: () => null }));
vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
import QuickActionModal from './QuickActionModals.jsx';
import { WidgetGallery } from './WidgetGallery.jsx';

const before = window.matchMedia;
beforeEach(async () => {
  await new Promise((r) => setTimeout(r, 20));
  __resetBackToClose();
  window.scrollTo = vi.fn();
  window.matchMedia = (q) => ({ matches: /max-width|coarse/.test(q), media: q, addEventListener() {}, removeEventListener() {} });
  window.history.replaceState({ depth: 1 }, '', '/tickets');
});
afterEach(() => { window.matchMedia = before; });
const back = () => act(async () => { window.history.back(); await new Promise((r) => setTimeout(r, 60)); });

function Host({ children }) {
  const [open, setOpen] = useState(true);
  return open ? children(() => setOpen(false)) : <p>closed</p>;
}

describe('Back on a phone', () => {
  it('closes an untouched New Email', async () => {
    render(<Host>{(close) => <QuickActionModal kind="email" onClose={close} />}</Host>);
    await back();
    expect(screen.getByText('closed')).toBeTruthy();
    expect(window.location.pathname).toBe('/tickets');
  });

  it('asks about a typed one; Keep Editing keeps it, and Discard really closes it', async () => {
    render(<Host>{(close) => <QuickActionModal kind="email" onClose={close} />}</Host>);
    fireEvent.change(document.querySelector('textarea'), { target: { value: 'Gate code is wrong' } });
    await back();
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }));
    expect(document.querySelector('textarea').value).toBe('Gate code is wrong');
    await back();   // the form took its place in the history again
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' })); await new Promise((r) => setTimeout(r, 60)); });
    expect(screen.getByText('closed')).toBeTruthy();
    expect(window.location.pathname).toBe('/tickets');
    expect(window.history.state).toEqual({ depth: 1 });
  });

  it('closes Add a Widget, a named dialog over a page that stays still', async () => {
    render(<Host>{(close) => <WidgetGallery canSee={() => true} layout={[]} onAdd={() => {}} onClose={close} />}</Host>);
    expect(screen.getByRole('dialog', { name: 'Add a Widget' })).toBeTruthy();
    expect(document.body.style.overflow).toBe('hidden');
    await back();
    expect(screen.getByText('closed')).toBeTruthy();
    expect(document.body.style.overflow).toBe('');
  });
});
