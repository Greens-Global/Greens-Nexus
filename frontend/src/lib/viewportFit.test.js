import { describe, it, expect, afterEach } from 'vitest';
import { viewportContent, watchViewportFit } from './viewportFit';

const real = window.matchMedia;
afterEach(() => { window.matchMedia = real; delete window.navigator.standalone; document.head.innerHTML = ''; });

function setup({ standalone, portrait }) {
  document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1.0">';
  if (standalone !== undefined) Object.defineProperty(window.navigator, 'standalone', { configurable: true, value: standalone });
  const mq = { matches: portrait, on: null, addEventListener(_, f) { this.on = f; }, removeEventListener() { this.on = null; } };
  window.matchMedia = () => mq;
  return { mq, content: () => document.querySelector('meta').content };
}

describe('viewportFit', () => {
  it('takes the whole screen in the installed iPhone app, upright only', () => {
    const { mq, content } = setup({ standalone: true, portrait: true });
    const stop = watchViewportFit();
    expect(content()).toMatch(/viewport-fit=cover/);
    mq.matches = false; mq.on();
    expect(content()).not.toMatch(/viewport-fit/);
    stop();
  });

  it('leaves a browser tab and other phones alone', () => {
    for (const standalone of [false, undefined]) {
      const { content } = setup({ standalone, portrait: true });
      watchViewportFit();
      expect(content()).not.toMatch(/viewport-fit/);
    }
    expect(viewportContent({ installed: false, portrait: true })).not.toMatch(/cover/);
  });
});
