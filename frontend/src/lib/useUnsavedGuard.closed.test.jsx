import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { useUnsavedGuard } from './useUnsavedGuard';

// A page's guard for a popup that is not up answered Escape for the popup that
// was: People > Time asked twice about unsaved break changes (12/23/2026).
function Page({ open, onClose }) { useUnsavedGuard(false, onClose, undefined, open); return null; }

describe('useUnsavedGuard on a popup that is not open', () => {
  it('does not listen for Escape until it is', () => {
    const onClose = vi.fn();
    const { rerender } = render(<Page open={false} onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    rerender(<Page open onClose={onClose} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
