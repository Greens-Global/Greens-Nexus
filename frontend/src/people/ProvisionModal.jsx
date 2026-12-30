// People: making the Microsoft 365 account (Provision).
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect } from 'react';
import { X, CheckCircle } from 'lucide-react';
import { api } from '../api';
import { Spinner } from '../components/AsyncState';
import { FL, fullName } from './recordBits';

// ── Provisioning modal (Phase 4) ──────────────────────────────────────────────
const STEP_LABEL = {
  m365_user: 'Microsoft 365 account', m365_license: 'License + mailbox',
  m365_manager: 'Reporting line in Entra', m365_team: 'Microsoft Teams', asana: 'Asana', ignite: 'Ignite',
  password_email: 'Temporary password email', welcome_email: 'Account email',
};
const STEP_COLOR = { ok: '--color-green', failed: '--color-red', manual: '--color-orange', skipped: null, pending: null };

// "Mary Ann O'Neil" at greensstorage.com -> maryann.oneil@greensstorage.com
export function workEmailFor(e, domain) {
  const part = s => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const name = [part(e.firstName), part(e.lastName)].filter(Boolean).join('.');
  return name ? `${name}@${domain}` : '';
}

export function ProvisionModal({ employee: e, onClose, onDone, onLink, toastErr }) {
  // first.last@ the company's own work email domain (Settings > Companies), until HR types another.
  const [typed, setTyped] = useState(e.workEmail || null);
  const [domain, setDomain] = useState(null);         // null = still reading; '' = the company has none set
  const email = typed ?? (domain ? workEmailFor(e, domain) : '');
  useEffect(() => {
    let live = true;
    api.getEntities().then(rows => { if (live) setDomain((rows || []).find(r => r.id === e.company)?.workEmailDomain || ''); })
      .catch(() => { if (live) setDomain(''); });
    return () => { live = false; };
  }, [e.company]);
  const [skus, setSkus] = useState(null);
  const [picked, setPicked] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  // The address typed already has an account (the server's 409): said under
  // the field with the way out, never as a failed run (Neil, 12/28/2026).
  const [taken, setTaken] = useState(null);   // { email, words }
  useEffect(() => {
    api.getProvisionSkus().then(rows => {
      setSkus(rows);
      // Pre-tick the standard new-hire license (Business Basic) when in stock
      setPicked(new Set(rows.filter(s => s.isDefault && s.available > 0).map(s => s.skuId)));
    }).catch(err => { setSkus([]); toastErr(err?.message || 'Could not load licenses.'); });
  }, [toastErr]);

  const togglePick = id => setPicked(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });

  async function run() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.provisionEmployee(e.id, { work_email: email.trim(), license_sku_ids: [...picked] });
      setResult(res);
      onDone(res.employee);
    } catch (err) {
      if (err?.status === 409) setTaken({ email: email.trim().toLowerCase(), words: err.message });
      else toastErr(err?.message || 'Provisioning failed.');
    }
    setBusy(false);
  }
  // Link is offered for the person's own address: the one on their record, or
  // the one typed when the record has none yet.
  const canLinkTaken = !!taken && !!onLink && (!e.workEmail || e.workEmail.trim().toLowerCase() === taken.email);
  async function linkTaken() {
    if (busy) return;
    setBusy(true);
    const linked = await onLink(taken.email);
    setBusy(false);
    if (linked) onClose();
  }

  return (
    // Once the run is done the temporary password is on screen, shown only
    // once: a click outside no longer closes it - Done does (People review, 12/29/2026).
    <div data-prov-popup="" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1250, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
      onClick={ev => ev.target === ev.currentTarget && !busy && !result && onClose()}>
      <div style={{ background: 'var(--card)', borderRadius: 16, width: 'max(min(100%, 560px), 72vw)', maxWidth: '100%', minHeight: 'min(60vh, 90dvh)', maxHeight: '90dvh', display: 'flex', flexDirection: 'column', boxShadow: 'var(--shadow-lg)' }}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', flexShrink: 0 }}>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, flex: 1 }}>Provision - {fullName(e)}</h3>
          <button aria-label="Close" onClick={onClose} disabled={busy} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ overflowY: 'auto', flex: 1, padding: '18px 24px', display: 'flex', flexDirection: 'column' }}>
          {!result ? (<>
            <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 16px', lineHeight: 1.55 }}>
              Creates the Microsoft 365 account, assigns the license - which is what creates the Outlook mailbox - and
              sets the Entra reporting line. Their personal address gets the temporary password, then how to sign in,
              in two separate emails. Ignite stays a manual checklist item for now.
            </p>
            <label style={FL} htmlFor="prov-email">WORK EMAIL (becomes their sign-in) *</label>
            <input id="prov-email" className="form-input" style={{ width: '100%' }} value={email} onChange={ev => { setTyped(ev.target.value); setTaken(null); }} placeholder="first.last@company.com" />
            {taken ? (
              <div role="alert" data-prov-taken="" style={{ fontSize: 13, color: 'hsl(var(--color-red))', margin: '6px 0 14px', lineHeight: 1.5 }}>
                {canLinkTaken
                  ? `${taken.email} already has a Microsoft 365 account, so there is nothing to create. `
                  : `${taken.email} already has a Microsoft 365 account. Type a different address for ${e.firstName || 'them'}. `}
                {canLinkTaken && (
                  <div style={{ marginTop: 8 }}>
                    <button type="button" className="secondary-btn" onClick={linkTaken} disabled={busy} style={{ fontSize: 13, padding: '5px 12px' }}>Link Their Microsoft Account</button>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 14px' }}>
                {domain === '' && !e.workEmail ? 'Their company has no work email domain yet - type the full address, or set it once under Settings > Companies > Profile.' : 'Change it if someone already has this address.'}
              </div>
            )}
            <label style={FL}>LICENSES{picked.size > 0 ? ` (${picked.size} selected)` : ' - none selected: no mailbox'}</label>
            {skus === null ? <Spinner size={16} /> : (
              <div className="nx-fill" style={{ border: '1px solid var(--line)', borderRadius: 10, overflowY: 'auto' }}>
                {skus.map((s, i) => {
                  const out = s.available <= 0;
                  return (
                    <label key={s.skuId} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderTop: i > 0 ? '1px solid var(--line)' : 'none', cursor: out ? 'default' : 'pointer', opacity: out ? 0.5 : 1, userSelect: 'none' }}>
                      <input type="checkbox" disabled={out} checked={picked.has(s.skuId)} onChange={() => togglePick(s.skuId)}
                        style={{ cursor: out ? 'not-allowed' : 'pointer', accentColor: 'var(--pine)', flexShrink: 0 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>
                          {s.displayName || s.skuPartNumber}
                          {s.isDefault && <span style={{ marginLeft: 7, fontSize: 11, fontWeight: 800, letterSpacing: '.05em', background: 'hsla(var(--color-green),0.1)', color: 'hsl(var(--color-green))', borderRadius: 20, padding: '1px 7px' }}>STANDARD</span>}
                        </div>
                        <div style={{ fontSize: 11, color: out ? 'hsl(var(--color-red))' : 'var(--muted)' }}>
                          {out ? 'No licenses available' : `${s.available} of ${s.total} available`}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </>) : (<>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              {result.steps.map(s => (
                <div key={s.step} style={{ display: 'flex', alignItems: 'flex-start', gap: 9, fontSize: 13 }}>
                  <span style={{ width: 9, height: 9, borderRadius: '50%', marginTop: 4, flexShrink: 0, background: STEP_COLOR[s.status] ? `hsl(var(${STEP_COLOR[s.status]}))` : 'var(--line)' }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ fontWeight: 600 }}>{STEP_LABEL[s.step]}</span>
                    <span style={{ color: 'var(--muted)', marginLeft: 7, fontSize: 12 }}>
                      {s.status === 'manual' ? 'manual step' : s.status}{s.detail ? ` - ${s.detail}` : ''}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            {result.tempPassword && (
              <div style={{ marginTop: 16, background: 'hsla(var(--color-orange),0.08)', border: '1px solid hsla(var(--color-orange),0.35)', borderRadius: 10, padding: '12px 14px' }}>
                <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: '.06em', color: 'hsl(var(--color-orange))', marginBottom: 5 }}>TEMP PASSWORD - SHOWN ONLY ONCE</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <code style={{ fontSize: 14, fontWeight: 700 }}>{result.tempPassword}</code>
                  <button className="secondary-btn" style={{ fontSize: 12, padding: '4px 10px' }}
                    onClick={() => navigator.clipboard?.writeText(result.tempPassword)}>Copy</button>
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 5 }}>{result.steps.find(s => s.step === 'password_email')?.status === 'ok' ? `Emailed to ${e.firstName}. Keep it only if they cannot find that email` : `The email did not go. Share it with ${e.firstName} yourself`} - they must change it on first sign-in. It is not stored anywhere.</div>
              </div>
            )}
          </>)}
        </div>
        <div style={{ padding: '14px 24px', borderTop: '1px solid var(--line)', display: 'flex', gap: 10, justifyContent: 'flex-end', flexShrink: 0 }}>
          {!result ? (<>
            <button className="secondary-btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="primary-btn" onClick={run} disabled={busy || !email.trim()}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'hsl(var(--color-green-solid))' }}>
              {busy ? <Spinner size={14} /> : <CheckCircle size={14} />}
              {busy ? 'Provisioning…' : 'Provision Now'}
            </button>
          </>) : <button data-nx-keeps="" className="primary-btn" onClick={onClose}>Done</button>}
        </div>
      </div>
    </div>
  );
}
