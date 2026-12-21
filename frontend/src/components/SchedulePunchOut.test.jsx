import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import SchedulePunchOut from './SchedulePunchOut';

vi.mock('../api', () => ({ api: { timeCancelScheduledOut: vi.fn() } }));

const props = (scheduledOut) => ({
  status: { scheduledOut, allowed: ['out'] },
  onChanged: () => {},
  toast: () => {},
});
const hold = () => act(() => { fireEvent.keyDown(window, { key: 'Alt' }); });
const letGo = () => act(() => { fireEvent.keyUp(window, { key: 'Alt' }); });

// Kept off a shared screen (Sagar, 12/17/2026): shown only while Option / Alt is held.
describe('Schedule Punch Out - hold Option to show it', () => {
  it('the button shows only while Option is held', () => {
    render(<SchedulePunchOut {...props({})} />);
    expect(screen.queryByRole('button', { name: /schedule punch out/i })).toBeNull();
    hold();
    expect(screen.getByRole('button', { name: /schedule punch out/i })).toBeTruthy();
    letGo();
    expect(screen.queryByRole('button', { name: /schedule punch out/i })).toBeNull();
  });

  it('leaving the window hides it again', () => {
    render(<SchedulePunchOut {...props({})} />);
    hold();
    act(() => { fireEvent.blur(window); });
    expect(screen.queryByRole('button', { name: /schedule punch out/i })).toBeNull();
  });

  it('the picker stays open once started, Option let go or not', () => {
    render(<SchedulePunchOut {...props({})} />);
    hold();
    fireEvent.click(screen.getByRole('button', { name: /schedule punch out/i }));
    letGo();
    expect(screen.getByText(/when should nexus punch you out/i)).toBeTruthy();
  });

  it('the "scheduled for" line shows only while Option is held', () => {
    render(<SchedulePunchOut {...props({ at: '2026-12-17T23:00:00' })} />);
    expect(screen.queryByText(/punch out scheduled for/i)).toBeNull();
    hold();
    expect(screen.getByText(/punch out scheduled for/i)).toBeTruthy();
  });

  it('renders nothing for anyone outside its three people, Option or not', () => {
    const { container } = render(<SchedulePunchOut {...props(undefined)} />);
    hold();
    expect(container.innerHTML).toBe('');
  });
});
