// Weekly Digest - admin settings (Sep 28 2026). Separate from the Daily
// Briefing (backend weekly_digest.py): one email per person per week listing
// their overdue tasks with due dates and an Extend Due Date button, plus
// "Needs Your Attention" - the Daily Briefing's Action Required items (Sep 29). Neil's
// default is every Monday, 2 hours before the person's shift, and it is meant
// to just work - these settings exist to test it and switch it on, not for
// every employee to tune. Same Global-Admin bar, off/test/live modes and
// "confirm before going live" speed bump as DailyBriefingSettings.jsx.
//
// The Settings save pattern (Oct 23 2026): Mode, the send day, the no-shift
// switch, time and zone, and the Outlook Card save the moment they change
// (going Live asks first), with a toast, and roll back when the save fails;
// the typed fields - the minutes before the shift and the test recipients -
// are a draft with one Save row under them.
import { useEffect, useMemo, useState } from 'react';
import { LoadingState } from './AsyncState';
import { CalendarDays, Send, AlertTriangle, ShieldAlert, RefreshCw, CheckCircle2, XCircle, MinusCircle } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { useRole } from '../contexts/RoleContext';
import { NX, FONT, btn, input as inputStyle } from '../tasks/theme';
import { formatDate, formatTime } from '../lib/datetime';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';
import SaveRow from './SaveRow';
import { Switch } from './settings/SettingsUI';
import { SettingCard, SwitchRow } from './settings/SettingsUI';

const fieldLabel = { display: 'block', fontSize: 13, fontWeight: 600, color: NX.dim, marginBottom: 6 };

