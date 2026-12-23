import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ nexusMcpTokens: vi.fn(), nexusMcpTokenCreate: vi.fn(), nexusMcpTokenRevoke: vi.fn(), nexusMcpGrantRevoke: vi.fn() }));
vi.mock('../api', () => ({ api }));
const { default: NexusMcpTokens } = await import('./NexusMcpTokens');

beforeEach(() => { vi.clearAllMocks(); });

describe('Connect an AI Assistant', () => {
  it('shows nothing to someone it is not turned on for', async () => {
    api.nexusMcpTokens.mockResolvedValue({ enabled: false, tokens: [], apiBase: '' });
    const { container } = render(<NexusMcpTokens />);
    await waitFor(() => expect(api.nexusMcpTokens).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('shows a new token once, with the command, and lists the live ones', async () => {
    api.nexusMcpTokens.mockResolvedValue({ enabled: true, apiBase: 'https://api.test',
      tokens: [{ id: '1', label: 'Laptop', expiresAt: '2026-12-30T00:00:00+00:00', lastUsedAt: '' }] });
    api.nexusMcpTokenCreate.mockResolvedValue({ id: '2', token: 'nxmcp_abc' });
    render(<NexusMcpTokens />);
    expect(await screen.findByText('Laptop')).toBeTruthy();
    fireEvent.click(screen.getByText('Make a Token'));
    expect(await screen.findByText(/https:\/\/api\.test\/nexus-mcp\/mcp .*Bearer nxmcp_abc/)).toBeTruthy();
    fireEvent.click(screen.getByText('Done'));
    expect(screen.queryByText(/nxmcp_abc/)).toBeNull();
    expect(screen.queryByText('Can Make Changes')).toBeNull();          // writing is not on for this person
    expect(api.nexusMcpTokenCreate).toHaveBeenCalledWith('', false);
  });

  it('shows the address to paste in Claude and the connected apps', async () => {
    api.nexusMcpTokens.mockResolvedValue({ enabled: true, apiBase: 'https://api.test', tokens: [],
      apps: [{ id: 'g1', name: 'Claude', canWrite: true, returnsTo: 'claude.ai', createdAt: '2026-12-07T00:00:00+00:00', lastUsedAt: '' }] });
    render(<NexusMcpTokens />);
    expect(await screen.findByText('https://api.test/nexus-mcp/mcp')).toBeTruthy();
    expect(screen.getByText('Claude - Can Make Changes')).toBeTruthy();
    expect(screen.getByText(/from claude\.ai/)).toBeTruthy();
  });

  it('explains ChatGPT only where it is on and the person has Marketing', async () => {
    api.nexusMcpTokens.mockResolvedValue({ enabled: true, apiBase: 'https://api.test', tokens: [], chatgpt: true, marketing: 1 });
    const { unmount } = render(<NexusMcpTokens />);
    expect(await screen.findByText('ChatGPT:')).toBeTruthy();
    unmount();
    api.nexusMcpTokens.mockResolvedValue({ enabled: true, apiBase: 'https://api.test', tokens: [], chatgpt: true, marketing: 0 });
    const { container } = render(<NexusMcpTokens />);
    await screen.findByText('Copy Address');
    expect(container.textContent).not.toMatch(/ChatGPT|Google reviews/);
  });

  it('offers Can Make Changes only where writing is on, and sends it', async () => {
    api.nexusMcpTokens.mockResolvedValue({ enabled: true, canWrite: true, apiBase: 'https://api.test', tokens: [] });
    api.nexusMcpTokenCreate.mockResolvedValue({ id: '3', token: 'nxmcp_w' });
    render(<NexusMcpTokens />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByText('Make a Token'));
    await waitFor(() => expect(api.nexusMcpTokenCreate).toHaveBeenCalledWith('', true));
  });
});
