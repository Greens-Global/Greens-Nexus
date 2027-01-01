import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useRef, useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// Back on a phone closes the panel that fills the screen, never the screen
// behind it (01/01/2027).
const confirmDiscard = vi.hoisted(() => vi.fn());
vi.mock('./dialogGuard', async (orig) => ({ ...(await orig()), confirmDiscard }));
const { usePanelBack } = await import('./usePanelBack');

const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));
function Screen({ phone = true, dirty = false }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  usePanelBack(open && phone, ref, () => setOpen(false));
  return <><button onClick={() => setOpen(true)}>Open</button>{open && <div ref={ref} data-nx-dirty={dirty ? '1' : undefined}>The Panel</div>}</>;
}
beforeEach(() => { confirmDiscard.mockReset(); window.history.replaceState({ depth: 3 }, '', '/workday'); });

describe('usePanelBack', () => {
  it('closes the panel and leaves the screen alone', async () => {
    const app = vi.fn(); window.addEventListener('popstate', app);
    render(<Screen />);
    fireEvent.click(screen.getByText('Open'));
    expect(window.history.state.nxSheet).toBeTruthy();
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByText('The Panel')).toBeNull());
    expect(window.location.pathname).toBe('/workday');
    expect(app).not.toHaveBeenCalled();
    window.removeEventListener('popstate', app);
  });

  it('asks before typed work goes, and keeps the panel on Keep Editing', async () => {
    confirmDiscard.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<Screen dirty />);
    fireEvent.click(screen.getByText('Open'));
    act(() => window.history.back());
    await waitFor(() => expect(confirmDiscard).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.getByText('The Panel')).toBeTruthy();
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByText('The Panel')).toBeNull());
  });

  it('a computer keeps its history as it was', () => {
    render(<Screen phone={false} />);
    fireEvent.click(screen.getByText('Open'));
    expect(window.history.state.nxSheet).toBeUndefined();
  });
});
