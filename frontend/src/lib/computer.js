// Is this a computer - a desktop or a laptop - and not a phone or a tablet?
// For the screen lock (Neil, 01/01/2027: "this is for desktops laptops and web
// only"): a phone and a tablet have a lock of their own. By the device, never
// by the window's width (useIsMobile): a narrow window on a desk still locks,
// a wide tablet never does. When it cannot tell, the answer is no.
export function isComputer(nav = typeof navigator === 'undefined' ? null : navigator, win = typeof window === 'undefined' ? null : window) {
  if (!nav || !win) return false;
  const ua = nav.userAgent || '';
  const touches = nav.maxTouchPoints || 0;
  if (nav.userAgentData?.mobile || /Mobi|Android|iPhone|iPad|iPod|Silk|Kindle/i.test(ua)) return false;
  if (/Macintosh/.test(ua) && touches > 1) return false;          // an iPad asking for desktop pages calls itself a Mac
  const has = (q) => { try { return !!win.matchMedia?.(q)?.matches; } catch { return false; } };
  if (/Linux/.test(ua) && !/CrOS/.test(ua) && touches > 1 && has('(pointer: coarse)')) return false;   // an Android asking for the same
  if (!/Windows NT|Macintosh|CrOS|Linux|X11/.test(ua)) return false;
  return has('(any-pointer: fine)');                               // a mouse or a trackpad: a touch-only tablet has neither
}
