import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { render, act } from '@testing-library/react';
import usePinchZoom from './usePinchZoom';

// Pinch and double-tap zoom on the page being signed (Neil, 12/10/2026).
function Page() {
  const [zoom, setZoom] = useState(1);
  const { pinchRef, pinchStyle } = usePinchZoom({ zoom, setZoom, min: 1, max: 3 });
  return (
    <div>
      <output data-testid="zoom">{zoom}</output>
      <div data-testid="page" ref={pinchRef} style={pinchStyle}><p>Words</p><button>Sign</button></div>
    </div>
  );
}

const touch = (el, type, points, changed = points) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'touches', { value: points });
  Object.defineProperty(e, 'changedTouches', { value: changed });
  act(() => { el.dispatchEvent(e); });
  return e;
};
const pt = (x, y = 100) => ({ clientX: x, clientY: y });

describe('usePinchZoom', () => {
  it('keeps the browser pinch off the page and scales it live while pinching', () => {
    const { getByTestId } = render(<Page />);
    const page = getByTestId('page');
    expect(page.style.touchAction).toBe('pan-x pan-y');
    touch(page, 'touchstart', [pt(100), pt(200)]);
    const move = touch(page, 'touchmove', [pt(50), pt(250)]);
    expect(move.defaultPrevented).toBe(true);
    expect(page.style.transform).toBe('scale(2)');
    expect(getByTestId('zoom').textContent).toBe('1');   // nothing re-laid out yet
    touch(page, 'touchend', [], [pt(250)]);
    expect(page.style.transform).toBe('');
    expect(getByTestId('zoom').textContent).toBe('2');
  });

  it('never zooms past its limits', () => {
    const { getByTestId } = render(<Page />);
    const page = getByTestId('page');
    touch(page, 'touchstart', [pt(100), pt(110)]);
    touch(page, 'touchmove', [pt(0), pt(400)]);
    touch(page, 'touchend', [], [pt(400)]);
    expect(getByTestId('zoom').textContent).toBe('3');
    touch(page, 'touchstart', [pt(0), pt(400)]);
    touch(page, 'touchmove', [pt(195), pt(205)]);
    touch(page, 'touchend', [], [pt(205)]);
    expect(getByTestId('zoom').textContent).toBe('1');
  });

  it('a double tap on the page goes to 200% and back - never on a field', () => {
    const { getByTestId, getByText } = render(<Page />);
    const page = getByTestId('page');
    const words = getByText('Words');
    touch(words, 'touchend', [], [pt(60)]);
    touch(words, 'touchend', [], [pt(62)]);
    expect(getByTestId('zoom').textContent).toBe('2');
    touch(words, 'touchend', [], [pt(60)]);
    touch(words, 'touchend', [], [pt(60)]);
    expect(getByTestId('zoom').textContent).toBe('1');
    const sign = getByText('Sign');
    touch(sign, 'touchend', [], [pt(60)]);
    touch(sign, 'touchend', [], [pt(60)]);
    expect(getByTestId('zoom').textContent).toBe('1');
    expect(page).toBeTruthy();
  });
});
