import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { MsalProvider } from '@azure/msal-react'
import { QueryClientProvider } from '@tanstack/react-query'
import { msalInstance } from './msalInstance'
import { queryClient } from './lib/queryClient'
import { setCacheBridge } from './api'
// The Notes board engine (@excalidraw/excalidraw, its own lazy chunk)
// builds its font URL list the moment its chunk evaluates, from
// window.EXCALIDRAW_ASSET_PATH - so the path must exist before any chunk
// loads, not in Board.jsx (which runs after the engine it imports). Without
// it the engine asked esm.sh for every font and the CSP blocked them all
// (dev walk-through, 11/02/2026). The fonts are copied to
// public/excalidraw-assets/ by scripts/copy-excalidraw-assets.mjs.
if (typeof window !== 'undefined' && !window.EXCALIDRAW_ASSET_PATH) window.EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/';
// ProseMirror's own stylesheets. Every rich-text surface in Nexus is built on
// ProseMirror (TipTap), and these are not optional decoration - they carry
// behavior the editor assumes:
//   * .ProseMirror { white-space: pre-wrap } - without it the browser collapses
//     runs of spaces, so pressing the space bar appeared to move the caret
//     without inserting anything;
//   * .ProseMirror-gapcursor - the caret shown beside a block image or table.
//     Unstyled it is invisible, so clicking next to a picture looked like the
//     document had simply refused the click;
//   * img.ProseMirror-separator, .ProseMirror-hideselection, .ProseMirror-
//     selectednode - internal elements that render as visible junk untouched;
//   * .column-resize-handle / .selectedCell - table resize and cell selection.
// Imported BEFORE style.css so the app's own rules still win on conflict.
import 'prosemirror-view/style/prosemirror.css'
import 'prosemirror-gapcursor/style/gapcursor.css'
import 'prosemirror-tables/style/tables.css'
import './fonts.css'
import './style.css'
import App from './App.jsx'
import LoginPage from './views/LoginPage'
import RootErrorBoundary from './components/RootErrorBoundary'
import { Spinner } from './components/AsyncState'
import DialogGuard from './components/DialogGuard'
import { DialogHost } from './ui/dialog'
import CrisisSupportHost from './components/CrisisSupportCard'
import { installErrorReporter } from './lib/errorReporter'
import { installDomGuard } from './lib/domGuard'
import { registerServiceWorker } from './lib/pwa'
import { BFF_MODE, bffBootstrap, bffMe } from './bffAuth'
import { showPreviewMark, autoPreviewSignIn } from './lib/previewSignIn'
import { warmStart } from './lib/warmStart'
import { startScreenLock, whenOpen, giveUpScreen } from './lib/screenLock'
import { mountScreenLock } from './components/lock/mount'
import { watchViewportFit } from './lib/viewportFit'

installDomGuard();        // a page translated by the browser must not crash a screen
watchViewportFit();       // the installed iPhone app, upright: the whole screen
installErrorReporter();   // uncaught errors -> /client-errors -> audit trail
// Let api.js drive the TanStack Query cache (invalidate after writes, clear on
// Act As) without importing React state - keeps api.js framework-agnostic.
setCacheBridge(queryClient);

// The boot guard (public/guard.js) used to have its retry counter cleared here
// on every successful boot. That turned any failure AFTER boot - a lazy view
// chunk, a stylesheet - into an endless reload loop, because each reload booted
// far enough to reset the counter before failing again (Neil, prod, Sep 22).
// The guard now keeps a time-windowed list that ages out on its own; nothing to
// reset. The old key is removed once so no stale value lingers.
try { sessionStorage.removeItem('nx-entry-retry'); } catch { /* storage blocked */ }
// The app booted successfully, so any ?nxcb= cache-buster in the URL (from a
// ViewErrorBoundary recovery reload) has done its job - strip it so the user
// never sees an internal-looking query param in their address bar. Cosmetic and
// post-boot only; nxcb is write-only (never read by app logic).
try {
  const _u = new URL(window.location.href);
  if (_u.searchParams.has('nxcb')) {
    _u.searchParams.delete('nxcb');
    window.history.replaceState(null, '', _u.pathname + _u.search + _u.hash);
  }
} catch { /* non-critical */ }
// Preconnect to the API origin now, in parallel with MSAL init - the DNS+TLS
// handshake to Azure is done before the first authed call needs it. The origin
// is only known via env, so this can't live statically in index.html.
try {
  const apiOrigin = new URL(import.meta.env.VITE_API_BASE ?? 'http://localhost:8000').origin;
  const link = document.createElement('link');
  link.rel = 'preconnect';
  link.href = apiOrigin;
  document.head.appendChild(link);
} catch { /* malformed env - skip, first fetch just pays the handshake */ }
// Build marker: changes the entry chunk's content, forcing a NEW hashed filename
// this deploy - required to bypass asset URLs cache-poisoned during the Jul 27
// deploy window (fallback HTML cached immutable under the old entry URL).
window.__NEXUS_BUILD = '2026-07-28';

// One React root, re-rendered as the boot state resolves (reconnecting -> app or
// login). createRoot must run once per node, so it's created here and reused.
const _root = createRoot(document.getElementById('root'));

