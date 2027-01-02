// The screen lock and its PIN setup (Neil, 01/01/2027). When it locks and what
// it asks the server is lib/screenLock.js; this file is the screen.
//   lock    the PIN                out     too many tries, or the PIN is lost: sign in
//   intro   "Set a PIN"            code    the one-time code
//   pick    choose four digits     again   type them again
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from '../../api';
import { bffLogout } from '../../bffAuth';
import { formatTime } from '../../lib/datetime';
import { prefersReducedMotion } from '../../lib/motion';
import { rememberedPhoto } from '../../lib/peoplePhotos';
import { PIN_DIGITS, tooEasy } from '../../lib/screenPin';
import { useScreenLock, tryPin, openUp, closePinSetup, setLockServer } from '../../lib/screenLock';
import './screenLock.css';

const COLORS = { 4: ['#2fd08c', '#27b7b0', '#3f8ff0', '#5b7bff'], 6: ['#2fd08c', '#27b7b0', '#3f8ff0', '#4f7dff', '#2fa0d8', '#2cc79a'] };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const CODE_DIGITS = 6;
const LAND_MS = 265;
// Dots drawn by the page, not a password field: no browser offers to save a PIN
// or to fill in a stored password. (A browser without them keeps the field.)
const DOTS = typeof CSS !== 'undefined' && !!CSS.supports?.('-webkit-text-security', 'disc');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const length = (m) => (m >= 60 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);
const hm = (m) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`);
const NO_SIGNAL = 'No connection. Try again in a moment.';

// Nothing behind the lock hears the keyboard: a shortcut must not open a search
// or save a form under it. Put in by mount.jsx on a computer, before the app is
// drawn, so it is first in line.
let quiet = false;
export function guardKeys() {
  ['keydown', 'keyup', 'keypress'].forEach((t) => window.addEventListener(t, (e) => {
    if (!quiet) return;
    e.stopImmediatePropagation();
    // A digit typed anywhere on the lock goes in the box, a click beside it or not.
    if (t === 'keydown' && /^\d$/.test(e.key) && e.target?.tagName !== 'INPUT') document.querySelector('.nxlk-pin')?.focus({ preventScroll: true });
    if (t === 'keydown' && e.key === 'Escape') window.dispatchEvent(new CustomEvent('nexus:lock-escape'));
  }, true));
}

/** The page is out of reach while this is up: not drawn, not clickable, not in
 *  the Tab order, and the browser tab does not say what is open behind it. */
function useSealedPage(up) {
  // Read while drawing: in the effect it would already be our own field.
  const typed = useRef(null);
  if (!up) typed.current = null; else if (!typed.current) typed.current = document.activeElement || document.body;
  useLayoutEffect(() => {
    if (!up) return undefined;
    const html = document.documentElement;
    const mine = document.getElementById('nx-screen-lock');
    const shut = new Set();
    const was = typed.current;
    // Marked as the lock's doing: a popup under it is still open, its work still
    // unsaved (lib/dialogGuard.js isShut).
    const seal = () => [...document.body.children].forEach((el) => { if (el !== mine && !el.inert) { el.inert = true; el.dataset.nxlk = ''; shut.add(el); } });
    let title = document.title;
    const hush = () => { if (document.title !== 'Nexus') { title = document.title; document.title = 'Nexus'; } };
    quiet = true;
    const [x, y] = [window.scrollX, window.scrollY];
    html.style.setProperty('--nxlk-gap', `${Math.max(0, window.innerWidth - html.clientWidth)}px`);
    html.classList.add('nxlk-up');
    seal(); hush();
    const late = new MutationObserver(seal);
    late.observe(document.body, { childList: true });
    const renamed = new MutationObserver(hush);
    renamed.observe(document.head, { childList: true, subtree: true, characterData: true });
    const t = setTimeout(() => html.classList.add('nxlk-on'), 380);      // after the fade: it never flashes blank
    return () => {
      clearTimeout(t); late.disconnect(); renamed.disconnect();
      html.classList.remove('nxlk-on', 'nxlk-up');
      html.style.removeProperty('--nxlk-gap');
      if (window.scrollY !== y) window.scrollTo(x, y);
      shut.forEach((el) => { el.inert = false; delete el.dataset.nxlk; });
      if (was && was !== document.body && was.isConnected) was.focus?.({ preventScroll: true });     // typing goes on where it was
      document.title = title;
      quiet = false;
    };
  }, [up]);
}

/** The page comes back: you are pulled in through the ring (screenLock.css).
 *  A browser without view transitions simply shows it. */
async function pullIn(ring, leave) {
  const html = document.documentElement;
  if (!document.startViewTransition || prefersReducedMotion() || document.visibilityState === 'hidden') { leave(); return; }
  const b = ring?.getBoundingClientRect();
  html.style.setProperty('--nxlk-x', `${b ? b.left + b.width / 2 : window.innerWidth / 2}px`);
  html.style.setProperty('--nxlk-y', `${b ? b.top + b.height / 2 : window.innerHeight / 2}px`);
  html.classList.add('nxlk-pull');
  let left = false;
  const go = () => { if (!left) { left = true; flushSync(leave); } };
  const late = setTimeout(go, 1200);           // the browser never called back: the page still comes
  try {
    const t = document.startViewTransition(go);
    t.ready?.catch(() => {});                  // skipped (the tab was hidden): not an error to report
    await t.finished;
  } catch { /* the page is there either way */ } finally {
    clearTimeout(late);
    go();
    html.classList.remove('nxlk-pull');
    html.style.removeProperty('--nxlk-x'); html.style.removeProperty('--nxlk-y');
  }
}

function Ring({ digits, filled, me, innerRef }) {
  const photo = rememberedPhoto(me?.email);
  const [broken, setBroken] = useState(false);
  const initials = (me?.name || me?.email || '').split(/[\s.@]+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const n = digits;
  return (
    <div className="nxlk-halo" ref={innerRef}>
      <svg viewBox="0 0 184 184" aria-hidden="true" style={{ '--arc': 360 / n - 6.4, '--shut': 360 / n + 2 }}>
        {COLORS[n].map((c, i) => <circle key={`t${n}${i}`} className="nxlk-track" pathLength="360" cx="92" cy="92" r="86" style={{ transform: `rotate(${(i * 360) / n - 86.8}deg)` }} />)}
        {COLORS[n].map((c, i) => <circle key={`s${n}${i}`} className={`nxlk-seg${i < filled ? ' on' : ''}`} pathLength="360" cx="92" cy="92" r="86" style={{ '--c': c, transform: `rotate(${(i * 360) / n - 86.8}deg)` }} />)}
        <path className="nxlk-tick" pathLength="1" d="M64 95 84 115 122 74" />
      </svg>
      <div className="nxlk-face" aria-hidden="true">{photo && !broken ? <img src={photo} alt="" onError={() => setBroken(true)} /> : <span>{initials}</span>}</div>
    </div>
  );
}

function Clock({ server }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(t); }, []);
  const [time, half] = formatTime(now).split(/\s/);
  const c = server?.clock;
  const since = c?.at ? Math.max(0, Math.floor((now - new Date(c.at)) / 60_000)) : 0;
  const words = c && { in: ['Clocked In', hm(c.minutes + since)], break: ['On Break', hm(c.minutes + since)], out: ['Clocked Out', ''] }[c.state];
  const n = server?.waiting || 0;
  return (
    <div className="nxlk-clock">
      <span className="nxlk-time">{time}<small>{half}</small></span>
      <span className="nxlk-date">{`${DAYS[now.getDay()]}, ${MONTHS[now.getMonth()]} ${now.getDate()}`}</span>
      <p className="nxlk-now">
        {words && <span><i className={c.state} aria-hidden="true" /><b>{words[0]}</b>{words[1]}</span>}
        {n > 0 && <span>{`${n} new notification${n === 1 ? '' : 's'}`}</span>}
      </p>
    </div>
  );
}

const Microsoft = () => (
  <svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true"><path fill="#F35325" d="M0 0h10v10H0z" /><path fill="#81BC06" d="M11 0h10v10H11z" /><path fill="#05A6F0" d="M0 11h10v10H0z" /><path fill="#FFBA08" d="M11 11h10v10H11z" /></svg>
);

/** The same place in the app after signing in. From a locked screen Microsoft
 *  asks for the password again (backend/routers/auth_bff.py). */
function signInAgain(guest) {
  if (guest) { bffLogout(); return; }
  let hint = '';
  try { hint = localStorage.getItem('nexus:lastEmail') || ''; } catch { /* storage blocked */ }
  window.location.href = `/api/auth/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}${hint ? `&hint=${encodeURIComponent(hint)}` : ''}`;
}

/** The one screen all six views are drawn on. */
function Stage({ cls, me, digits, filled, title, say, children, ways, clock, ringRef, label }) {
  const [boot] = useState(() => !document.getElementById('root')?.childElementCount);
  return (
    <div className={`nxlk${boot ? ' is-boot' : ''} ${cls}`} role="dialog" aria-modal="true" aria-label={label} data-nx-noguard>
      <div className="nxlk-brand"><i><img src="/brand/nexus-n.png" alt="" /></i>Nexus</div>
      <div className="nxlk-me">
        <Ring digits={digits} filled={filled} me={me} innerRef={ringRef} />
        <div className="nxlk-words"><h1>{title}</h1><p className="nxlk-say" role="status">{say}</p>{children}</div>
      </div>
      {clock}
      <div className="nxlk-ways">{ways}</div>
    </div>
  );
}

function Digits({ n, value, onChange, placeholder, label, disabled, code = false }) {
  const box = useRef(null);
  useEffect(() => {
    const el = box.current;
    el?.focus({ preventScroll: true });
    // Back on the tab, or a click beside it: typing goes in the box again.
    const back = () => setTimeout(() => { if (document.activeElement === document.body || !document.activeElement) el?.focus({ preventScroll: true }); }, 0);
    window.addEventListener('focus', back);
    document.addEventListener('pointerup', back, true);
    return () => { window.removeEventListener('focus', back); document.removeEventListener('pointerup', back, true); };
  }, [placeholder]);
  return (
    <input ref={box} className={`nxlk-pin${code ? '' : ' is-dots'}`} type={code || DOTS ? 'text' : 'password'} inputMode="numeric" autoComplete={code ? 'one-time-code' : 'off'} data-1p-ignore data-lpignore="true" data-bwignore
      name={code ? 'nx-code' : 'nx-screen-digits'} maxLength={n} value={value} readOnly={disabled} placeholder={placeholder} aria-label={label}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, n))} />
  );
}

function Locked({ me, server, why }) {
  const [pin, setPin] = useState('');
  const [cls, setCls] = useState('');
  const [say, setSay] = useState('');
  const [lost, setLost] = useState(false);
  const ring = useRef(null);
  const first = (me?.name || '').split(' ')[0];
  const out = lost || (server?.locked && server.triesLeft === 0) || cls === 'is-out';
  const resting = why === 'away' ? `Locked after ${length(server?.minutes || 60)} away`
    : server?.lockedAt ? `Locked at ${formatTime(server.lockedAt)}` : 'Nexus is locked';

  async function submit(v) {
    setCls('is-checking');
    try { await tryPin(v); } catch (e) {
      const code = e?.detail?.code;
      if (code === 'screen_lock_out') { setPin(''); setCls('is-out'); return; }
      const left = e?.detail?.triesLeft;
      setSay(code === 'screen_pin_wrong' ? `That PIN didn't match. ${left} ${left === 1 ? 'try' : 'tries'} left.` : e?.status === 429 ? 'Too many tries at once. Wait a moment.' : NO_SIGNAL);
      setCls('is-wrong');
      await sleep(900);
      setPin(''); setCls('');
      return;
    }
    setCls('is-ok');
    await sleep(prefersReducedMotion() ? 0 : LAND_MS);
    await pullIn(ring.current, openUp);
  }
  const type = (v) => { if (cls) return; setSay(''); setPin(v); if (v.length === PIN_DIGITS) submit(v); };
  const guest = !!server?.guest;
  return (
    <Stage cls={out ? 'is-out' : cls} label="Nexus is locked" me={me} digits={PIN_DIGITS} filled={pin.length} ringRef={ring}
      title={me?.name || 'Nexus Is Locked'}
      say={lost ? (guest ? 'Sign in with a code, then pick a new PIN.' : 'Sign in with Microsoft, then pick a new PIN.') : out ? `Too many tries. ${first || 'This person'} has been alerted.` : say || resting}
      clock={<Clock server={server} />}
      ways={cls === 'is-ok' ? null : <>{!out && <button type="button" onClick={() => setLost(true)}>Forgot PIN</button>}{lost && server?.triesLeft !== 0 && <button type="button" onClick={() => setLost(false)}>Back to PIN</button>}<button type="button" onClick={bffLogout}>Sign Out</button></>}>
      {out ? <button type="button" className="nxlk-go" autoFocus onClick={() => signInAgain(guest)}>{guest ? 'Sign In Again' : <><Microsoft />Sign In With Microsoft</>}</button>
        : <Digits n={PIN_DIGITS} value={pin} onChange={type} disabled={!!cls} placeholder="Enter your PIN" label="Your 4-digit Nexus PIN" />}
    </Stage>
  );
}

