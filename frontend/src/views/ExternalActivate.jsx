import { useState, useEffect } from 'react';
import { externalAuthPost as post, useResendTimer } from '../lib/externalAuth';
import { Spinner } from '../components/AsyncState';
import PhoneField from '../components/PhoneField';
import { countryOfZone } from '../lib/phone';
import { LOCAL_TZ } from '../lib/worldClockZones';

// ── External-user activation (/activate/{token}) - Aug 18 passwordless flow ──
// Unauthenticated by definition: the single-use token from the invitation
// email is the credential (proof of inbox ownership). The page validates it,
// verifies a 6-digit code (SMS via sent.dm when a phone is available, email
// otherwise), and lands the guest in the app on the same session cookie
// employees get. Branded to match the login page; never renders blank - every
// state (loading, invalid, error) paints something.

const page = { minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f4f5f7', fontFamily: "'Inter', sans-serif", padding: 20 };
const card = { width: 440, maxWidth: '100%', background: '#ffffff', borderRadius: 16, border: '1px solid #e5e7eb', padding: '30px 30px 26px', boxSizing: 'border-box' };
const field = { width: '100%', padding: '11px 13px', borderRadius: 9, border: '1px solid #d1d5db', fontSize: 14, fontFamily: 'inherit', boxSizing: 'border-box', color: '#111827', background: '#fff' };
const label = { fontSize: 12, fontWeight: 600, color: '#6b7280', marginBottom: 5, display: 'block' };
// Not `background`: the shorthand would wipe the arrow the country picker draws with it.
const phoneField = { ...field, background: undefined, backgroundColor: '#fff', whiteSpace: 'nowrap', textOverflow: 'ellipsis' };
// A guest has no record to say their country: the code starts where they are.
const HERE = countryOfZone(LOCAL_TZ);
const primaryBtn = { width: '100%', padding: '12px 18px', borderRadius: 10, border: 'none', background: '#0f3d2e', color: '#fff', fontSize: 15, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' };
const quietBtn = { background: 'none', border: 'none', color: '#0f3d2e', fontSize: 13, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', padding: 6, textDecoration: 'underline' };

function Brand() {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18 }}>
      <span style={{ width: 34, height: 34, borderRadius: 9, background: '#0f3d2e', color: '#fff', display: 'grid', placeItems: 'center', fontWeight: 800, fontSize: 18 }}>N</span>
      <span style={{ fontSize: 18, fontWeight: 800, color: '#111827' }}>Nexus</span>
      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.14em', color: '#6b7280', marginLeft: 'auto' }}>GREENS GLOBAL</span>
    </div>
  );
}