// Shown only when the session check is slow - i.e. a backend deploy/restart blip.
// A normal fast load skips it. This keeps a logged-in user in a calm "reconnecting"
// state instead of a blank screen or a false bounce to the login page.
// Oct 28 (10/27 call item 21): it keeps trying until Nexus answers (bffBootstrap)
// and, once the wait is long enough to wonder, says the page comes back by itself.
function BootConnecting({ waitedMs = 0 }) {
  return (
    <div style={{ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center',
      background: 'var(--wk-bg, #f6f7fb)', color: 'var(--wk-dim, #676879)',
      fontFamily: "'Inter', system-ui,sans-serif" }}>
      <div style={{ textAlign: 'center' }}>
        <div className="nxl-in" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
          <Spinner size="page" label="Reconnecting" />
          <div style={{ fontSize: 14, fontWeight: 600 }}>Reconnecting…</div>
          {waitedMs >= 5000 && (
            <div role="status" style={{ fontSize: 13, maxWidth: 360, lineHeight: 1.45 }}>
              Nexus is restarting after an update - this usually takes a minute or two. No need to refresh: this page opens by itself as soon as it is back.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
let _booted = false;
function renderConnecting(waitedMs = 0) { if (!_booted) _root.render(<BootConnecting waitedMs={waitedMs} />); }

function renderApp() {
  // Installable app + push (lib/pwa.js): the worker registers with the app
  // shell - never on a public page (an e-sign link, the careers form, a
  // policy page), where the visitor has no account to push to. It handles
  // push and keeps the app shell for opening with no signal (field offline,
  // Neil 11/03/2026 - public/sw.js). BFF mode reaches here only once the session is confirmed;
  // MSAL mode registers at first render and the worker simply has nothing to
  // show until the person signs in and turns push on.
  if (!isPublicPath) registerServiceWorker();
  _root.render(
    <StrictMode>
      <RootErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <MsalProvider instance={msalInstance}>
            <App />
            <DialogHost />
            <DialogGuard />
            <CrisisSupportHost />
          </MsalProvider>
        </QueryClientProvider>
      </RootErrorBoundary>
    </StrictMode>,
  );
}

function renderLanding() {
  // The same LoginPage the MSAL flow shows (its button is BFF-aware), so the
  // sign-in screen is identical whichever auth mode is active. It reads MSAL
  // (useMsal) and branding (useBranding), so it needs both providers.
  _root.render(
    <StrictMode>
      <RootErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <MsalProvider instance={msalInstance}>
            <LoginPage />
          </MsalProvider>
        </QueryClientProvider>
      </RootErrorBoundary>
    </StrictMode>,
  );
}

// Public routes that App.jsx itself renders with no auth required (e-sign
// signing/verification links, the Privacy Policy / Terms & Conditions pages
// linked from the sign-in screen). These must reach App.jsx even in BFF mode
// with no session cookie - skipping straight to renderApp() here is what lets
// App's own /sign, /verify, /privacy, /terms branches run; otherwise
// bffBootstrap's "no session -> renderLanding()" below would strand an
// unauthenticated visitor (an external signer, or anyone sent a policy link)
// on the "Continue with Microsoft" screen before App.jsx ever mounts.
// /intake is the new hire's details form (Oct 14) - "they don't need a Nexus
// account to fill it out" (Neil); without it here a candidate with no session
// lands on the sign-in screen instead of their form.
// /careers is the public careers page and apply form (Oct 27 2026).
// /outside is a construction outside link - one RFI or one sub's punch list (11/11/2026).
const PUBLIC_PATH = /^\/(sign|verify|privacy|terms|activate|intake|careers|outside)(\/|$)/;
const isPublicPath = PUBLIC_PATH.test(window.location.pathname);

// BFF cookie mode: resolve the server session BEFORE the first render. If signed
// in, bffBootstrap installs a synthetic account and we render the app; if not, we
// render the sign-in landing (no auto-redirect to Microsoft). MSAL mode renders
// immediately, exactly as before.
if (BFF_MODE && !isPublicPath) {
  const openApp = () => {
    // Signed in: the role and the groups start now, beside the policy check
    // the app opens on, instead of after it (lib/warmStart.js).
    warmStart();
    renderApp();
    showPreviewMark();
  };
  // Show "Reconnecting…" only if the session check is slow (a backend blip); a
  // fast normal load resolves before the timer and goes straight to the app.
  const _slow = setTimeout(() => renderConnecting(0), 600);
  bffBootstrap({ onWaiting: (ms) => { if (ms >= 600) renderConnecting(ms); } })
    .then((authed) => {
      _booted = true; clearTimeout(_slow);
      // A Build Mode preview opened from a pin goes straight to the dev site's
      // sign-in (once a minute at most - a failed round lands on the sign-in screen).
      if (!authed && autoPreviewSignIn()) return;
      // The screen lock (Neil, 01/01/2027; lib/screenLock.js): a computer that is
      // locked opens on the lock, and the app is not drawn until the PIN is in.
      // On a phone, a tablet and everywhere else this resolves at once. Never in
      // the app's way: if it cannot start, the server's lock still holds.
      if (authed) {
        try { startScreenLock(bffMe()); mountScreenLock(); } catch (e) { console.error('[screen-lock]', e); giveUpScreen(); }
        whenOpen().then(openApp);
      } else renderLanding();
    });
} else {
  // MSAL mode, or a public path (/sign, /verify, /privacy, /terms) which App.jsx
  // renders itself with no session required.
  renderApp();
}

// Deploy trigger (Jul 31, 2026): first hash rotation after the R2 asset archive went live,
// so stale-tab chunk requests fall back to the archive. Safe to remove.
