import { it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const put = vi.fn((on) => Promise.resolve({ on }));
vi.mock('../api', () => ({ api: { getMyCelebrations: () => Promise.resolve({ on: true }), setMyCelebrations: (on) => put(on) } }));
const { default: CelebrationPref } = await import('./CelebrationPref');
afterEach(cleanup);

it('is on until the person turns it off, and saves on the click', async () => {
  render(<CelebrationPref />);
  const sw = await screen.findByRole('switch', { name: /Birthday and Work Anniversary/ });
  expect(sw.checked).toBe(true);
  fireEvent.click(sw);
  await waitFor(() => expect(put).toHaveBeenCalledWith(false));
  expect(await screen.findByText('Saved.')).toBeTruthy();
  expect(sw.checked).toBe(false);
});