export default function ExternalActivate({ token }) {
  // switch = the account-switch confirmation (Aug 18, Visesh: activating a
  // guest silently replaced his admin session - now it warns first).
  // phone-code = the second verification stage (Neil, Aug 25: email AND phone
  // are both proven by the user before the session exists).
  const [phase, setPhase] = useState('loading');   // loading | invalid | switch | intro | code | phone-code | done
  const [invite, setInvite] = useState(null);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState(null);      // { channel, hint }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalidMsg, setInvalidMsg] = useState('');
  const [resendLeft, startResend] = useResendTimer();

  useEffect(() => {
    let dead = false;
    post('/external-auth/activate/lookup', { token })
      .then(d => {
        if (dead) return;
        setInvite(d);
        // A DIFFERENT account already signed in on this browser: confirm the
        // switch before anything else - same email skips straight through.
        setPhase(d.sessionConflict && d.signedInAs ? 'switch' : landing(d));
      })
      .catch(e => { if (!dead) { setInvalidMsg(e.message); setPhase('invalid'); } });
    return () => { dead = true; };
  }, [token]);

  // Back from the mail app while a code is still good: the box for it, not
  // the button that would send another and end it (01/01/2027).
  const landing = (d) => {
    if (!d.codeStep) return 'intro';
    const sms = d.codeStep === 'phone' || d.codeChannel === 'sms';
    setSentTo({ channel: sms ? 'sms' : 'email', hint: sms ? d.phoneMasked : d.email, delivered: true });
    return d.codeStep === 'phone' ? 'phone-code' : 'code';
  };

  const sendCode = async (channel = '') => {
    setBusy(true); setError('');
    try {
      const d = await post('/external-auth/activate/send-code', { token, phone: phone.trim(), channel });
      setSentTo({ channel: d.channel, hint: d.hint, delivered: d.delivered });
      setPhase('code'); setCode(''); startResend(30);
    } catch (e) { setError(e.message); }
    setBusy(false);
  };

  const verify = async () => {
    setBusy(true); setError('');
    try {
      const d = await post('/external-auth/activate/verify', { token, code: code.trim() });
      if (d?.needsPhoneVerify) {
        // Email proven; now the phone (a text just went out to it).
        setSentTo({ channel: 'sms', hint: d.phoneMasked, delivered: true });
        setPhase('phone-code'); setCode(''); setBusy(false); startResend(30);
        return;
      }
      setPhase('done');
      window.location.assign('/');
    } catch (e) { setError(e.message); setBusy(false); }
  };

  const verifyPhone = async () => {
    setBusy(true); setError('');
    try {
      await post('/external-auth/activate/verify-phone', { token, code: code.trim() });
      setPhase('done');
      window.location.assign('/');
    } catch (e) { setError(e.message); setBusy(false); }
  };

  const resendPhoneCode = async () => {
    setBusy(true); setError('');
    try {
      const d = await post('/external-auth/activate/send-phone-code', { token });
      setSentTo({ channel: 'sms', hint: d.hint, delivered: true });
      setCode(''); startResend(30);
    } catch (e) { setError(e.message); }
    setBusy(false);
  };

  return (
    <div style={page}>
      <div style={card}>
        <Brand />

        {phase === 'loading' && (
          <div style={{ padding: '38px 0', textAlign: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 14 }}><Spinner size="section" /></div>
            <div style={{ fontSize: 13, color: '#6b7280' }}>Checking your invitation…</div>
          </div>
        )}

        {phase === 'invalid' && (
          <div style={{ padding: '18px 0 6px' }}>
            <h1 style={{ margin: '0 0 10px', fontSize: 18, color: '#111827' }}>This link is not valid</h1>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: '#6b7280' }}>
              {invalidMsg || 'This invitation link is invalid, already used, or expired - ask your Greens Global contact to send a new one.'}
            </p>
          </div>
        )}

        {phase === 'switch' && invite && (
          <>
            <h1 style={{ margin: '0 0 8px', fontSize: 18, color: '#111827' }}>Switch accounts?</h1>
            <p style={{ margin: '0 0 16px', fontSize: 13, lineHeight: 1.6, color: '#374151' }}>
              You are signed in as <strong>{invite.signedInAs?.name}</strong>. Continuing signs that
              account out on this browser and activates this invitation for <strong>{invite.email}</strong>.
            </p>
            <div style={{ display: 'grid', gap: 9 }}>
              <button style={primaryBtn} onClick={() => setPhase(landing(invite))}>Continue</button>
              <button style={{ ...primaryBtn, background: '#fff', color: '#0f3d2e', border: '1.5px solid #0f3d2e' }}
                onClick={() => window.location.assign('/')}>
                Cancel
              </button>
            </div>
            <p style={{ margin: '14px 0 0', fontSize: 12, lineHeight: 1.55, color: '#6b7280' }}>
              Cancel leaves your current sign-in untouched and takes you back to Nexus.
            </p>
          </>
        )}

        {phase === 'intro' && invite && (
          <>
            <h1 style={{ margin: '0 0 8px', fontSize: 18, color: '#111827' }}>Welcome, {invite.firstName || invite.name}</h1>
            <p style={{ margin: '0 0 16px', fontSize: 13, lineHeight: 1.6, color: '#374151' }}>
              {invite.invitedBy} invited you{invite.company ? ` (${invite.company})` : ''} to Greens Global Nexus.
              Verify it's you to finish setting up your access.
            </p>
            <div style={{ marginBottom: 13 }}>
              <span style={label}>Email</span>
              <input style={{ ...field, background: '#f9fafb', color: '#6b7280' }} value={invite.email} readOnly />
            </div>
            {invite.hasPhone ? (
              <p style={{ margin: '0 0 14px', fontSize: 13, lineHeight: 1.55, color: '#374151' }}>
                We can text a code to the phone ending {invite.phoneMasked}.
              </p>
            ) : (
              <div style={{ marginBottom: 14 }}>
                {/* Required (Neil, Aug 25): every external verifies a phone of
                    their own before their access starts. */}
                {/* The one phone box (Neil, 12/29/2026): the code is always
                    picked, so the text never goes to another country's number.
                    The server keeps the "+" and the digits of what is sent. */}
                <label style={label} htmlFor="activate-phone">Mobile phone (required - we verify it with a text)</label>
                <PhoneField id="activate-phone" value={phone} onChange={setPhone} fieldStyle={phoneField} defaultCountry={HERE} ariaLabel="Mobile Phone" />
              </div>
            )}
            {error && <div style={{ margin: '0 0 12px', fontSize: 13, fontWeight: 600, color: '#b91c1c' }}>{error}</div>}
            <div style={{ display: 'grid', gap: 9 }}>
              <button style={primaryBtn} disabled={busy || !(invite.hasPhone || phone.trim())}
                title={(invite.hasPhone || phone.trim()) ? '' : 'Enter your mobile number first'}
                onClick={() => sendCode('')}>Text Me a Code</button>
              <button style={{ ...primaryBtn, background: '#fff', color: '#0f3d2e', border: '1.5px solid #0f3d2e', opacity: (invite.hasPhone || phone.trim()) ? 1 : 0.55 }}
                disabled={busy || !(invite.hasPhone || phone.trim())}
                title={(invite.hasPhone || phone.trim()) ? '' : 'Enter your mobile number first'}
                onClick={() => sendCode('email')}>
                Email Me a Code
              </button>
            </div>
            {!invite.hasPhone && !phone.trim() && (
              <p style={{ margin: '10px 0 0', fontSize: 12, lineHeight: 1.55, color: '#6b7280' }}>
                Your phone is part of your sign-in - enter it to continue.
              </p>
            )}
          </>
        )}

        {phase === 'code' && (
          <>
            <h1 style={{ margin: '0 0 8px', fontSize: 18, color: '#111827' }}>Enter your code</h1>
            <p style={{ margin: '0 0 16px', fontSize: 13, lineHeight: 1.6, color: '#374151' }}>
              {sentTo?.delivered === false
                ? 'We could not send the code automatically - use resend, or contact your Greens Global contact.'
                : sentTo?.channel === 'sms'
                  ? `We texted a 6-digit code to ${sentTo.hint}.`
                  : 'We emailed you a 6-digit code. Check spam if you don\'t see it.'}
            </p>
            <input style={{ ...field, fontSize: 24, letterSpacing: 10, textAlign: 'center', fontWeight: 700 }}
              inputMode="numeric" autoFocus placeholder="______" value={code}
              onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={e => { if (e.key === 'Enter' && code.length === 6) verify(); }} />
            {error && <div style={{ margin: '10px 0 0', fontSize: 13, fontWeight: 600, color: '#b91c1c' }}>{error}</div>}
            <button style={{ ...primaryBtn, marginTop: 14 }} disabled={busy || code.length !== 6} onClick={verify}>
              Verify and Continue
            </button>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 14, marginTop: 12, flexWrap: 'wrap' }}>
              <button style={{ ...quietBtn, opacity: resendLeft ? 0.5 : 1 }} disabled={busy || resendLeft > 0}
                onClick={() => sendCode(sentTo?.channel === 'sms' ? '' : 'email')}>
                {resendLeft > 0 ? `Resend in ${resendLeft}s` : 'Resend Code'}
              </button>
              {sentTo?.channel === 'sms' && (
                <button style={{ ...quietBtn, opacity: resendLeft ? 0.5 : 1 }} disabled={busy || resendLeft > 0}
                  onClick={() => sendCode('email')}>
                  Send to My Email Instead
                </button>
              )}
            </div>
          </>
        )}

        {phase === 'phone-code' && (
          <>
            <h1 style={{ margin: '0 0 8px', fontSize: 18, color: '#111827' }}>Now verify your phone</h1>
            <p style={{ margin: '0 0 16px', fontSize: 13, lineHeight: 1.6, color: '#374151' }}>
              Email verified. We texted a 6-digit code to {sentTo?.hint || 'your phone'} - enter it to finish.
            </p>
            <input style={{ ...field, fontSize: 24, letterSpacing: 10, textAlign: 'center', fontWeight: 700 }}
              inputMode="numeric" autoFocus placeholder="______" value={code}
              onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={e => { if (e.key === 'Enter' && code.length === 6) verifyPhone(); }} />
            {error && <div style={{ margin: '10px 0 0', fontSize: 13, fontWeight: 600, color: '#b91c1c' }}>{error}</div>}
            <button style={{ ...primaryBtn, marginTop: 14 }} disabled={busy || code.length !== 6} onClick={verifyPhone}>
              Verify and Continue
            </button>
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 12 }}>
              <button style={{ ...quietBtn, opacity: resendLeft ? 0.5 : 1 }} disabled={busy || resendLeft > 0}
                onClick={resendPhoneCode}>
                {resendLeft > 0 ? `Resend in ${resendLeft}s` : 'Resend Code'}
              </button>
            </div>
          </>
        )}

        {phase === 'done' && (
          <div style={{ padding: '26px 0', textAlign: 'center' }}>
            <div style={{ fontSize: 18, fontWeight: 800, color: '#111827', marginBottom: 6 }}>You're in</div>
            <div style={{ fontSize: 13, color: '#6b7280' }}>Taking you to Nexus…</div>
          </div>
        )}
      </div>
    </div>
  );
}
