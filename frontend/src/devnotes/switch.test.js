import { it, expect, vi } from 'vitest';

const devNotesEnabled = vi.hoisted(() => vi.fn(() => Promise.resolve({ enabled: true })));
vi.mock('../api', () => ({ api: { devNotesEnabled } }));

// Off for everyone (Neil, 12/31/2026), a grant holder with the mode left on included.
it('Build Mode stays off even for someone the server would let in', async () => {
  sessionStorage.setItem('nexus:build-mode', '1');
  const { ensureEnabled, useBuildStore } = await import('./store');
  const { renderHook } = await import('@testing-library/react');
  expect(await ensureEnabled()).toBe(false);
  expect(devNotesEnabled).not.toHaveBeenCalled();
  expect(renderHook(() => useBuildStore((s) => s.enabled)).result.current).toBe(false);
});
