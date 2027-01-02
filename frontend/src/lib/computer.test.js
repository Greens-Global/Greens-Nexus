// The screen lock is for computers only (Neil, 01/01/2027): every phone and
// tablet here must answer no. The agents are the kinds production sees.
import { describe, it, expect } from 'vitest';
import { isComputer } from './computer';

const win = (...yes) => ({ matchMedia: (q) => ({ matches: yes.some((y) => q.includes(y)) }) });
const mouse = win('any-pointer: fine');
const finger = win('pointer: coarse');
const CHROME = '(KHTML, like Gecko) Chrome/141.0.0.0';
const ask = (userAgent, maxTouchPoints, w, extra = {}) => isComputer({ userAgent, maxTouchPoints, ...extra }, w);

describe('isComputer', () => {
  it.each([
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1', 5, finger],
    ['iPad', 'Mozilla/5.0 (iPad; CPU OS 27_0_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1', 5, finger],
    ['iPad asking for desktop pages', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', 5, finger],
    ['iPad with a trackpad', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', 5, mouse],
    ['Android phone', `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 ${CHROME} Mobile Safari/537.36`, 5, finger],
    ['Android tablet', `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 ${CHROME} Safari/537.36`, 5, finger],
    ['Android asking for the desktop site', `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ${CHROME} Safari/537.36`, 5, win('pointer: coarse', 'any-pointer: fine')],
    ['the iPhone app', 'NexusiOS/202612301553 CFNetwork/3860.600.12 Darwin/25.5.0', 5, finger],
    ['a touch-only Windows tablet', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ${CHROME} Safari/537.36`, 10, finger],
    ['nothing known', '', 0, mouse],
  ])('%s: no', (_, ua, touches, w) => { expect(ask(ua, touches, w)).toBe(false); });

  it('a browser that says it is mobile: no', () => {
    expect(ask(`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ${CHROME}`, 0, mouse, { userAgentData: { mobile: true } })).toBe(false);
  });
  it.each([
    ['Windows', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ${CHROME} Safari/537.36`, 0],
    ['a Windows laptop with a touch screen', `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ${CHROME} Safari/537.36`, 10],
    ['a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', 0],
    ['a Chromebook', `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 ${CHROME} Safari/537.36`, 10],
  ])('%s: yes', (_, ua, touches) => { expect(ask(ua, touches, mouse)).toBe(true); });
  it('nowhere to ask: no', () => { expect(isComputer(null, null)).toBe(false); });
});
