import { useState, useEffect, useCallback, useRef } from 'react';
import { FileSignature, CheckCircle, XCircle, AlertTriangle, Lock, Download, Clock, Mail, Phone } from 'lucide-react';
import { API_BASE } from '../api';
import { SigningDoc } from '../components/ESign';
import { SIGN_GREEN } from '../components/esign/signerColors';
// US date format everywhere in user-facing copy (CLAUDE.md) - the expiry read
// as 2026-09-25 to the signer.
import { formatDate } from '../lib/datetime';
import { useIsMobile } from '../lib/useIsMobile';
import { Spinner } from '../components/AsyncState';
import { prefersReducedMotion } from '../lib/motion';
import PublicIntake from './PublicIntake';
import { formatPhone } from '../lib/phone';

// ── Nexus Sign - public signing page, /sign/{token} ───────────────────────────
// Renders OUTSIDE the MSAL gate (external signers have no login); the URL token
// is the credential. Talks to /esign/public/* with plain fetch - never MSAL.
//
// The whole page is built for someone who has never seen Nexus: they get the
// sender's real identity before anything else, then consent, then a one-time
// code, and only then the document. That ordering is enforced by the server -
// the payload simply has no document URLs until both gates are cleared.

const legalLink = { color: 'inherit', textDecoration: 'underline', textUnderlineOffset: 2 };

async function pfetch(path, opts = {}) {
  const { code, ...rest } = opts;   // access code travels as a header, never a query param (logs/history leak)
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(code ? { 'X-Access-Code': code } : {}) },
    ...rest,
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).detail; } catch { /* non-json error */ }
    // A 422 on the sign POST carries {field, message} (federal forms) - the
    // sentence is the message and the whole object rides on err.detail.
    const msg = typeof detail === 'string' ? detail : detail?.message || '';
    const err = new Error(msg || `Error ${res.status}`);
    err.status = res.status;
    err.detail = detail;
    throw err;
  }
  return res.json();
}

