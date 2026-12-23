import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import HoldButton from '../ui/HoldButton';
import { SettingCard, SettingRow } from './settings/SettingsUI';
import { formatDate, formatDateTime } from '../lib/datetime';
import { FS } from '../lib/typeScale';

// Profile > Security > Connect an AI Assistant (11/30/2026): a person's own
// tokens for the Nexus MCP server (routers/nexus_mcp.py, docs/Nexus-MCP.md).
// Shows nothing to someone it is not turned on for. A new token is on screen
// once and never stored in the browser.
export default function NexusMcpTokens() {
  const [data, setData] = useState(null);
  const [label, setLabel] = useState('');
  const [canWrite, setCanWrite] = useState(false);
  const [made, setMade] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const load = useCallback(() => api.nexusMcpTokens().then((d) => { setData(d); setMsg(''); })
    .catch(() => setMsg("Couldn't load your connections.")), []);
  useEffect(() => { load(); }, [load]);

  if (!data?.enabled) return null;
  const tokens = data.tokens || [];
  const apps = data.apps || [];
  const url = `${data.apiBase || 'http://localhost:8000'}/nexus-mcp/mcp`;
  const command = `claude mcp add --transport http greens-nexus ${url} --header "Authorization: Bearer ${made}"`;

  async function make() {
    setBusy(true); setMsg('');
    try {
      const t = await api.nexusMcpTokenCreate(label.trim(), Boolean(data.canWrite && canWrite));
      setMade(t.token); setLabel(''); setCanWrite(false);
      await load();
    } catch (e) { setMsg(e?.message || 'Could not make the token.'); }
    setBusy(false);
  }

  async function copy(text, what) {
    try { await navigator.clipboard.writeText(text); setMsg(`${what} copied.`); }
    catch { setMsg('Could not copy - select the text and copy it yourself.'); }
  }

  const hint = { fontSize: FS.body, color: 'var(--muted)', lineHeight: 1.55, margin: '0 0 12px' };
  const code = { fontSize: FS.label, fontFamily: 'monospace', overflowWrap: 'anywhere', color: 'var(--ink)', margin: '0 0 10px' };
  return (
    <div style={{ marginTop: 22 }}>
      <h4 style={{ margin: '0 0 8px', fontSize: FS.body, fontWeight: 600, color: 'var(--ink)' }}>Connect an AI Assistant</h4>
      <p style={hint}>
        Let your own AI assistant read your tasks, tickets{data.marketing > 0 ? ', the Knowledge Base and your locations\u2019 Google reviews' : ' and the Knowledge Base'} - only what you can already open.
        What it reads leaves Nexus and goes to that assistant&apos;s provider. Treat a token like a password.
      </p>
      {data.canWrite && (
        <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', margin: '0 0 10px', fontSize: FS.body, color: 'var(--ink)' }}>
          <input type="checkbox" checked={canWrite} onChange={(e) => setCanWrite(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            Can Make Changes
            <span style={{ display: 'block', color: 'var(--muted)', lineHeight: 1.55 }}>
              The assistant may also add tasks, comments and notes, and - after showing you a preview you agree
              to - assign tasks, file tickets and reply to them{data.marketing > 1 ? ', and answer Google reviews in public' : ''}.
              Undo works for 15 minutes; tickets and ticket replies cannot be unsent.
            </span>
          </span>
        </label>
      )}
      <p style={hint}>
        <strong style={{ color: 'var(--ink)', fontWeight: 600 }}>Claude:</strong> in Claude&apos;s own Connectors, choose
        Add Custom Connector, paste this address and click Connect. You sign in to Nexus and choose what it may do - no token needed.
      </p>
      {data.chatgpt && data.marketing > 0 && (
        <p style={hint}>
          <strong style={{ color: 'var(--ink)', fontWeight: 600 }}>ChatGPT:</strong> it needs a Business or Enterprise
          workspace, on the web, where an admin adds this same address. It reaches your Marketing reviews and numbers and nothing else in Nexus.
        </p>
      )}
      <p style={code}>{url}</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '0 0 18px' }}>
        <button type="button" className="secondary-btn" onClick={() => copy(url, 'Address')}>Copy Address</button>
      </div>
      {apps.length > 0 && (
        <SettingCard>
          {apps.map((a) => (
            <SettingRow key={a.id} title={`${a.name}${a.canWrite ? ' - Can Make Changes' : ''}`}
              desc={`Connected ${formatDate(a.createdAt)} from ${a.returnsTo} - ${a.lastUsedAt ? `last used ${formatDateTime(a.lastUsedAt)}` : 'not used yet'}`}
              control={<HoldButton size="sm" label="Disconnect" doneLabel="Disconnected"
                onConfirm={() => api.nexusMcpGrantRevoke(a.id)} onDone={load} />} />
          ))}
        </SettingCard>
      )}
      <p style={{ ...hint, marginTop: apps.length ? 18 : 0 }}>
        Other assistants, such as Claude Code in a terminal, can use a token instead.
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '0 0 12px' }}>
        <input className="form-input" aria-label="Token name" placeholder="Name, such as My laptop" value={label}
          maxLength={120} onChange={(e) => setLabel(e.target.value)} style={{ flex: '1 1 200px', minWidth: 0 }} />
        <button type="button" className="secondary-btn" onClick={make} disabled={busy} style={{ fontSize: FS.body }}>
          {busy ? 'Making…' : 'Make a Token'}
        </button>
      </div>
      {made && (
        <div style={{ margin: '0 0 14px' }}>
          <p style={hint}>Copy this now - it is not shown again. For Claude Code, paste the command in a terminal.</p>
          <p style={code}>{command}</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="secondary-btn" onClick={() => copy(command, 'Command')}>Copy Command</button>
            <button type="button" className="secondary-btn" onClick={() => copy(made, 'Token')}>Copy Token</button>
            <button type="button" className="secondary-btn" onClick={() => setMade('')}>Done</button>
          </div>
        </div>
      )}
      {msg && <p role="status" style={hint}>{msg}</p>}
      {tokens.length > 0 && (
        <SettingCard>
          {tokens.map((t) => (
            <SettingRow key={t.id} title={`${t.label || 'Unnamed Token'}${t.canWrite ? ' - Can Make Changes' : ''}`}
              desc={`${t.lastUsedAt ? `Last used ${formatDateTime(t.lastUsedAt)}` : 'Not used yet'} - expires ${formatDate(t.expiresAt)}`}
              control={<HoldButton size="sm" label="Revoke" doneLabel="Revoked"
                onConfirm={() => api.nexusMcpTokenRevoke(t.id)} onDone={load} />} />
          ))}
        </SettingCard>
      )}
    </div>
  );
}
