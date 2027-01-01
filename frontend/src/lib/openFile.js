// Open a file that has to be asked for first (a signed link, a PDF the server
// makes). Safari and the iPhone open a tab only while the tap is being
// handled: a window.open after an await is a pop-up to them and is blocked
// without a word, so View and Download did nothing on a phone (phone review,
// 01/01/2027). The tab is opened in the tap itself and pointed at the file
// once it is known. Never write window.open(url) after an await - use this.

/** A tab opened now, in the tap, to be pointed somewhere later.
 *  `go(url)` sends it there; `close()` puts it away when there is nothing to show. */
export function openTabNow() {
  let tab = null;
  try { tab = window.open('', '_blank') || null; } catch { /* no window to open: go() stays on this one */ }
  if (tab) {
    try { tab.opener = null; } catch { /* already severed */ }   // the file never reaches back into Nexus
    try { tab.document.title = 'Opening...'; } catch { /* a tab we may not write in */ }
  }
  return {
    opened: !!tab,
    go(url, name = '') {
      if (tab) { if (!tab.closed) tab.location.href = url; return; }   // closed while it loaded: they changed their mind
      if (/^blob:/i.test(url)) {
        // Made on this device: leaving the app for it would have no way back, so it is saved instead.
        const a = document.createElement('a');
        a.href = url; a.download = name || 'document.pdf';
        document.body.appendChild(a); a.click(); a.remove();
        return;
      }
      window.location.assign(url);   // an installed app that opens no tabs
    },
    close() { try { tab?.close(); } catch { /* already gone */ } },
  };
}

/** Open what `load()` resolves to: an address, or an object with a `url` or a
 *  `blob`. Call it straight from the tap. Throws what `load` threw, with the
 *  waiting tab closed again. */
export async function openFile(load) {
  const tab = openTabNow();
  try {
    const got = await load();
    if (got?.blob) {
      const made = URL.createObjectURL(got.blob);
      setTimeout(() => URL.revokeObjectURL(made), 600000);
      tab.go(made, got.filename || '');
      return;
    }
    const url = typeof got === 'string' ? got : got?.url;
    if (!url) throw new Error('That file could not be opened.');
    tab.go(url);
  } catch (e) { tab.close(); throw e; }
}
