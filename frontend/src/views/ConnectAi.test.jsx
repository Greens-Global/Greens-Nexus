import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ nexusMcpOauthRequest: vi.fn(), nexusMcpOauthApprove: vi.fn() }));
vi.mock('../api', () => ({ api }));
const { default: ConnectAi } = await import('./ConnectAi');

const assign = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/connect-ai?req=abc');
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, search: '?req=abc', assign } });
});

describe('Connect an AI app', () => {
  it('names the app and account, offers Make Changes only when allowed, and goes back with the answer', async () => {
    api.nexusMcpOauthRequest.mockResolvedValue({ client: 'Claude', returnsTo: 'claude.ai', canWrite: true, email: 'ana@x.com' });
    api.nexusMcpOauthApprove.mockResolvedValue({ redirect: 'https://claude.ai/api/mcp/auth_callback?code=c' });
    render(<ConnectAi />);
    expect(await screen.findByText('Connect Claude to Nexus')).toBeTruthy();
    expect(screen.getByText('claude.ai')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('Allow'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://claude.ai/api/mcp/auth_callback?code=c'));
    expect(api.nexusMcpOauthApprove).toHaveBeenCalledWith('abc', true, true);
  });

  it('shows no Make Changes when writing is off', async () => {
    api.nexusMcpOauthRequest.mockResolvedValue({ client: 'Claude', returnsTo: 'claude.ai', canWrite: false, email: 'a@x.com' });
    render(<ConnectAi />);
    await screen.findByText('Connect Claude to Nexus');
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('renders an error, never a blank page, when the request is bad', async () => {
    api.nexusMcpOauthRequest.mockRejectedValue(new Error('This sign-in has expired.'));
    render(<ConnectAi />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
