// The styles a typed signature may be drawn in, and the wait for their files:
// a canvas draws with whatever is loaded at that moment, so the signature
// that is sealed waits for the style the signer picked (signFonts.css).
import './signFonts.css';

export const SIG_FONTS = ['"Nexus Sign Dancing"', '"Nexus Sign Vibes"', '"Nexus Sign Caveat"'];

/** Resolves when `family` can draw `text`, or after three seconds without it
 *  (no signal): the phone's own script letters are used then, never a stuck button. */
export async function fontReady(family, text = '', size = 52) {
  const fonts = typeof document === 'undefined' ? null : document.fonts;
  if (!fonts?.load) return false;
  let timer = 0;
  const late = new Promise((r) => { timer = setTimeout(() => r(false), 3000); });
  const got = Promise.resolve().then(() => fonts.load(`${size}px ${family}`, text || 'Signature')).then((list) => !!list?.length, () => false);
  const ok = await Promise.race([got, late]);
  clearTimeout(timer);
  return ok;
}