export default function PublicSign({ token }) {
  const narrow = useIsMobile('(max-width: 720px)');
  const [payload, setPayload] = useState(null);
  const [error, setError] = useState('');
  // A failed ACTION is not an unopenable document. `error` replaces the whole
  // page ("Can't open this document"), which is right for a dead link and
  // wrong for a 400 off Finish - that one has to leave the signing screen
  // standing so the person can fix what it names and try again (Sagar,
  // Sep 22 2026).
  const [actionError, setActionError] = useState('');
  const unsavedDetails = useRef(false);
  const [fieldError, setFieldError] = useState(null);   // a 422 naming one field - shown under it
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');       // '' | 'signed' | 'signed-final' | 'declined'
  const [code, setCode] = useState('');       // access code (kept for sign/decline/download)
  const [codeInput, setCodeInput] = useState('');
  // Progress and Finish stand at the right of the title row, which stays at
  // the top of the window while the document scrolls under it.
  const [finishSlot, setFinishSlot] = useState(null);

  const load = (c = code) =>
    pfetch(`/esign/public/${token}`, { code: c })
      .then(p => { setPayload(p); if (!p.locked) setCode(c); return p; })
      .catch(e => setError(e.message === 'Error 404' || /not found/i.test(e.message)
        ? 'This signing link is invalid or no longer active.' : e.message));
  useEffect(() => { load(''); }, [token]);

  const post = (path, body) => pfetch(`/esign/public/${token}${path}`,
    { method: 'POST', body: JSON.stringify({ ...body, access_code: code }) });

  // Upload fields travel as multipart, so this cannot go through `post` - the
  // browser must set its own boundary, and pfetch's JSON header would break it.
  // Returning a signed paper copy. Multipart, like the upload fields, and on
  // success the payload reloads so the page shows the completed state rather
  // than the signing screen the person just stepped out of.
  const saveApi = useCallback(
    (field_values, opts) => pfetch(`/esign/public/${token}/progress`,
      { method: 'POST', body: JSON.stringify({ field_values, access_code: code }), ...opts }),
    [token, code]);

  // Green on the page itself, so its popups are green too.
  useEffect(() => {
    const root = document.documentElement.style;
    for (const [k, v] of Object.entries(SIGN_GREEN)) root.setProperty(k, v);
    return () => { for (const k of Object.keys(SIGN_GREEN)) root.removeProperty(k); };
  }, []);

  const historyApi = useCallback(
    () => pfetch(`/esign/public/${token}/history`, { code }),
    [token, code]);

  const paperApi = async (file) => {
    const fd = new FormData();
    fd.append('file', file);
    if (code) fd.append('access_code', code);
    const r = await fetch(`${API_BASE}/esign/public/${token}/paper`, {
      method: 'POST', body: fd, headers: code ? { 'X-Access-Code': code } : {},
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      throw new Error(d.detail || `Error ${r.status}`);
    }
    const out = await r.json();
    setDone(out.status === 'completed' ? 'signed-final' : 'signed');
    return out;
  };

  // The retention copy, fetched rather than linked: the access code rides in a
  // header (never a query string), and the bytes come back as a blob the page
  // can hand to a download or to the print dialog. The old plain <a href> went
  // to whatever the server put in copyUrl, which can be relative - and a
  // relative link resolves against the SPA origin, so Cloudflare answered with
  // index.html and the signer saved a blank .htm (Sagar, Sep 22 2026).
  const copyApi = useCallback(async () => {
    const r = await fetch(`${API_BASE}/esign/public/${token}/copy`,
      { headers: code ? { 'X-Access-Code': code } : {} });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      throw new Error(d.detail || `Error ${r.status}`);
    }
    return r.blob();
  }, [token, code]);

  async function downloadCopy() {
    setBusy(true);
    setActionError('');
    try {
      const url = URL.createObjectURL(await copyApi());
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(payload?.title || 'document').replace(/[^\w .-]/g, '')}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { setActionError(e.message); }
    setBusy(false);
  }

  const uploadApi = async (fieldId, file) => {
    const fd = new FormData();
    fd.append('field_id', fieldId);
    fd.append('file', file);
    if (code) fd.append('access_code', code);
    const r = await fetch(`${API_BASE}/esign/public/${token}/upload`, {
      method: 'POST', body: fd, headers: code ? { 'X-Access-Code': code } : {},
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      if (r.status === 403) load();   // timed out - the code step comes back
      throw new Error(d.detail || `Error ${r.status}`);
    }
    return r.json();
  };

  // The two gates. Each resolves, then the page reloads the payload and the
  // server decides what comes next - the client never advances itself.
  const gateApi = {
    consent:    ()        => post('/consent', { agreed: true }),
    otpRequest: (channel) => post('/otp/request', { channel }),
    otpVerify:  (c)       => post('/otp/verify', { code: c }),
  };

  async function submit(data) {
    // A corrected detail that was never saved would sign the old one.
    if (unsavedDetails.current) { setActionError('You changed your details on the Employee Details page. Click Save My Details there first, or reload this page to keep the old answers.'); return; }
    setBusy(true);
    setActionError('');
    setFieldError(null);
    try {
      const r = await post('/sign', data);
      setDone(r.status === 'completed' ? 'signed-final' : 'signed');
    } catch (e) {
      const d = e?.detail;
      if (d && typeof d === 'object' && !Array.isArray(d) && d.field) setFieldError({ field: d.field, message: d.message || e.message });
      else if (e.status === 403 && (await load())?.gate) { /* the session timed out: the code step comes back, nothing typed is lost */ }
      else setActionError(e.message);
    }
    setBusy(false);
  }
  // Approver / certified delivery: they do not sign, they act. Same endpoint
  // family, same advancement of the envelope.
  async function act(data) {
    setBusy(true);
    setActionError('');
    try {
      const r = await post('/act', data);
      setDone(r.status === 'completed' ? 'signed-final' : 'signed');
    } catch (e) { if (!(e.status === 403 && (await load())?.gate)) setActionError(e.message); }
    setBusy(false);
  }
  async function decline(reason) {
    setBusy(true);
    setActionError('');
    try { await post('/decline', { reason }); setDone('declined'); }
    catch (e) { setActionError(e.message); }
    setBusy(false);
  }
  async function download() {
    setBusy(true);
    setActionError('');
    try {
      const r = await pfetch(`/esign/public/${token}/download`, { code });
      window.open(r.url, '_blank', 'noopener');
    } catch (e) { setActionError(e.message); }
    setBusy(false);
  }

  // Wide by default (review section 6.2): a letter page at a readable zoom does
  // not fit in 780px, and the gates are centered within this by their own
  // max-width rather than by squeezing the shell.
  const shell = (children, width = 1140) => (
    // Phones give the document every pixel there is: the old 16px page gutter
    // plus 26px of card padding cost ~84px of a 390px screen, so the page
    // itself rendered small with white space either side (Sagar, Sep 22 2026).
    // A phone is edge to edge (Neil, 12/10/2026, after DocuSign's phone page):
    // no gray margin and no card around the card - the page is the screen.
    <div style={{ minHeight: '100dvh', background: narrow ? 'var(--card, #fff)' : 'var(--bg, #f3f4f6)', fontFamily: 'Inter,sans-serif',
      padding: narrow ? 0 : '28px 16px' }}>
      <div style={{ maxWidth: width, margin: '0 auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: narrow ? 0 : 18, padding: narrow ? 'calc(12px + env(safe-area-inset-top, 0px)) 14px 10px' : 0 }}>
          <div style={{ width: 36, height: 36, borderRadius: 10, background: '#14532d', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 15 }}>G</div>
          <div>
            <div style={{ fontWeight: 800, fontSize: 15, color: 'var(--ink, #111827)' }}>Nexus Sign</div>
            <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)' }}>Secure electronic signature</div>
          </div>
        </div>
        <div style={narrow ? { background: 'var(--card, #fff)', padding: '0 8px 16px' } : { background: 'var(--card, #fff)', border: '1px solid var(--line, #e5e7eb)', borderRadius: 16,
          padding: '24px 26px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
          {children}
        </div>
        {/* The legal strip DocuSign carries bottom-left and the review asked
            for by name: powered-by, terms, privacy, copyright. An external
            signer has no other route to these - there is no Nexus shell here. */}
        <footer style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--line, #e5e7eb)', ...(narrow ? { margin: '0 14px', paddingBottom: 'env(safe-area-inset-bottom, 0px)' } : {}),
          display: 'flex', flexWrap: 'wrap', gap: '6px 16px', alignItems: 'center',
          justifyContent: 'space-between', fontSize: 12, color: 'var(--muted, #9ca3af)' }}>
          <span style={{ fontWeight: 600 }}>Powered by Nexus Sign</span>
          <span style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px' }}>
            <a href="/terms" target="_blank" rel="noreferrer" style={legalLink}>Terms of Use</a>
            <a href="/privacy" target="_blank" rel="noreferrer" style={legalLink}>Privacy Policy</a>
            <span>&copy; {new Date().getFullYear()} Greens Global</span>
          </span>
        </footer>
        <p style={{ textAlign: 'center', fontSize: 11, color: 'var(--muted, #9ca3af)', marginTop: 10 }}>
          Your signature is captured with a tamper-evident audit trail.
        </p>
      </div>
    </div>
  );

  // Who asked - shown above the document, because an external signer is being
  // asked to trust a domain they have never seen. Same details as the email, so
  // the two can be checked against each other.
  const senderCard = (s) => !s ? null : (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center', justifyContent: 'space-between',
      border: '1px solid var(--line, #e5e7eb)', background: 'var(--mist, #f6f7f9)', borderRadius: 12, padding: '12px 16px', marginBottom: 16 }}>
      <div style={{ minWidth: 200, display: 'flex', alignItems: 'center', gap: 12 }}>
        {/* Their face (Neil, 12/18/2026): the person the signer already met, so the page is trusted. */}
        {s.photo && <img src={s.photo} alt={s.name} width={44} height={44} data-sender-photo=""
          onError={e => { e.currentTarget.style.display = 'none'; }}
          style={{ width: 44, height: 44, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />}
        <div>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted, #6b7280)' }}>Sent By</div>
          <div style={{ fontSize: 14, fontWeight: 700, marginTop: 3 }}>{s.name}</div>
          {(s.title || s.entity) && (
            <div style={{ fontSize: 12, color: 'var(--muted, #6b7280)' }}>
              {[s.title, s.entity].filter(Boolean).join(' · ')}
            </div>
          )}
        </div>
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13 }}>
        {s.email && (
          <a href={`mailto:${s.email}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: '#15803d', textDecoration: 'none', fontWeight: 600 }}>
            <Mail size={13} /> {s.email}
          </a>
        )}
        {s.phone && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--muted, #6b7280)' }}>
            <Phone size={13} /> {formatPhone(s.phone)}
          </span>
        )}
      </div>
    </div>
  );

  if (error) return shell(
    <div style={{ textAlign: 'center', padding: '30px 10px' }}>
      <AlertTriangle size={34} style={{ color: 'hsl(30,80%,48%)', marginBottom: 12 }} />
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>Can't open this document</h2>
      <p style={{ fontSize: 13, color: 'var(--muted, #6b7280)', margin: 0 }}>{error}</p>
    </div>, 620);

  // Completion. The three outcomes are deliberately distinct (review section
  // 13): this signer is done, others are still outstanding, or the document is
  // fully executed. None of them is allowed to read "Pending".
  if (done) return shell(
    <div style={{ textAlign: 'center', padding: '30px 10px' }}>
      {done === 'declined'
        ? <XCircle size={40} style={{ color: 'hsl(350,65%,48%)', marginBottom: 12 }} />
        : <CheckCircle size={44} style={{ color: 'hsl(142,60%,35%)', marginBottom: 12,
          // A crisp arrival, no bounce (motion pass, 11/03/2026): --dur-md on --ease-out.
          animation: prefersReducedMotion() ? 'none' : 'nexus-sign-done 220ms cubic-bezier(.16,1,.3,1)' }} />}
      <style>{'@keyframes nexus-sign-done{from{transform:scale(.86);opacity:0}}'}</style>
      <h2 style={{ fontSize: 18, margin: '0 0 8px', fontWeight: 800 }}>
        {done === 'declined' ? 'Declined'
          : done === 'signed-final' ? 'Fully Executed'
            : 'Signed'}
      </h2>
      <p style={{ fontSize: 13, color: 'var(--muted, #6b7280)', margin: '0 auto', maxWidth: 440, lineHeight: 1.6 }}>
        {done === 'declined'
          ? 'The sender has been notified and will be in touch about signing on paper.'
          : done === 'signed-final'
            ? 'Every required signer has signed. Keep a copy for your records - it includes the signing certificate.'
            : 'Thank you. The remaining signers have been notified, and you will be emailed the fully executed copy once everyone has signed.'}
      </p>
      {done === 'signed-final' && (
        <button onClick={download} disabled={busy}
          style={{ marginTop: 18, display: 'inline-flex', alignItems: 'center', gap: 8, background: '#15803d', color: '#fff', border: 'none', borderRadius: 9, padding: '12px 26px', fontSize: 14, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
          <Download size={15} /> Download Signed Copy
        </button>
      )}
      {done === 'signed' && (
        <div style={{ marginTop: 18, display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--muted, #6b7280)' }}>
          <Clock size={14} /> Waiting for the other signers
        </div>
      )}
    </div>, 620);

  if (!payload) return shell(
    <div style={{ textAlign: 'center', padding: '40px 10px', color: 'var(--muted, #6b7280)' }}>
      <Spinner size="section" />
    </div>, 620);

  // Access-code gate - the sender shared a code with this signer out-of-band.
  // This sits BEFORE consent because it is a property of the link itself, not
  // a step of the signing experience.
  if (payload.locked) return shell(
    <form onSubmit={e => { e.preventDefault(); if (codeInput.trim()) load(codeInput.trim()); }}
      style={{ textAlign: 'center', padding: '26px 10px' }}>
      <Lock size={32} style={{ color: '#14532d', marginBottom: 12 }} />
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>{payload.title}</h2>
      <p style={{ fontSize: 13, color: 'var(--muted, #6b7280)', margin: '0 0 4px' }}>
        This document is protected - enter the access code the sender shared with you.
      </p>
      {payload.wrongCode && (
        <p style={{ fontSize: 13, color: 'hsl(350,65%,48%)', margin: '6px 0 0', fontWeight: 600 }}>
          That code wasn't right - try again.
        </p>
      )}
      <input autoFocus value={codeInput} onChange={e => setCodeInput(e.target.value)} placeholder="Access code"
        style={{ marginTop: 16, width: 240, textAlign: 'center', fontSize: 15, padding: '10px 14px', borderRadius: 9, border: '1.5px solid var(--line, #d1d5db)', fontFamily: 'Inter,sans-serif' }} />
      <div>
        <button type="submit" disabled={!codeInput.trim()}
          style={{ marginTop: 14, display: 'inline-flex', alignItems: 'center', gap: 8, background: '#15803d', color: '#fff', border: 'none', borderRadius: 9, padding: '10px 26px', fontSize: 14, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter,sans-serif', opacity: codeInput.trim() ? 1 : 0.55 }}>
          Unlock
        </button>
      </div>
    </form>, 620);

  const gated = !!payload.gate;
  const signing = payload.myTurn && !gated;
  // Who sent it and the envelope's details. A phone that is signing keeps
  // the screen for the document: these move into the bar's "..." sheet
  // (About This Document); everywhere else they stand above it as before.
  const details = (
    <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 16px', margin: '10px 0 0',
      fontSize: 12, color: 'var(--muted, #6b7280)' }}>
      <dt style={{ fontWeight: 600 }}>Envelope ID</dt>
      <dd style={{ margin: 0, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', overflowWrap: 'anywhere' }}>{payload.requestId}</dd>
      <dt style={{ fontWeight: 600 }}>Recipient ID</dt>
      <dd style={{ margin: 0, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', overflowWrap: 'anywhere' }}>{payload.partyId}</dd>
      <dt style={{ fontWeight: 600 }}>Signing as</dt>
      <dd style={{ margin: 0 }}>{payload.myName}</dd>
      {payload.expiresOn && (<>
        <dt style={{ fontWeight: 600 }}>Expires</dt>
        <dd style={{ margin: 0 }}>{formatDate(payload.expiresOn)}</dd>
      </>)}
    </dl>
  );
  const snd = payload.sender;
  const senderLines = !snd ? null : (
    <div data-sender-lines style={{ fontSize: 13, lineHeight: 1.5 }}>
      <div>{snd.photo && <img src={snd.photo} alt="" width={22} height={22} onError={e => { e.currentTarget.style.display = 'none'; }}
        style={{ width: 22, height: 22, borderRadius: '50%', objectFit: 'cover', verticalAlign: 'middle', marginRight: 6 }} />}<span style={{ color: 'var(--muted, #6b7280)' }}>From </span><b>{snd.name}</b>{(snd.title || snd.entity) ? <span style={{ color: 'var(--muted, #6b7280)' }}>{', ' + [snd.title, snd.entity].filter(Boolean).join(', ')}</span> : null}</div>
      {(snd.email || snd.phone) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 14px' }}>
          {snd.email && <a href={`mailto:${snd.email}`} style={{ color: '#15803d', textDecoration: 'none', fontWeight: 600, overflowWrap: 'anywhere' }}>{snd.email}</a>}
          {snd.phone && <span style={{ color: 'var(--muted, #6b7280)' }}>{formatPhone(snd.phone)}</span>}
        </div>
      )}
    </div>
  );
  const phoneSigning = narrow && signing;

  return shell(
    <>
      <div data-title-row style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '0 0 16px',
        ...(phoneSigning ? {
          // Nexus Green, the phone header's color (DESIGN.md, 12/04/2026):
          // the one bar a signer needs - the title, what is left, and Next.
          position: 'sticky', top: 0, zIndex: 26, color: '#fff',
          background: 'linear-gradient(100deg, var(--wk-hero-dark, #145d2e) 0%, var(--wk-hero, #1f7a40) 50%, var(--wk-hero-light, #2c9653) 100%)',
          margin: '0 -8px 0', padding: '10px 10px 10px 14px', minHeight: 60,
        } : signing ? {
          position: 'sticky', top: 0, zIndex: 26, background: 'var(--card, #fff)',
          margin: narrow ? '-14px -10px 16px' : '-24px -26px 16px',
          padding: narrow ? 'calc(10px + env(safe-area-inset-top, 0px)) 10px 10px' : '14px 26px',
          borderBottom: '1px solid var(--line, #e5e7eb)', borderRadius: '16px 16px 0 0',
        } : {}) }}>
        {!phoneSigning && <FileSignature size={19} style={{ color: '#14532d', flexShrink: 0 }} />}
        <h1 style={{ fontSize: phoneSigning ? 15 : 18, fontWeight: 800, margin: 0, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: narrow && payload.myTurn ? 'nowrap' : undefined,
          ...(phoneSigning ? { color: '#fff', lineHeight: 1.3 } : {}) }}>{payload.title}</h1>
        <div ref={setFinishSlot} data-finish-slot data-tone={phoneSigning ? 'green' : undefined} style={{ flexShrink: 0 }} />
        {payload.status === 'completed' && (
          <button onClick={download} disabled={busy}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 7, background: '#15803d', color: '#fff', border: 'none', borderRadius: 8, padding: '9px 18px', fontSize: 13, fontWeight: 700, cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
            <Download size={13} /> Download Signed Copy
          </button>
        )}
      </div>
      {narrow ? (!phoneSigning && senderLines && <div style={{ margin: '-6px 0 10px' }}>{senderLines}</div>) : senderCard(payload.sender)}
      {/* A packet sent before the Employee Details page existed has no form of its own to correct. */}
      {payload.canEditDetails && !gated && payload.myTurn && !(payload.documents || []).some(d => d.details) && (
        <div style={{ margin: phoneSigning ? '10px 2px' : '-6px 0 12px' }}>
          <a href={`/intake/${encodeURIComponent(token)}?edit=1`} style={{ fontSize: 13, fontWeight: 600, color: 'var(--dk-green-ink, #15803d)' }}>Edit My Details</a>
        </div>
      )}
      {!phoneSigning && (
        <details style={{ margin: '0 0 12px' }}>
          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--muted, #6b7280)', fontWeight: 600 }}>
            Details
          </summary>
          {/* The identifiers a signer (or their lawyer) quotes when asking about
              this exact request. Shown, not hidden, because the envelope ID is
              also stamped on every page of the finished PDF. */}
          {details}
        </details>
      )}
      {/* UETA section 8: the right to keep a copy while deciding is never
          gated on consent or on the code, so it is offered on the gates too. */}
      {gated && payload.copyUrl && (
        <p style={{ textAlign: 'center', margin: '0 0 8px' }}>
          <button onClick={downloadCopy} disabled={busy}
            style={{ background: 'none', border: 0, cursor: 'pointer', fontFamily: 'Inter,sans-serif',
              color: 'var(--muted, #6b7280)', fontSize: 13, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Download size={13} /> Download a copy to read or print
          </button>
        </p>
      )}
      {/* Pinned, not inline: Finish sits at the foot of a long document, and a
          banner scrolled far above it would be a silent failure. */}
      {actionError && (
        <div role="alert" style={{ position: 'fixed', left: '50%', transform: 'translateX(-50%)', bottom: 86, zIndex: 60,
          width: 'min(520px, calc(100vw - 24px))', display: 'flex', alignItems: 'flex-start', gap: 10,
          background: '#fef2f2', border: '1px solid hsl(350,70%,82%)', color: 'hsl(350,62%,32%)',
          borderRadius: 10, padding: '11px 13px', fontSize: 13, lineHeight: 1.5,
          boxShadow: '0 10px 26px rgba(0,0,0,0.16)' }}>
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <span style={{ flex: 1 }}>{actionError}</span>
          <button type="button" onClick={() => setActionError('')} aria-label="Dismiss"
            style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer', color: 'inherit',
              fontSize: 15, fontWeight: 700, lineHeight: 1 }}>
            &times;
          </button>
        </div>
      )}
      <SigningDoc payload={payload} busy={busy} onSubmit={submit} onAct={act} onDecline={decline}
        gateApi={gateApi} onCleared={() => load()} uploadApi={uploadApi} paperApi={paperApi}
        historyApi={historyApi} saveApi={saveApi} copyApi={copyApi} fieldError={fieldError} finishSlot={finishSlot}
        detailsForm={payload.canEditDetails && payload.myTurn ? <PublicIntake token={token} edit inPacket onChanged={on => { unsavedDetails.current = on; }} /> : null}
        about={phoneSigning ? <>{senderLines}{details}</> : null} />
    </>,
    gated ? 760 : 1140);
}
