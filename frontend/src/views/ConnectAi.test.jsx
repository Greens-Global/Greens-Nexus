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

  it('names Google reviews only to someone with Marketing', async () => {
    api.nexusMcpOauthRequest.mockResolvedValue({ client: 'Claude', returnsTo: 'claude.ai', canWrite: true, email: 'a@x.com', marketing: 2 });
    const first = render(<ConnectAi />);
    await screen.findByText('Connect Claude to Nexus');
    expect(first.container.textContent).toMatch(/the Knowledge Base and your locations\u2019 Google reviews as a@x\.com/);
    expect(first.container.textContent).toMatch(/answer Google reviews in public/);
    first.unmount();
    api.nexusMcpOauthRequest.mockResolvedValue({ client: 'Claude', returnsTo: 'claude.ai', canWrite: true, email: 'a@x.com', marketing: 0 });
    const { container } = render(<ConnectAi />);
    await screen.findByText('Connect Claude to Nexus');
    expect(container.textContent).not.toMatch(/Google reviews/);
  });

  it('names the schedule, time off and facilities only to someone whose own access has them', async () => {
    api.nexusMcpOauthRequest.mockResolvedValue({ client: 'Claude', returnsTo: 'claude.ai', canWrite: true, email: 'a@x.com', marketing: 0,
      areas: { schedule: 3, approvals: true, timeOff: true, operations: true } });
    const first = render(<ConnectAi />);
    await screen.findByText('Connect Claude to Nexus');
    expect(first.container.textContent).toMatch(/your schedule, the Shift Planner for your teams, what waits on you in Approvals and your facilities\u2019 unit counts as a@x\.com/);
    expect(first.container.textContent).toMatch(/nobody is told and the team sees nothing until you share them/);
    expect(first.container.textContent).toMatch(/approve or decline your team\u2019s time off, one request at a time/);
    expect(first.container.textContent).toMatch(/a shared schedule and a time off decision cannot be taken back/);
    first.unmount();
    api.nexusMcpOauthRequest.mockResolvedValue({ client: 'Claude', returnsTo: 'claude.ai', canWrite: true, email: 'a@x.com', marketing: 0,
      areas: { schedule: 1, approvals: true, timeOff: false, operations: false } });
    const { container } = render(<ConnectAi />);
    await screen.findByText('Connect Claude to Nexus');
    expect(container.textContent).toMatch(/the Knowledge Base, your schedule and what waits on you in Approvals as a@x\.com/);
    expect(container.textContent).not.toMatch(/Shift Planner|time off|facilities|shared schedule/);
  });

  it('says the same for ChatGPT as for Claude', async () => {
    const info = { returnsTo: 'chatgpt.com', canWrite: true, email: 'a@x.com', marketing: 2, areas: { schedule: 3, approvals: true, timeOff: true, operations: false } };
    api.nexusMcpOauthRequest.mockResolvedValue({ ...info, client: 'ChatGPT' });
    const first = render(<ConnectAi />);
    await screen.findByText('Connect ChatGPT to Nexus');
    const chatgpt = first.container.textContent.replaceAll('ChatGPT', 'X');
    first.unmount();
    api.nexusMcpOauthRequest.mockResolvedValue({ ...info, client: 'Claude' });
    const { container } = render(<ConnectAi />);
    await screen.findByText('Connect Claude to Nexus');
    expect(container.textContent.replaceAll('Claude', 'X')).toBe(chatgpt);
    expect(chatgpt).toMatch(/tickets/);
  });

  it('renders an error, never a blank page, when the request is bad', async () => {
    api.nexusMcpOauthRequest.mockRejectedValue(new Error('This sign-in has expired.'));
    render(<ConnectAi />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
