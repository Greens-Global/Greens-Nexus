import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

// Hiring paperwork not done (Neil, 12/18/2026): the person's own line on Time
// Clock, HR's line on a Time Sheet - and nothing at all when it is done.
const mine = vi.fn();
const theirs = vi.fn();
vi.mock('../api', () => ({ api: { getMyPaperwork: (...a) => mine(...a), getPaperworkOf: (...a) => theirs(...a) } }));
const { default: PaperworkNotice } = await import('./PaperworkNotice');

describe('PaperworkNotice', () => {
  it('tells the person they cannot be paid until it is done, with the way to finish it', async () => {
    mine.mockResolvedValueOnce({ pending: true, status: 'sent', onMe: true, link: 'https://x/sign/abc' });
    render(<PaperworkNotice />);
    const line = await screen.findByRole('status');
    expect(line.textContent).toContain("Your hiring paperwork is not finished - you can't be paid until it is.");
    expect(line.textContent).toContain('Your documents are waiting for your signature.');
    expect(screen.getByText('Finish My Paperwork').getAttribute('href')).toBe('https://x/sign/abc');
  });

  it('says there is nothing to do while it waits on HR, and draws nothing when it is done or fails', async () => {
    mine.mockClear();
    mine.mockResolvedValueOnce({ pending: true, status: 'review', onMe: false, link: '' });
    const { unmount } = render(<PaperworkNotice />);
    expect((await screen.findByRole('status')).textContent).toContain('HR is finishing it - there is nothing for you to do right now.');
    expect(screen.queryByText('Finish My Paperwork')).toBeNull();
    unmount();
    mine.mockResolvedValueOnce({ pending: false });
    render(<PaperworkNotice />);
    await waitFor(() => expect(mine).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('status')).toBeNull();
    mine.mockRejectedValueOnce(new Error('offline'));
    render(<PaperworkNotice />);
    await waitFor(() => expect(mine).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('HR reads the line for the person whose Time Sheet is open', async () => {
    theirs.mockResolvedValueOnce({ line: 'Hiring paperwork not done - waiting for them to sign' });
    render(<PaperworkNotice email="jane@x.com" />);
    const line = await screen.findByRole('status');
    expect(theirs).toHaveBeenCalledWith('jane@x.com');
    expect(line.textContent).toBe('Hiring paperwork not done - waiting for them to sign. Hold their pay until it is signed.');
  });
});
