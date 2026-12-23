// /connect-ai?req=<signed request> (12/07/2026, routers/nexus_mcp_oauth.py,
// docs/Nexus-MCP.md): the page an AI app (Claude's connector list) sends a
// person to when they click Connect. They are signed in the usual way first
// (the BFF boot gate brings them back here), see which app and which account,
// choose Make Changes only where writing is on for them, and Allow or Cancel -
// the server answers with the address to go back to. It names Google reviews
// only to someone with Marketing; ChatGPT reaches Marketing and nothing else
// (Neil, 12/22/2026: `marketingOnly`).
import { useEffect, useState } from 'react';
import { api } from '../api';
import { FS } from '../lib/typeScale';

const FONT = "'Inter', system-ui, sans-serif";

export default function ConnectAi() {
  const reqToken = new URLSearchParams(window.location.search).get('req') || '';
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(reqToken ? '' : 'This link is missing its sign-in request. Start again from your AI app.');
  const [canWrite, setCanWrite] = useState(false);
  const [busy, setBusy] = useState('');

  useEffect(() => {
    if (!reqToken) return;
    api.nexusMcpOauthRequest(reqToken).then(setInfo)
      .catch((e) => setError(e?.message || 'This sign-in could not be read. Start again from your AI app.'));
  }, [reqToken]);

  async function decide(allow) {
    setBusy(allow ? 'allow' : 'cancel'); setError('');
    try {
      const { redirect } = await api.nexusMcpOauthApprove(reqToken, allow, allow && canWrite);
      window.location.assign(redirect);
    } catch (e) {
      setError(e?.message || 'That did not go through. Please try again.');
      setBusy('');
    }
  }

  const p = { fontSize: FS.read, lineHeight: 1.6, color: 'var(--text-muted, #5f6358)', margin: '0 0 14px' };
  return (
    <main style={{ minHeight: '100dvh', display: 'flex', justifyContent: 'center', padding: '12vh 24px 48px',
      fontFamily: FONT, background: 'var(--bg-primary, #fff)', color: 'var(--ink, #111827)' }}>
      <div style={{ width: '100%', maxWidth: 520 }}>
        <h1 style={{ fontSize: FS.page, fontWeight: 600, margin: '0 0 16px' }}>
          {info ? `Connect ${info.client} to Nexus` : 'Connect an AI App to Nexus'}
        </h1>
        {!info && !error && <p style={p}>Loading…</p>}
        {error && <p role="alert" style={{ ...p, color: 'var(--danger, #b42318)' }}>{error}</p>}
        {info && (
          <>
            <p style={p}>
              {info.marketingOnly
                ? <>{info.client} will be able to read your locations&apos; Google reviews and Marketing numbers as {info.email}, and nothing else in Nexus.</>
                : <>{info.client} will be able to read your tasks, tickets{info.marketing > 0 ? ', the Knowledge Base and your locations\u2019 Google reviews' : ' and the Knowledge Base'} as {info.email} - only what you can already open in Nexus.</>}
              {' '}What it reads goes to that app&apos;s provider.
            </p>
            <p style={p}>
              It returns to <strong style={{ color: 'var(--ink, #111827)' }}>{info.returnsTo}</strong>. Only continue if
              you just clicked Connect there yourself: this links Nexus to the account that started it.
            </p>
            {info.canWrite && (
              <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', margin: '6px 0 18px', fontSize: FS.read,
                lineHeight: 1.55, paddingTop: 14, borderTop: '1px solid var(--border-color, #e6e8eb)' }}>
                <input type="checkbox" checked={canWrite} onChange={(e) => setCanWrite(e.target.checked)} style={{ marginTop: 4 }} />
                <span>
                  Can Make Changes
                  <span style={{ display: 'block', color: 'var(--text-muted, #5f6358)', fontSize: FS.body }}>
                    {info.marketingOnly
                      ? 'It may also answer Google reviews, after showing you a preview you agree to. Replies are public on Google. Undo works for 15 minutes.'
                      : <>
                        It may also add tasks, comments and notes, and - after showing you a preview you agree to - assign
                        tasks, file tickets and reply to them{info.marketing > 1 ? ', and answer Google reviews in public' : ''}.
                        Undo works for 15 minutes; tickets and ticket replies cannot be unsent.
                      </>}
                  </span>
                </span>
              </label>
            )}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 }}>
              <button type="button" className="primary-btn" disabled={!!busy} onClick={() => decide(true)}>
                {busy === 'allow' ? 'Connecting…' : 'Allow'}
              </button>
              <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => decide(false)}>Cancel</button>
            </div>
            <p style={{ ...p, fontSize: FS.body, marginTop: 22 }}>
              You can disconnect it any time under My Profile &gt; Security.
            </p>
          </>
        )}
      </div>
    </main>
  );
}
