// Daily Briefing - admin settings (Sep 2026). Global-Admin gated: this flag
// controls whether every employee in the company starts receiving a daily
// email, so it mirrors the backend's require_administrator bar (level 4),
// not the lower manager bar Ticket/Task notify settings use - see
// backend/routers/daily_briefing.py.
//
// Delivery Log tab added Sep 20 (Pranshu: mail kept not arriving with no way
// to tell WHY - the log's sent_at column is blank for three different
// reasons that look identical without the other columns: mode was off,
// there was nothing to report that scan, or the Graph send actually failed.
// See STATUS_OF below for how each row disambiguates them.
// The Settings save pattern (Oct 23 2026): Mode, the Outlook card and the
// no-shift switch, time and zone save the moment they change (going Live asks
// first), with a toast, and roll back when the save fails; the typed fields -
// the test recipients and the minutes before the shift - are a draft with one
// Save row under them.
import { useEffect, useMemo, useState } from 'react';
import { LoadingState } from './AsyncState';
import { Mail, AlertTriangle, ShieldAlert, RefreshCw, CheckCircle2, XCircle, MinusCircle } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { useRole } from '../contexts/RoleContext';
import { NX, FONT, btn, input as inputStyle } from '../tasks/theme';
import { formatDate, formatTime } from '../lib/datetime';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';
import SaveRow from './SaveRow';
import { Switch } from './settings/SettingsUI';

const fieldLabel = { display: 'block', fontSize: 13, fontWeight: 600, color: NX.dim, marginBottom: 6 };

const MODES = [
  { key: 'off', label: 'Off', hint: 'Loop still scans and logs (for timing/dedupe visibility) but never sends mail.' },
  { key: 'test', label: 'Test', hint: 'Computes every employee’s real content, but every send is redirected to the test recipients below.' },
  { key: 'live', label: 'Live', hint: 'Sends each employee their own briefing, to their own inbox.' },
];

