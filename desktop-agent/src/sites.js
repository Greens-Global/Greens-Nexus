// ── Browser site, without a browser extension (Neil, 12/07/2026) ──────────────
// Which WEBSITE is open in the foreground browser, as a bare hostname - never a
// path, a query, a search or page content.
//
//  • macOS: active-win already answers `url` for Safari, Chrome, Edge, Brave,
//    Opera and Vivaldi (the OS's own automation permission).
//  • Windows: a long-lived PowerShell helper (siteprobe.ps1) reads the address
//    bar through UI Automation, the accessibility API. Started only once a
//    browser is in front, restarted with a back-off if it dies, killed when
//    site tracking is turned off.
//
// The answer is cut down to the host HERE, before it leaves the PC, and the
// server cuts it again (backend/agent_stretches.clean_host).

const path = require('path');
const { spawn } = require('child_process');

const BROWSERS = ['chrome', 'msedge', 'brave', 'firefox', 'opera', 'vivaldi', 'arc'];
// Packaged builds run from app.asar, which PowerShell can't read into.
const PROBE_PATH = path.join(__dirname, 'siteprobe.ps1').replace('app.asar', 'app.asar.unpacked');

let probe = null;            // the helper process
let waiting = [];            // resolvers for answers still to come, in order
let buf = '';
let nextSpawnAt = 0;         // back-off after a crash

function isBrowser(w) {
  const exe = path.basename(String((w && w.owner && (w.owner.path || w.owner.name)) || '')).toLowerCase();
  return BROWSERS.some((b) => exe.includes(b));
}

// The bare host of whatever the address bar shows, or '' (a search being
// typed, chrome://settings, a file). Mirrors backend agent_stretches.clean_host.
function cleanHost(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s || s.includes(' ') || s.length > 2048) return '';
  const i = s.indexOf('://');
  if (i >= 0) {
    const scheme = s.slice(0, i);
    if (scheme !== 'http' && scheme !== 'https') return '';
    s = s.slice(i + 3);
  }
  s = s.split('/')[0].split('?')[0].split('#')[0];
  s = s.slice(s.lastIndexOf('@') + 1);
  if (s.startsWith('[')) return '';
  s = s.split(':')[0].replace(/^\.+|\.+$/g, '');
  if (s.startsWith('www.')) s = s.slice(4);
  if (!s.includes('.') && s !== 'localhost') return '';
  if (s.length > 120 || !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(s)) return '';
  return s;
}

function stop() {
  if (probe) { try { probe.stdin.end(); } catch (_) { /* ignore */ } try { probe.kill(); } catch (_) { /* ignore */ } }
  probe = null;
  for (const w of waiting) w('');
  waiting = [];
  buf = '';
}

function start(log) {
  if (probe || Date.now() < nextSpawnAt) return;
  try {
    probe = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PROBE_PATH],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    probe.stdout.setEncoding('utf8');
    probe.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const w = waiting.shift();
        if (w) w(line);
      }
    });
    probe.on('exit', () => { probe = null; nextSpawnAt = Date.now() + 60_000; for (const w of waiting) w(''); waiting = []; });
    probe.on('error', (e) => { log && log(`site probe failed: ${e.message || e}`); });
  } catch (e) {
    log && log(`site probe spawn failed: ${e.message || e}`);
    probe = null;
    nextSpawnAt = Date.now() + 60_000;
  }
}

// The foreground browser's host for an active-win result, or ''. Never throws.
async function hostFor(w, log) {
  if (!w) return '';
  if (w.url) return cleanHost(w.url);                     // macOS: the OS answered
  if (process.platform !== 'win32' || !isBrowser(w)) return '';
  start(log);
  if (!probe) return '';
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => { resolve(''); }, 1500);
    waiting.push((line) => { clearTimeout(timer); resolve(line); });
    try { probe.stdin.write('q\n'); } catch (_) { clearTimeout(timer); resolve(''); }
  });
  return cleanHost(answer);
}

module.exports = { hostFor, cleanHost, isBrowser, stop };
