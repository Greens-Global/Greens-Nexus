import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// A long Ask HR message was cut at 4,000 characters without a word. The box
// says so before sending, and nothing it was given is dropped.
const sent = vi.hoisted(() => ({ create: vi.fn(async (d) => ({ id: 't1', source: 'ticket', status: 'open', type: d.type, message: d.message })) }));
vi.mock('../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => false, myGrantedModules: new Set(), myEmail: 'max@x.com', canAccessModule: () => true }),
}));
vi.mock('../lib/crisisSupport', async (orig) => ({ ...(await orig().catch(() => ({}))), crisisCheck: vi.fn(async () => {}) }));
vi.mock('../api', () => {
  const api = new Proxy({}, { get: (_, key) => (key === 'myHrRequestCreate' ? sent.create : () => Promise.resolve(key === 'myHrProfile' ? { name: 'Max' } : [])) });
  return { api, default: api };
});

afterEach(cleanup);

describe('Ask HR - a message over the limit', () => {
  it('is said before sending, and sends whole once it fits', async () => {
    const { MyHROverview } = await import('./MyHR');
    render(<MyHROverview askFocus={{ n: 1, compose: true }} />);
    fireEvent.click(await screen.findByRole('radio', { name: /Question/ }));
    const box = screen.getByPlaceholderText(/My visa was renewed/);
    const send = screen.getByRole('button', { name: 'Send to HR' });
    fireEvent.change(box, { target: { value: 'x'.repeat(20001) } });
    expect(screen.getByRole('alert')).toHaveTextContent('Your message is 20,001 characters - keep it to 20,000');
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(sent.create).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'x'.repeat(20000) } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(send);
    await waitFor(() => expect(sent.create).toHaveBeenCalledTimes(1));
    expect(sent.create.mock.calls[0][0].message).toHaveLength(20000);
  }, 20000);
});
