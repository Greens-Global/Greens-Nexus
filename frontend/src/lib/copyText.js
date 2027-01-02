// Copy text, and say truthfully whether it was copied (phone review,
// 01/01/2027: Copy Password on an iPhone said "Password copied" while the
// clipboard still held the username). Safari takes a copy only while the tap
// is being handled, so a text that has to be fetched first is handed to the
// clipboard as a promise IN the tap; a browser without that waits for the
// text and writes it then.

const wrote = (p) => Promise.resolve(p).then(() => true, () => false);
function writeNow(clip, text) {
  if (!clip?.writeText) return Promise.resolve(false);
  try { return wrote(clip.writeText(String(text))); } catch { return Promise.resolve(false); }
}

/** `source`: the text, a promise of it, or a function returning either. Call
 *  it straight from the tap. Resolves true when it is on the clipboard and
 *  false when the browser refused; throws only what fetching the text threw. */
export async function copyText(source) {
  const clip = typeof navigator === 'undefined' ? null : navigator.clipboard;
  const given = typeof source === 'function' ? source() : source;
  if (!given || typeof given.then !== 'function') return !!given && writeNow(clip, given);   // here already: written in the tap
  let early = null;
  if (clip?.write && typeof window.ClipboardItem === 'function') {
    try {
      const blob = Promise.resolve(given).then((t) => {
        if (!t) throw new Error('Nothing to copy');
        return new Blob([String(t)], { type: 'text/plain' });
      });
      blob.catch(() => {});   // the same refusal is thrown below
      early = wrote(clip.write([new window.ClipboardItem({ 'text/plain': blob })]));
    } catch { /* an older browser: written once the text is here */ }
  }
  const text = await given;
  if (!text) return false;
  if (early && await early) return true;
  return writeNow(clip, text);
}
