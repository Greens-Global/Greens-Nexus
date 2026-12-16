import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';

// A picture staged in the comment box (12/16/2026): its thumbnail made a new
// preview address on every render - every keystroke in the box - and never
// released one.
vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: () => () => Promise.resolve([]) }) }));
vi.mock('./TasksContext', () => ({ useTasks: () => ({}) }));

const { PendingAttachments } = await import('./TaskDetailDrawer');

let made; let released; let before;
beforeEach(() => {
  made = []; released = [];
  before = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  URL.createObjectURL = vi.fn(() => { const u = `blob:nexus/${made.length + 1}`; made.push(u); return u; });
  URL.revokeObjectURL = vi.fn((u) => { released.push(u); });
});
afterEach(() => { URL.createObjectURL = before.create; URL.revokeObjectURL = before.revoke; });

describe('a staged picture in the comment box', () => {
  it('keeps one preview address while the box is typed in, and releases it when it goes', () => {
    const files = [new File(['x'], 'shot.png', { type: 'image/png' })];
    const { rerender, container, unmount } = render(<PendingAttachments files={files} setFiles={() => {}} />);
    for (let i = 0; i < 5; i += 1) rerender(<PendingAttachments files={files} setFiles={() => {}} />);
    expect(made).toEqual(['blob:nexus/1']);
    expect(container.querySelector('img').getAttribute('src')).toBe('blob:nexus/1');
    unmount();
    expect(released).toEqual(['blob:nexus/1']);
  });
});