// Outlook card on the briefing email (backend daily_briefing.card_style).
// A saved true from the earlier on/off switch means the full card.
const CARD_STYLES = [
  { key: 'off', label: 'Off', hint: 'Everyone gets the designed email. Buttons open a confirm page in the browser.' },
  { key: 'quick', label: 'Quick Actions', hint: 'The designed email, plus a small collapsed "decisions waiting" block at the top whose Approve and Reject work inside Outlook. Outlook draws that block in its own style.' },
  { key: 'full', label: 'Full Card', hint: 'Outlook shows the whole briefing as its own card instead of the designed email: sections collapse and every button works inside Outlook, but Outlook controls the colors and buttons. Desktop and web only: Outlook on phones and Mac cannot show this card, so they get the designed email.' },
];
// Timing (Sep 27). Stored as 24h "HH:MM", shown 12-hour; same bounds as the
// backend's daily_briefing.validate_timing.
const SLOTS = Array.from({ length: 48 }, (_, i) => `${String(i >> 1).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
let ZONES = [];
try { ZONES = Intl.supportedValuesOf('timeZone'); } catch { /* older browser: current zone only */ }
const withCurrent = (list, v) => (v && !list.includes(v) ? [v, ...list] : list);
const cardStyle = (v) => (v === true ? 'full' : ['quick', 'full'].includes(v) ? v : 'off');
const splitList = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
// The typed fields, as the draft holds them.
const typedOf = (c) => ({ recipients: (c.test_recipients || []).join(', '), leadMinutes: String(c.leadMinutes ?? 150) });

// `toastOk` / `toastErr` (optional): the Settings shell's toasts; without
// them the panel says so on a line of its own.
export default function DailyBriefingSettings({ toastOk, toastErr }) {
  const { can, isGlobalAdmin } = useRole();
  // Mode and the test recipients are the whole organization's (Neil,
  // 11/02/2026): a Super Administrator's to change.
  const modeLocked = !isGlobalAdmin;
  const [tab, setTab] = useState('settings');   // settings | log
  const [cfg, setCfg] = useState(null);           // what the server holds
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);     // { ok, text } when there is no shell toast
  const [err, setErr] = useState('');

  useEffect(() => {
    api.getDailyBriefingConfig().then(setCfg).catch((e) => setErr(e.message || String(e)));
  }, []);

  const typedSaved = useMemo(() => (cfg ? typedOf(cfg) : null), [cfg]);
  const { draft, patch: editDraft, dirty, reset } = useDraft(typedSaved);
  const say = (ok, text) => {
    const fn = ok ? toastOk : toastErr;
    if (fn) fn(text); else setNotice({ ok, text });
  };

  // A switch, a radio or a select: saved at once, rolled back on failure.
  const instant = async (patch, what) => {
    const prev = cfg;
    setCfg((c) => ({ ...c, ...patch }));
    try {
      setCfg(await api.updateDailyBriefingConfig(patch));
      say(true, `${what} saved.`);
    } catch (e) {
      setCfg(prev);
      say(false, e.message || `Could not save ${what.toLowerCase()}.`);
    }
  };
  const pickMode = async (mode) => {
    if (mode === cfg.mode || modeLocked) return;
    // Switching TO live is the one change here that reaches every employee
    // in the company the moment it saves, so it asks first; off and test
    // reach nobody but the admin.
    if (mode === 'live') {
      const ok = await dialog.confirm(
        'Each person gets their own briefing at their own shift trigger, with no dry run. Check Test mode with a few real people first.',
        { title: 'Send to Every Employee?', confirmText: 'Turn On Live', danger: true },
      );
      if (!ok) return;
    }
    instant({ mode }, 'Mode');
  };

  // The typed fields: one Save for both, only what changed.
  const save = async () => {
    if (!dirty || saving) return false;
    const lead = Number(draft.leadMinutes);
    if (!Number.isInteger(lead) || lead < 30 || lead > 360) {
      setErr('Minutes before shift must be a whole number from 30 to 360.');
      return false;
    }
    const body = {};
    if (!modeLocked && draft.recipients !== typedSaved.recipients) body.test_recipients = splitList(draft.recipients);
    if (draft.leadMinutes !== typedSaved.leadMinutes) body.leadMinutes = lead;
    setSaving(true); setErr('');
    try {
      setCfg(await api.updateDailyBriefingConfig(body));
      say(true, 'Daily Briefing saved.');
      return true;
    } catch (e) {
      setErr(e.message || String(e));
      return false;
    } finally { setSaving(false); }
  };
  useGroupDirty(dirty, save);

  if (!can('administrator')) {
    return (
      <div style={{ padding: 40, textAlign: 'center', color: NX.dim, fontSize: 13 }}>
        Administrator access is required to view Daily Briefing settings.
      </div>
    );
  }
  if (!cfg || !draft) return err ? <div style={{ padding: 24, fontSize: 13, color: NX.dim }}>{err}</div> : <LoadingState />;

  return (
    <div style={{ fontFamily: FONT, color: NX.ink }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <Mail size={18} style={{ color: NX.dim }} />
        <div style={{ fontSize: 18, fontWeight: 700 }}>Daily Briefing</div>
      </div>
      <div style={{ display: 'flex', gap: 4, marginBottom: 18, borderBottom: `1px solid ${NX.border}` }}>
        {[['settings', 'Settings'], ['log', 'Delivery Log']].map(([k, lab]) => (
          <button key={k} onClick={() => setTab(k)} style={{
            ...btn('ghost'), fontSize: 13, fontWeight: 600, padding: '8px 12px', borderRadius: 0,
            color: tab === k ? NX.blueInk : NX.dim, borderBottom: `2px solid ${tab === k ? NX.blue : 'transparent'}`,
          }}>{lab}</button>
        ))}
      </div>

      {tab === 'log' ? <DeliveryLog /> : (
      <>
      {notice && (
        <div role="status" style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: notice.ok ? 'var(--nx-tag-green-fg)' : NX.redInk }}>{notice.text}</div>
      )}
      <div style={{ marginBottom: 16 }}>
        <label style={fieldLabel}>Mode</label>
        {modeLocked && <div style={{ fontSize: 12, color: NX.faint, marginBottom: 8 }}>Mode and the test recipients apply to every company - only a Super Administrator can change them.</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {MODES.map((m) => (
            <label key={m.key} style={{
              display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px',
              border: `1px solid ${cfg.mode === m.key ? NX.blue : NX.border}`, borderRadius: 8,
              background: cfg.mode === m.key ? 'var(--wk-brand-tint)' : 'transparent', cursor: 'pointer',
            }}>
              <input type="radio" name="briefing-mode" checked={cfg.mode === m.key} disabled={modeLocked}
                onChange={() => pickMode(m.key)} style={{ marginTop: 3 }} />
              <span>
                <div style={{ fontSize: 13, fontWeight: 700 }}>{m.label}</div>
                <div style={{ fontSize: 12, color: NX.dim, marginTop: 2 }}>{m.hint}</div>
              </span>
            </label>
          ))}
        </div>
      </div>

      {cfg.mode === 'live' && (
        <div style={{
          display: 'flex', gap: 10, padding: '12px 14px', borderRadius: 8, marginBottom: 16,
          background: 'hsla(var(--color-red), 0.08)', border: '1px solid hsla(var(--color-red), 0.35)',
        }}>
          <ShieldAlert size={16} style={{ color: 'hsl(var(--color-red))', flexShrink: 0, marginTop: 1 }} />
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'hsl(var(--color-red))' }}>
              Live: every employee in the company gets a real email
            </div>
            <div style={{ fontSize: 12, color: NX.dim, marginTop: 3 }}>
              Each person gets their own briefing at their own shift trigger. Switch to Test or Off to stop it.
            </div>
          </div>
        </div>
      )}

      <div style={{ marginBottom: 16, fontSize: 13 }}>
        <label style={fieldLabel}>When There Is No Shift</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <Switch checked={!!cfg.includeNoShift} label="Send to People With No Shift Today"
              onChange={(on) => instant({ includeNoShift: on }, 'No-shift sending')} />
            People with no shift today: send at
          </label>
          <select aria-label="Default send time" disabled={!cfg.includeNoShift} value={cfg.defaultSendTime || '07:00'}
            onChange={(e) => instant({ defaultSendTime: e.target.value }, 'Send time')} style={{ ...inputStyle, width: 'auto' }}>
            {withCurrent(SLOTS, cfg.defaultSendTime).map((t) => <option key={t} value={t}>{formatTime(`2000-01-01T${t}:00`)}</option>)}
          </select>
          <select aria-label="Default time zone" disabled={!cfg.includeNoShift} value={cfg.defaultTimeZone || 'America/Los_Angeles'}
            onChange={(e) => instant({ defaultTimeZone: e.target.value }, 'Time zone')} style={{ ...inputStyle, width: 'auto' }}>
            {withCurrent(ZONES, cfg.defaultTimeZone || 'America/Los_Angeles').map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}
          </select>
        </div>
        <div style={{ fontSize: 12, color: NX.dim, marginTop: 6 }}>
          On a day off or with no shift, the briefing goes out at this time in the person's shift time zone, else the one picked here. Turning it on starts mailing people who get none today.
        </div>
      </div>

      <div style={{ marginBottom: 16 }}>
        <label style={fieldLabel}>Outlook Card</label>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {CARD_STYLES.map((c) => {
            const on = cardStyle(cfg.outlook_card) === c.key;
            return (
              <label key={c.key} style={{
                display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px',
                border: `1px solid ${on ? NX.blue : NX.border}`, borderRadius: 8,
                background: on ? 'var(--wk-brand-tint)' : 'transparent', cursor: 'pointer',
              }}>
                <input type="radio" name="briefing-card" checked={on} style={{ marginTop: 3 }}
                  onChange={() => instant({ outlook_card: c.key }, 'Outlook card')} />
                <span>
                  <div style={{ fontSize: 13, fontWeight: 700 }}>{c.label}</div>
                  <div style={{ fontSize: 12, color: NX.dim, marginTop: 2 }}>{c.hint}</div>
                </span>
              </label>
            );
          })}
        </div>
        <div style={{ fontSize: 12, color: NX.dim, marginTop: 6 }}>
          Outlook only shows a card to people covered by the Actionable Messages registration; everyone else gets the designed email.
        </div>
      </div>

      {/* The typed fields, with the one Save row under them. */}
      <div style={{ borderTop: `1px solid ${NX.border}`, paddingTop: 16 }}>
        <div style={{ marginBottom: 16, fontSize: 13 }}>
          <label style={fieldLabel}>Timing</label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            Send before shift start:
            <input type="number" min={30} max={360} step={5} aria-label="Minutes before shift start"
              value={draft.leadMinutes} onChange={(e) => editDraft({ leadMinutes: e.target.value })}
              style={{ ...inputStyle, width: 80 }} /> minutes
          </div>
        </div>

        {(cfg.mode === 'test' || draft.recipients !== typedSaved.recipients) && (
          <div style={{ marginBottom: 4 }}>
            <label style={fieldLabel} htmlFor="briefing-test-recipients">Test Recipients</label>
            <input id="briefing-test-recipients" value={draft.recipients} onChange={(e) => editDraft({ recipients: e.target.value })} readOnly={modeLocked}
              placeholder="you@company.com, another@company.com" style={inputStyle} />
            <div style={{ fontSize: 12, color: NX.dim, marginTop: 4 }}>
              Comma-separated. Every employee's briefing computes on their own real data, but the send is
              redirected here instead of their own inbox, with a "[TEST -&gt; original]" subject prefix.
            </div>
          </div>
        )}

        {err && <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.redInk, margin: '12px 0 0' }}>
          <AlertTriangle size={13} /> {err}
        </div>}

        <SaveRow dirty={dirty} busy={saving} onSave={save} onDiscard={() => { reset(); setErr(''); }}
          note={cfg.mode === 'test' ? 'Saves the minutes before shift start and the test recipients.' : 'Saves the minutes before shift start.'} />
      </div>
      </>
      )}
    </div>
  );
}

// One row per employee per calendar day the scan ran - not per mail sent, so
// "why didn't X get their briefing" is answerable even when nothing sent:
// off/nothing-to-report/send-failed all log a row, they just differ in
// sentAt + counts (see routers/daily_briefing.py get_log's docstring).
function statusOf(row) {
  if (row.sentAt) return { label: 'Sent', color: 'var(--nx-tag-green-fg)', Icon: CheckCircle2 };
  if (row.mode === 'off') return { label: 'Off (Scan Only)', color: NX.dim, Icon: MinusCircle };
  const hasContent = (row.redCount || 0) + (row.amberCount || 0) + (row.greenCount || 0) > 0;
  if (!hasContent) return { label: 'Nothing to Report', color: NX.dim, Icon: MinusCircle };
  // mode is test/live, there WAS content, and yet nothing sent - the send
  // itself failed (Graph error, no recipients configured, etc).
  return { label: 'Send Failed', color: NX.red, Icon: XCircle };
}

const LOG_LIMIT = 25;

function DeliveryLog() {
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [emailFilter, setEmailFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [err, setErr] = useState('');
  const [resendingId, setResendingId] = useState('');
  // Bulk Force Resend (Sep 26): tick several rows, send them all at once.
  const [selected, setSelected] = useState(() => new Set());
  const [bulk, setBulk] = useState(null);   // { done, total } while sending, then { summary }

  const load = () => {
    setRows(null);
    setSelected(new Set());
    api.getDailyBriefingLog({ ...(emailFilter ? { employee_email: emailFilter.trim() } : {}), limit: LOG_LIMIT, offset })
      .then(({ rows: r, total: t }) => { setRows(r); setTotal(t); })
      .catch((e) => { setErr(e.message || String(e)); setRows([]); setTotal(0); });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [offset]);

  const forceResend = async (row) => {
    const already = row.sentAt
      ? 'This day already sent successfully - this WILL send a second real email right now. '
      : '';
    if (!(await dialog.confirm(
      `${already}Send ${row.employeeEmail}'s ${formatDate(row.briefingDate, row.briefingDate)} briefing right now?\n\n` +
      `This sends immediately, regardless of their shift window - it does not wait for the next scan or for the ` +
      `window to be open. Nothing changes for any other employee or for the normal 15-minute scan schedule.`,
      { title: 'Force Resend', confirmText: 'Send Now' },
    ))) return;
    setResendingId(row.id);
    try {
      const result = await api.forceResendDailyBriefing(row.id);
      if (result.sentNow) {
        await dialog.alert(`Sent - ${row.employeeEmail}'s briefing went out just now (mode: ${result.mode}).`);
      } else if (result.mode === 'off') {
        await dialog.alert(`Cleared, but mode is currently Off - nothing was sent. Switch to Test or Live first.`);
      } else if (!result.hadContent) {
        await dialog.alert(`Cleared, but there was nothing to report for ${row.employeeEmail} right now - no email needed.`);
      } else {
        await dialog.alert(`Cleared, but the send did not go through - check the Delivery Log for details.`);
      }
      load();
    } catch (e) { setErr(e.message || String(e)); }
    finally { setResendingId(''); }
  };

  const toggleRow = (id) => setSelected((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const allOnPage = !!rows?.length && rows.every((r) => selected.has(r.id));
  const toggleAll = () => setSelected(allOnPage ? new Set() : new Set((rows || []).map((r) => r.id)));

  const bulkResend = async () => {
    // One send per employee: two ticked rows for the same person (different
    // days) would otherwise email them twice. Rows are newest first, so the
    // first one seen is that person's latest.
    const byEmployee = new Map();
    (rows || []).filter((r) => selected.has(r.id)).forEach((r) => {
      if (!byEmployee.has(r.employeeEmail)) byEmployee.set(r.employeeEmail, r);
    });
    const targets = [...byEmployee.values()];
    if (!targets.length) return;
    const alreadySent = targets.filter((r) => r.sentAt).length;
    const ok = await dialog.confirm(
      `Send ${targets.length === 1 ? "this employee's briefing" : `briefings for ${targets.length} employees`} right now?` +
      (alreadySent ? ` ${alreadySent} of them already went out successfully, so they will get a second email.` : '') +
      ' This sends immediately, regardless of shift windows, and does not change anyone else\'s schedule.',
      { title: 'Force Resend Selected', confirmText: `Send ${targets.length}` },
    );
    if (!ok) return;
    const tally = { sent: 0, nothing: 0, off: 0, failed: [] };
    setBulk({ done: 0, total: targets.length });
    for (const [i, r] of targets.entries()) {
      try {
        const res = await api.forceResendDailyBriefing(r.id);
        if (res.sentNow) tally.sent += 1;
        else if (res.mode === 'off') tally.off += 1;
        else if (!res.hadContent) tally.nothing += 1;
        else tally.failed.push(r.employeeEmail);
      } catch (e) {
        console.error('[daily-briefing] bulk resend failed', r.employeeEmail, e);
        tally.failed.push(r.employeeEmail);
      }
      setBulk({ done: i + 1, total: targets.length });
    }
    const parts = [`${tally.sent} sent`];
    if (tally.nothing) parts.push(`${tally.nothing} had nothing to report`);
    if (tally.off) parts.push(`${tally.off} not sent because Mode is Off`);
    if (tally.failed.length) parts.push(`${tally.failed.length} failed (${tally.failed.join(', ')})`);
    setBulk({ summary: `${parts.join(', ')}.`, failed: tally.failed.length > 0 });
    load();
  };

  const currentPage = Math.floor(offset / LOG_LIMIT) + 1;
  const totalPages = Math.max(1, Math.ceil(total / LOG_LIMIT));

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <input value={emailFilter} onChange={(e) => setEmailFilter(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { setOffset(0); load(); } }}
          placeholder="Filter by employee email…" style={{ ...inputStyle, width: 260 }} />
        <button style={btn('ghost')} onClick={() => { setOffset(0); load(); }} title="Refresh"><RefreshCw size={14} /></button>
        {err && <span style={{ fontSize: 13, color: NX.redInk }}>{err}</span>}
        <span style={{ flex: 1 }} />
        {selected.size > 0 && !bulk?.total && (
          <button style={btn('ghost')} onClick={() => setSelected(new Set())}>Clear</button>
        )}
        <button style={{ ...btn('primary'), opacity: selected.size && !bulk?.total ? 1 : 0.5 }}
          disabled={!selected.size || !!bulk?.total} onClick={bulkResend}>
          {bulk?.total ? `Sending ${bulk.done} of ${bulk.total}…` : `Force Resend Selected${selected.size ? ` (${selected.size})` : ''}`}
        </button>
      </div>
      {bulk?.summary && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 12,
          color: bulk.failed ? NX.redInk : 'var(--nx-tag-green-fg)', fontWeight: 600 }}>
          {bulk.failed ? <XCircle size={14} /> : <CheckCircle2 size={14} />} {bulk.summary}
          <button style={{ ...btn('ghost'), fontSize: 12, padding: '2px 8px' }} onClick={() => setBulk(null)}>Dismiss</button>
        </div>
      )}
      {rows === null ? (
        <LoadingState compact />
      ) : rows.length === 0 ? (
        <div style={{ fontSize: 13, color: NX.dim, padding: 16, textAlign: 'center' }}>No scan attempts logged yet.</div>
      ) : (
        <>
          <div style={{ border: `1px solid ${NX.border}`, borderRadius: 10, overflow: 'hidden' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderBottom: `1px solid ${NX.border2}`,
              fontSize: 12, fontWeight: 600, color: NX.dim, cursor: 'pointer' }}>
              <input type="checkbox" checked={allOnPage} onChange={toggleAll} aria-label="Select all rows on this page" />
              {selected.size ? `${selected.size} selected` : 'Select all on this page'}
            </label>
            {rows.map((r) => {
              const meta = statusOf(r);
              return (
                <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderBottom: `1px solid ${NX.border2}`, fontSize: 13,
                  background: selected.has(r.id) ? 'var(--wk-brand-tint)' : 'transparent' }}>
                  <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggleRow(r.id)}
                    aria-label={`Select ${r.employeeEmail} ${formatDate(r.briefingDate, r.briefingDate)}`} style={{ flexShrink: 0 }} />
                  <meta.Icon size={14} style={{ color: meta.color, flexShrink: 0 }} />
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.employeeEmail}>{r.employeeEmail}</span>
                  <span style={{ color: NX.dim, flexShrink: 0, width: 90 }}>{formatDate(r.briefingDate, r.briefingDate)}</span>
                  <span style={{ color: NX.dim, flexShrink: 0, width: 50, textTransform: 'capitalize' }}>{r.mode}</span>
                  <span style={{ color: NX.dim, flexShrink: 0, width: 110 }}>{r.redCount}R / {r.amberCount}A / {r.greenCount}G</span>
                  <span style={{ color: meta.color, fontWeight: 600, flexShrink: 0, width: 130 }}>{meta.label}</span>
                  <button onClick={() => forceResend(r)} disabled={resendingId === r.id}
                    title="Sends this employee's briefing right now, regardless of their shift window"
                    style={{ ...btn('ghost'), flexShrink: 0, fontSize: 12, padding: '4px 8px', opacity: resendingId === r.id ? 0.5 : 1 }}>
                    {resendingId === r.id ? 'Sending…' : 'Force Resend'}
                  </button>
                </div>
              );
            })}
          </div>
          {total > LOG_LIMIT && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, paddingTop: 14 }}>
              <button
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - LOG_LIMIT))}
                style={{ ...btn('ghost'), opacity: offset === 0 ? 0.4 : 1, cursor: offset === 0 ? 'default' : 'pointer' }}>
                ← Prev
              </button>
              <span style={{ fontSize: 12, color: NX.dim }}>
                Page {currentPage} of {totalPages}
              </span>
              <button
                disabled={offset + LOG_LIMIT >= total}
                onClick={() => setOffset(offset + LOG_LIMIT)}
                style={{ ...btn('ghost'), opacity: offset + LOG_LIMIT >= total ? 0.4 : 1, cursor: offset + LOG_LIMIT >= total ? 'default' : 'pointer' }}>
                Next →
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