const MODES = [
  { key: 'off', label: 'Off', hint: 'Scans and logs on the send day, but never sends mail.' },
  { key: 'test', label: 'Test', hint: 'Builds every employee’s real Weekly Briefing, but sends each one to the test recipients below.' },
  { key: 'live', label: 'Live', hint: 'Sends each employee their own Weekly Briefing, to their own inbox.' },
];
// ISO weekday numbers, as stored by the backend (1 = Monday .. 7 = Sunday).
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
// Same bounds as the backend (daily_briefing.validate_timing).
const LEAD_MIN = 30;
const LEAD_MAX = 360;
const SLOTS = Array.from({ length: 48 }, (_, i) => `${String(i >> 1).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
let ZONES = [];
try { ZONES = Intl.supportedValuesOf('timeZone'); } catch { /* older browser: current zone only */ }
const withCurrent = (list, v) => (v && !list.includes(v) ? [v, ...list] : list);
const splitList = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const typedOf = (c) => ({ recipients: (c.test_recipients || []).join(', '), leadMinutes: String(c.leadMinutes ?? 120) });

// `toastOk` / `toastErr` (optional): the Settings shell's toasts; without
// them the panel says so on a line of its own.
export default function WeeklyDigestSettings({ toastOk, toastErr }) {
  const { can, isGlobalAdmin } = useRole();
  // Mode and the test recipients are the whole organization's (Neil,
  // 11/02/2026): a Super Administrator's to change.
  const modeLocked = !isGlobalAdmin;
  const [tab, setTab] = useState('settings');   // settings | log
  const [cfg, setCfg] = useState(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    api.getWeeklyDigestConfig().then(setCfg).catch((e) => setErr(e.message || String(e)));
  }, []);

  const typedSaved = useMemo(() => (cfg ? typedOf(cfg) : null), [cfg]);
  const { draft, patch: editDraft, dirty, reset } = useDraft(typedSaved);
  const say = (ok, text) => {
    const fn = ok ? toastOk : toastErr;
    if (fn) fn(text); else setNotice({ ok, text });
  };
  const instant = async (patch, what) => {
    const prev = cfg;
    setCfg((c) => ({ ...c, ...patch }));
    try {
      setCfg(await api.updateWeeklyDigestConfig(patch));
      say(true, `${what} saved.`);
    } catch (e) {
      setCfg(prev);
      say(false, e.message || `Could not save ${what.toLowerCase()}.`);
    }
  };
  // Only a switch INTO live asks (same rule as the daily settings).
  const pickMode = async (mode) => {
    if (mode === cfg.mode || modeLocked) return;
    if (mode === 'live') {
      const ok = await dialog.confirm(
        'Everyone with an overdue task or other work waiting gets their Weekly Briefing on the next send day. Check Test mode with a few real people first.',
        { title: 'Send to Every Employee?', confirmText: 'Turn On Live', danger: true },
      );
      if (!ok) return;
    }
    instant({ mode }, 'Mode');
  };

  const save = async () => {
    if (!dirty || saving) return false;
    const lead = Number(draft.leadMinutes);
    if (!Number.isInteger(lead) || lead < LEAD_MIN || lead > LEAD_MAX) {
      setErr(`Minutes before shift must be a whole number from ${LEAD_MIN} to ${LEAD_MAX}.`);
      return false;
    }
    const body = {};
    if (!modeLocked && draft.recipients !== typedSaved.recipients) body.test_recipients = splitList(draft.recipients);
    if (draft.leadMinutes !== typedSaved.leadMinutes) body.leadMinutes = lead;
    setSaving(true); setErr('');
    try {
      setCfg(await api.updateWeeklyDigestConfig(body));
      say(true, 'Weekly Briefing saved.');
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
        Administrator access is required to view Weekly Briefing settings.
      </div>
    );
  }
  if (!cfg || !draft) return err ? <div style={{ padding: 24, fontSize: 13, color: NX.dim }}>{err}</div> : <LoadingState />;

  return (
    <div style={{ fontFamily: FONT, color: NX.ink }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
        <CalendarDays size={18} style={{ color: NX.dim }} />
        <div style={{ fontSize: 18, fontWeight: 700 }}>Weekly Briefing</div>
      </div>
      <div style={{ fontSize: 13, color: NX.dim, marginBottom: 14 }}>
        One email a week listing each employee's overdue tasks with their due dates, and a button to extend each
        one, plus everything else still waiting on them (approvals, time off to decide, time sheet, items, tickets,
        documents to sign). Managers also see which of their reports have overdue work. Separate from the Daily Briefing.
      </div>
      <div className="scroll-tabs" style={{ display: 'flex', gap: 4, marginBottom: 18, borderBottom: `1px solid ${NX.border}` }}>
        {[['settings', 'Settings'], ['log', 'Delivery Log']].map(([k, lab]) => (
          <button key={k} onClick={() => setTab(k)} style={{
            ...btn('ghost'), fontSize: 13, fontWeight: 600, padding: '8px 12px', borderRadius: 0,
            color: tab === k ? NX.blueInk : NX.dim, borderBottom: `2px solid ${tab === k ? NX.blue : 'transparent'}`,
          }}>{lab}</button>
        ))}
      </div>

      {tab === 'log' ? <DigestDeliveryLog /> : (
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
              <input type="radio" name="weekly-digest-mode" checked={cfg.mode === m.key} disabled={modeLocked}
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
              Everyone with an overdue task or other work waiting gets their Weekly Briefing on the next send day. Switch to Test or Off to stop it.
            </div>
          </div>
        </div>
      )}

      <div style={{ marginBottom: 16, fontSize: 13 }}>
        <label style={fieldLabel}>Send Day</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          Every
          <select aria-label="Send day" value={cfg.sendDay || 1}
            onChange={(e) => instant({ sendDay: Number(e.target.value) }, 'Send day')} style={{ ...inputStyle, width: 'auto' }}>
            {DAYS.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}
          </select>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <Switch checked={cfg.includeNoShift !== false} label="Send When There Is No Shift That Day"
              onChange={(on) => instant({ includeNoShift: on }, 'No-shift sending')} />
            No shift that day: send at
          </label>
          <select aria-label="Fallback send time" disabled={cfg.includeNoShift === false} value={cfg.defaultSendTime || '08:00'}
            onChange={(e) => instant({ defaultSendTime: e.target.value }, 'Send time')} style={{ ...inputStyle, width: 'auto' }}>
            {withCurrent(SLOTS, cfg.defaultSendTime).map((t) => <option key={t} value={t}>{formatTime(`2000-01-01T${t}:00`)}</option>)}
          </select>
          <select aria-label="Default time zone" disabled={cfg.includeNoShift === false} value={cfg.defaultTimeZone || 'America/Los_Angeles'}
            onChange={(e) => instant({ defaultTimeZone: e.target.value }, 'Time zone')} style={{ ...inputStyle, width: 'auto' }}>
            {withCurrent(ZONES, cfg.defaultTimeZone || 'America/Los_Angeles').map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}
          </select>
        </div>
        <div style={{ fontSize: 12, color: NX.dim, marginTop: 6 }}>
          The default is Monday, 120 minutes before each shift, in the shift's own time zone. People with no shift
          that day get it at the time above in their shift time zone, else the one picked here.
        </div>
      </div>

      <div style={{ marginBottom: 16 }}>
        <SettingCard>
          <SwitchRow id="weekly-digest-card" title="Outlook Card"
            desc="Approve and reject in Outlook, on top of the Weekly Briefing. The card refreshes each time the email is opened, so anything already decided drops off. Shown only on a person's own copy, in Outlook, where Actionable Messages are set up - everyone else gets the email alone."
            checked={cfg.outlookCard !== false}
            onChange={(on) => instant({ outlookCard: on }, 'Outlook card')} />
        </SettingCard>
      </div>

      {/* The typed fields, with the one Save row under them. */}
      <div style={{ borderTop: `1px solid ${NX.border}`, paddingTop: 16 }}>
        <div style={{ marginBottom: 16, fontSize: 13 }}>
          <label style={fieldLabel}>Timing</label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <input type="number" min={LEAD_MIN} max={LEAD_MAX} step={5} aria-label="Minutes before shift start"
              value={draft.leadMinutes} onChange={(e) => editDraft({ leadMinutes: e.target.value })}
              style={{ ...inputStyle, width: 80 }} />
            minutes before the person's shift starts
          </div>
        </div>

        {(cfg.mode === 'test' || draft.recipients !== typedSaved.recipients) && (
          <div style={{ marginBottom: 4 }}>
            <label style={fieldLabel} htmlFor="weekly-digest-recipients">Test Recipients</label>
            <input id="weekly-digest-recipients" value={draft.recipients} onChange={(e) => editDraft({ recipients: e.target.value })} readOnly={modeLocked}
              placeholder="you@company.com, another@company.com" style={inputStyle} />
            <div style={{ fontSize: 12, color: NX.dim, marginTop: 4 }}>
              Comma-separated. Each employee's Weekly Briefing is built from their own tasks and sent here instead, with a
              "[TEST -&gt; original]" subject prefix.
            </div>
          </div>
        )}

        {err && <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: NX.redInk, margin: '12px 0 0' }}>
          <AlertTriangle size={13} /> {err}
        </div>}

        <SaveRow dirty={dirty} busy={saving} onSave={save} onDiscard={() => { reset(); setErr(''); }}
          note={cfg.mode === 'test' ? 'Saves the minutes before shift start and the test recipients.' : 'Saves the minutes before shift start.'} />
      </div>

      <SendTestDigest testRecipients={cfg.test_recipients || []} />
      </>
      )}
    </div>
  );
}

// Send Test Digest (Sep 28): build any employee's real digest right now and
// mail it to the test recipients (else the admin), in any mode and on any day,
// without logging - so testing never stands in for their real weekly send.
// A copy for someone else carries no act-as-them links (Extend, Comment...);
// send your OWN digest to try Extend Due Date.
function SendTestDigest({ testRecipients }) {
  const [people, setPeople] = useState([]);
  const [who, setWho] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);   // { ok, text }

  useEffect(() => {
    let alive = true;
    // Curated Nexus People list (CLAUDE.md), never M365/GAL-derived.
    api.getPeopleDirectory().then((rows) => {
      if (!alive) return;
      setPeople((rows || []).map((u) => ({ email: (u.email || '').toLowerCase(), name: u.name || u.display_name || u.email }))
        .filter((p) => p.email));
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const send = async () => {
    const email = who.trim();
    if (!email) return;
    setBusy(true); setResult(null);
    try {
      const r = await api.sendTestWeeklyDigest(email);
      const where = (r.recipients || []).join(', ');
      if (!r.sent) setResult({ ok: true, text: `${r.employeeEmail} has nothing overdue or waiting right now, so there is nothing to send.` });
      else setResult({ ok: true, text: `Sent ${r.employeeEmail}'s Weekly Briefing (${r.overdueCount} overdue${r.pendingCount ? `, ${r.pendingCount} needing attention` : ''}${r.teamCount ? `, ${r.teamCount} team` : ''}) to ${where}.` });
    } catch (e) { setResult({ ok: false, text: e.message || String(e) }); }
    finally { setBusy(false); }
  };

  return (
    <div data-nx-noguard="" style={{ marginTop: 24, paddingTop: 16, borderTop: `1px solid ${NX.border}` }}>
      <label style={fieldLabel} htmlFor="weekly-digest-test-who">Send Test Weekly Briefing</label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <input id="weekly-digest-test-who" list="weekly-digest-people" value={who} onChange={(e) => setWho(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') send(); }}
          placeholder="Employee email" style={{ ...inputStyle, width: 280, maxWidth: '100%' }} />
        <datalist id="weekly-digest-people">
          {people.map((p) => <option key={p.email} value={p.email}>{p.name}</option>)}
        </datalist>
        <button style={{ ...btn('outline'), opacity: busy || !who.trim() ? 0.6 : 1 }} onClick={send} disabled={busy || !who.trim()}>
          <Send size={14} /> {busy ? 'Sending…' : 'Send Test'}
        </button>
      </div>
      <div style={{ fontSize: 12, color: NX.dim, marginTop: 6 }}>
        Builds this person's real Weekly Briefing now and sends it to {testRecipients.length ? testRecipients.join(', ') : 'you'}, whatever
        the mode or day. Nothing is logged and nobody else is emailed. Only a test of your own Weekly Briefing includes Extend Due Date and
        the other task buttons, since those act as the person.
      </div>
      {result && (
        <div role="status" style={{ fontSize: 13, marginTop: 8, fontWeight: 600, color: result.ok ? 'var(--nx-tag-green-fg)' : NX.redInk }}>
          {result.text}
        </div>
      )}
    </div>
  );
}

// A blank sentAt means one of three things; mode and the counts tell them apart.
function statusOf(row) {
  if (row.sentAt) return { label: 'Sent', color: 'var(--nx-tag-green-fg)', Icon: CheckCircle2 };
  if (row.mode === 'off') return { label: 'Off (Scan Only)', color: NX.dim, Icon: MinusCircle };
  // The log counts overdue work only; a digest with only "Needs Your Attention" items
  // that went out shows as Sent above.
  if (!((row.overdueCount || 0) + (row.teamCount || 0))) return { label: 'Nothing to Send', color: NX.dim, Icon: MinusCircle };
  return { label: 'Send Failed', color: NX.red, Icon: XCircle };
}

const LOG_LIMIT = 25;

function DigestDeliveryLog() {
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(0);
  const [emailFilter, setEmailFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [resendingId, setResendingId] = useState('');
  // Bumped to re-fetch (Refresh, Enter in the filter, after a resend). The
  // filter is read when a fetch starts, not on every keystroke.
  const [reloadKey, setReloadKey] = useState(0);
  const load = () => setReloadKey((k) => k + 1);

  useEffect(() => {
    let live = true;
    api.getWeeklyDigestLog({ ...(emailFilter ? { employee_email: emailFilter.trim() } : {}), limit: LOG_LIMIT, offset })
      .then(({ rows: r, total: t }) => { if (live) { setRows(r); setTotal(t); } })
      .catch((e) => { if (live) { setErr(e.message || String(e)); setRows([]); setTotal(0); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offset, reloadKey]);

  const resend = async (row) => {
    const ok = await dialog.confirm(
      `Send ${row.employeeEmail}'s weekly digest right now?` +
      (row.sentAt ? ' This week already went out, so they will get a second email.' : '') +
      ' It does not wait for the send day or their shift, and does not change anyone else\'s schedule.',
      { title: 'Force Resend', confirmText: 'Send Now' },
    );
    if (!ok) return;
    setResendingId(row.id); setNote(''); setErr('');
    try {
      const res = await api.forceResendWeeklyDigest(row.id);
      if (res.sentNow) setNote(`Sent ${row.employeeEmail}'s weekly digest.`);
      else if (res.mode === 'off') setNote('Cleared, but Mode is Off - nothing was sent. Switch to Test or Live first.');
      else if (!res.hadContent) setNote(`${row.employeeEmail} has nothing overdue or waiting right now - no email needed.`);
      else setErr('Cleared, but the send did not go through.');
      load();
    } catch (e) { setErr(e.message || String(e)); }
    finally { setResendingId(''); }
  };

  const currentPage = Math.floor(offset / LOG_LIMIT) + 1;
  const totalPages = Math.max(1, Math.ceil(total / LOG_LIMIT));

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        <input value={emailFilter} onChange={(e) => setEmailFilter(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { setOffset(0); load(); } }}
          placeholder="Filter by employee email…" style={{ ...inputStyle, width: 260, maxWidth: '100%' }} />
        <button style={btn('ghost')} onClick={() => { setOffset(0); load(); }} title="Refresh" aria-label="Refresh"><RefreshCw size={14} /></button>
        {err && <span style={{ fontSize: 13, color: NX.redInk }}>{err}</span>}
        {note && <span role="status" style={{ fontSize: 13, color: 'var(--nx-tag-green-fg)', fontWeight: 600 }}>{note}</span>}
      </div>
      {rows === null ? (
        <LoadingState compact />
      ) : rows.length === 0 ? (
        <div style={{ fontSize: 13, color: NX.dim, padding: 16, textAlign: 'center' }}>No weekly scans logged yet.</div>
      ) : (
        <>
          <div style={{ border: `1px solid ${NX.border}`, borderRadius: 10, overflow: 'hidden' }}>
            {rows.map((r) => {
              const meta = statusOf(r);
              return (
                <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderBottom: `1px solid ${NX.border2}`, fontSize: 13, flexWrap: 'wrap' }}>
                  <meta.Icon size={14} style={{ color: meta.color, flexShrink: 0 }} />
                  <span style={{ flex: 1, minWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.employeeEmail}>{r.employeeEmail}</span>
                  <span style={{ color: NX.dim, flexShrink: 0 }} title="Week starting">{formatDate(r.weekStart)}</span>
                  <span style={{ color: NX.dim, flexShrink: 0, width: 50, textTransform: 'capitalize' }}>{r.mode}</span>
                  <span style={{ color: NX.dim, flexShrink: 0 }}>
                    {r.overdueCount} overdue{r.teamCount ? ` / ${r.teamCount} team` : ''}
                  </span>
                  <span style={{ color: meta.color, fontWeight: 600, flexShrink: 0, width: 120 }}>{meta.label}</span>
                  <button onClick={() => resend(r)} disabled={resendingId === r.id}
                    title="Sends this employee's weekly digest right now"
                    style={{ ...btn('ghost'), flexShrink: 0, fontSize: 12, padding: '4px 8px', opacity: resendingId === r.id ? 0.5 : 1 }}>
                    {resendingId === r.id ? 'Sending…' : 'Force Resend'}
                  </button>
                </div>
              );
            })}
          </div>
          {total > LOG_LIMIT && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, paddingTop: 14 }}>
              <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - LOG_LIMIT))}
                style={{ ...btn('ghost'), opacity: offset === 0 ? 0.4 : 1 }}>← Prev</button>
              <span style={{ fontSize: 12, color: NX.dim }}>Page {currentPage} of {totalPages}</span>
              <button disabled={offset + LOG_LIMIT >= total} onClick={() => setOffset(offset + LOG_LIMIT)}
                style={{ ...btn('ghost'), opacity: offset + LOG_LIMIT >= total ? 0.4 : 1 }}>Next →</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