function PinSetup({ me, server, why }) {
  const [changing] = useState(!!server?.pinSet);
  const [step, setStep] = useState(why === 'ask' ? 'intro' : 'start');
  const [value, setValue] = useState('');
  const [cls, setCls] = useState('');
  const [note, setNote] = useState('');
  const [first, setFirst] = useState('');
  const [sent, setSent] = useState(null);       // { challengeId, target, channel }
  const [tried, setTried] = useState('');       // the channel last asked for, sent or refused
  const [ways, setWays] = useState(null);       // where a code can go
  const [busy, setBusy] = useState(false);
  const ring = useRef(null);
  const begun = useRef(false);

  const go = (s) => { setValue(''); setCls(''); setNote(''); setStep(s); };
  const refuse = useCallback(async (words, next) => { setNote(words); setCls('is-wrong'); await sleep(1100); setValue(''); setCls(''); if (next) setStep(next); }, []);
  const sendTo = useCallback(async (channel) => {
    setBusy(true); setNote(''); setTried(channel);
    try { setSent(await api.screenPinCode(channel)); setValue(''); setStep('code'); } catch (e) {
      setStep('code');
      setNote(e?.status && e.message ? e.message : NO_SIGNAL);
    } finally { setBusy(false); }
  }, []);
  const begin = useCallback(async () => {
    setBusy(true); setNote('');
    try {
      const w = await api.screenPinTargets();
      setWays(w);
      if (!w.needed) setStep('pick'); else await sendTo(w.sms?.available ? 'sms' : 'email');
    } catch { setStep('start'); setNote(NO_SIGNAL); } finally { setBusy(false); }
  }, [sendTo]);
  useEffect(() => { if (step === 'start' && !begun.current) { begun.current = true; begin(); } }, [step, begin]);

  const leave = useCallback(() => pullIn(ring.current, closePinSetup), []);
  useEffect(() => {
    if (step === 'done') return undefined;      // it is set: the page is on its way
    const esc = () => leave();
    window.addEventListener('nexus:lock-escape', esc);
    return () => window.removeEventListener('nexus:lock-escape', esc);
  }, [leave, step]);

  async function submit(v) {
    if (step === 'code') {
      if (!sent) { refuse('Ask for a code first.'); return; }
      setCls('is-checking');
      try { await api.screenPinCheck(sent.challengeId, v); } catch (e) { refuse(e?.status ? e.message : NO_SIGNAL); return; }
      go('pick'); return;
    }
    if (step === 'pick') { if (tooEasy(v)) { refuse('Too easy to guess. Pick another.'); return; } setFirst(v); await sleep(160); go('again'); return; }
    if (v !== first) { refuse('Those did not match. Start again.', 'pick'); return; }
    setCls('is-checking');
    let next;
    try { next = await api.saveScreenPin(v); } catch (e) {
      if (e?.detail?.code === 'screen_pin_code_required') { begun.current = false; go('start'); return; }
      refuse(e?.status ? e.message : NO_SIGNAL, 'pick'); return;
    }
    setStep('done'); setCls('is-ok is-told');
    setLockServer(next);
    await sleep(1400);
    leave();
  }
  const n = step === 'code' ? CODE_DIGITS : PIN_DIGITS;
  const type = (v) => { if (cls || busy) return; if (note) setNote(''); setValue(v); if (v.length === n) submit(v); };
  const tries = server?.wrongTries || 0;
  const title = { intro: 'Set a PIN', start: changing ? 'Change Your PIN' : 'Set a PIN', code: "Check It's You", pick: changing ? 'Choose a New PIN' : 'Choose Your PIN', again: 'Type It Again', done: changing ? 'Your PIN Is Changed' : 'Your PIN Is Set' }[step];
  const plain = {
    intro: `Nexus will then lock after ${length(server?.minutes || 60)} away`,
    start: busy ? 'One moment' : '',
    code: sent ? `We ${sent.channel === 'sms' ? 'texted' : 'emailed'} a code to ${sent.target}` : '',
    pick: tries > 1 ? `${tries} wrong PINs were tried while you were away` : changing ? 'It replaces your old one on every computer' : 'Nexus starts locking once this is set',
    again: 'Just to be sure', done: 'It works on every computer you use',
  }[step];
  const other = tried === 'sms' ? 'email' : 'sms';
  const [filled, digits] = step === 'done' ? [PIN_DIGITS, PIN_DIGITS] : [value.length, n];
  return (
    <Stage cls={`is-setup ${cls}`} label={title} me={me} digits={digits} filled={filled} ringRef={ring} title={title} say={note || plain}
      ways={step === 'done' ? null : <button type="button" onClick={() => leave()}>{why === 'change' ? 'Cancel' : 'Not Now'}</button>}>
      {step === 'intro' && <button type="button" className="nxlk-go" autoFocus disabled={busy} onClick={() => { begun.current = true; begin(); }}>Set My PIN</button>}
      {step === 'start' && !busy && note && <button type="button" className="nxlk-go" onClick={begin}>Try Again</button>}
      {['code', 'pick', 'again', 'done'].includes(step) && <Digits n={n} code={step === 'code'} value={value} onChange={type} disabled={!!cls || busy} placeholder={{ code: '6-digit code', pick: '4 digits', again: 'Same 4 digits', done: ' ' }[step]} label={step === 'code' ? 'The 6-digit code we sent you' : 'Your 4-digit Nexus PIN'} />}
      {step === 'code' && (other === 'email' || ways?.sms?.available) && <button type="button" className="nxlk-quiet" disabled={busy} onClick={() => sendTo(other)}>{other === 'email' ? 'Email It Instead' : 'Text It Instead'}</button>}
    </Stage>
  );
}

export default function ScreenLock() {
  const { covered, setup, me, server, why } = useScreenLock();
  useSealedPage(covered || !!setup);
  if (covered) return <Locked me={me} server={server} why={why} />;
  if (setup) return <PinSetup key={setup} me={me} server={server} why={setup} />;
  return null;
}
