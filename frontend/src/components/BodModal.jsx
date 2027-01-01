import { useState, useEffect, useRef } from 'react';
import { useMsal } from '@azure/msal-react';
import { Sunrise, Sunset, Coffee, Play, X, Send, MessageSquare } from 'lucide-react';
import { api } from '../api';
import { bodDurable, newBodId } from '../lib/bodQueue';
import { msalInstance } from '../msalInstance';
import { formatTime, formatDate } from '../lib/datetime';
import { getPosition, PUNCH_GEO_MS } from '../lib/geoPosition';
import { locationPermission } from '../lib/punchLocation';
import { useRole } from '../contexts/RoleContext';
import { cleanName, emailToName } from '../lib/utils';
import { useUnsavedGuard } from '../lib/useUnsavedGuard';
import UnsavedChangesPrompt from './UnsavedChangesPrompt';
import { Spinner } from './AsyncState';
import DictateButton from './DictateButton';

// ── Beginning / End-of-day / Break message ────────────────────────────────────
// BOD on first punch-in, EOD on punch-out, BREAK when stepping away. The message
// posts to a Teams GROUP CHAT from the employee's OWN ACCOUNT and is recorded in
// Nexus. Each person posts to exactly ONE chat - the one an admin bound to their
// group (Settings > Global Settings > Shifts > Groups). Employees never pick from a
// list; if their group has no bound chat, the message is recorded in Nexus only.
// Prompts skip only via the "already sent" tick, so nobody silently skips and
// nobody is nagged twice.

const MODES = {
  bod: {
    title: 'Beginning of Day', Icon: Sunrise, color: '#f59e0b', tag: 'BOD',
    sub: "First punch-in today - tell the team what's on your plate.",
    msgLabel: 'Message (Optional)', msgPlaceholder: 'Good morning! Starting my day…',
    tasksLabel: "Today's tasks (one per line)", tasksHead: 'Tasks',
    tasksPlaceholder: 'Finish the Lakeline report\nCall the Riverside vendor\nReview Q2 numbers',
    cta: 'Send & start the day', ackLabel: 'I already sent my login (BOD) message', optionalMessage: true,
  },
  eod: {
    title: 'End of Day', Icon: Sunset, color: 'var(--dk-purple-ink, #7c3aed)', tag: 'EOD',
    sub: 'Wrapping up - post your summary and the tasks you worked on.',
    msgLabel: 'Summary (Optional)', msgPlaceholder: 'Wrapping up - good progress today.',
    tasksLabel: 'Tasks (one per line)', tasksHead: 'Tasks (Completed)',
    tasksPlaceholder: 'Lakeline report\nRiverside vendor call\nQ2 numbers review',
    cta: 'Send & clock out', ackLabel: 'I already sent my logout (EOD) message', optionalMessage: true,
  },
  break: {
    title: 'Going on break', Icon: Coffee, color: 'var(--dk-amber-ink, #b45309)', tag: 'BREAK', reasonOnly: true,
    sub: 'Let the team know - this posts "I\'m on a break for …" to your chat.',
    msgLabel: 'Reason', msgPlaceholder: 'Lunch',
    cta: 'Start break & notify', noSkip: true,
  },
  break_end: {
    title: 'Resuming work', Icon: Play, color: 'var(--wk-brand-ink)', tag: 'BREAK END', reasonOnly: true,
    sub: 'Let the team know - this posts "I\'m back from break, resuming work." to your chat.',
    msgLabel: 'Note (optional)', msgPlaceholder: '',
    cta: 'End break & notify', optionalMessage: true, noSkip: true,
  },
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const FL = { fontSize: 11, fontWeight: 700, color: 'var(--muted)', letterSpacing: '.05em', textTransform: 'uppercase', display: 'block', marginBottom: 5 };

// "24th", "1st", "22nd", "3rd" - the 11/12/13 exceptions fall through to "th".
const ordinal = (n) => {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
};
const todayLocalKey = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

// The calendar day an instant falls on for the person reading it. `completed_at`
// is stored UTC (task_util.now_iso), so a task finished at 5pm Pacific carries a
// next-day UTC date - comparing the raw strings would drop it from the EOD post
// that same evening, which is the one post it belongs in.
const localDayKey = (value) => {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const startOfLocalDay = (now = new Date()) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

// When the shift being ended began, from /timeclock/status's punch history.
//
// A calendar day is the wrong unit here: close a task at 11:55pm and punch out
// at 2:30am and the work is one shift across two dates. The timeclock already
// takes this view - _day_summaries pairs punches "across the FULL sequence (not
// per calendar day) so an overnight shift counts as one segment on the day it
// STARTED" - so the EOD post has to as well, or it silently drops the last
// hours of every late shift.
//
// Walks the punches in order and keeps the `in` that opened the run. Breaks do
// not end a shift, only `out` does. Returns the OPEN shift's start when one is
// running, otherwise the last completed shift's - the modal is raised before
// the punch from the Time Clock screen and after it from the floating widget,
// and both must resolve to the same shift.
export function shiftStartFrom(status) {
  const punches = Object.values(status?.days || {})
    .flatMap((d) => d?.punches || [])
    .filter((p) => p && p.at)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  let open = null, lastClosed = null;
  for (const p of punches) {
    if (p.kind === 'in') { if (!open) open = p.at; }
    else if (p.kind === 'out') { lastClosed = open || lastClosed; open = null; }
  }
  return open || lastClosed || '';
}

// Titles of the tasks this person finished during the shift they are ending,
// for the EOD post's Completed section (Sagar, Sept 1 2026 - "so they don't
// have to type it again").
//
// Assigned to them AND closed since `since`: the same ownership test the
// pending suggestion below uses, so the two sections describe one person's day.
// A task someone else closed on their behalf still counts - it came off their
// plate, which is what the team is being told.
//
// Tasks with no `completedAt` are skipped rather than assumed to be recent.
// Rows completed before that column existed carry nothing, and quietly dating
// them now would put months of finished work in one evening's post.
export function completedSinceTitles(rows, email, since) {
  const me = (email || '').toLowerCase();
  const from = since instanceof Date ? since.getTime() : new Date(since).getTime();
  if (!me || !since || Number.isNaN(from)) return [];
  return (rows || [])
    .filter((t) => {
      if (!t.completed || (t.assigneeId || '').toLowerCase() !== me) return false;
      const at = new Date(t.completedAt).getTime();
      return t.completedAt && !Number.isNaN(at) && at >= from;
    })
    .map((t) => (t.title || '').trim())
    .filter(Boolean);
}

// The window the EOD post covers: whichever came first, the shift's punch-in or
// midnight. Two different people are wrong under either bound alone - the one
// who works past midnight loses the evening's work to a calendar reset, and the
// one who ticked something off at 8:50am before punching in at 9 loses that.
// Taking the earlier of the two covers both, and the only cost is that a task
// closed before a late-morning start still shows up, which is true anyway.
export function eodWindowStart(status, now = new Date()) {
  const shift = new Date(shiftStartFrom(status)).getTime();
  const midnight = startOfLocalDay(now);
  return new Date(Number.isNaN(shift) ? midnight : Math.min(shift, midnight)).toISOString();
}

// Phones skip the BOD/EOD message far more than desktop users do, so on a
// mobile viewport the "Skip" escape hatch (and the ack-to-skip checkbox that
// only exists to gate it) is hidden entirely - the message must be sent.
// Dictating a list (Neil, Oct 30 2026): each spoken phrase is its own line,
// capitalized, under whatever is already there - the post reads one task per line.
export function addSpokenLine(list, phrase) {
  const said = String(phrase || '').trim();
  if (!said) return list;
  const line = said.charAt(0).toUpperCase() + said.slice(1);
  const kept = String(list || '').replace(/\s+$/, '');
  return kept ? `${kept}\n${line}` : line;
}
// One task per line. The post numbers them, so a typed "1. " or "2) " goes - but
// never a number the task starts with ("3 vendor calls", "10/12 site visit").
export const taskLinesOf = (s) => s.split('\n').map(t => t.trim().replace(/^\d+(?:[.:]\s+|\)\s*)/, '')).filter(Boolean);
const DRAFT_MS = 12 * 3600 * 1000;
const LABEL_ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 5 };

const isMobileViewport = () => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches;

// `scheduleAt` (a Date, EOD only - the private Schedule Punch Out): the post is
// written for that time and held by the server until then, when it punches out.
export default function BodModal({ mode = 'bod', required = false, onSent, onSkip, onClose, toastOk, toastErr, scheduleAt = null }) {
  const M = scheduleAt
    ? { ...MODES.eod, title: 'Schedule Punch Out', cta: `Schedule for ${formatTime(scheduleAt)}`,
        sub: `Your End of Day goes to Teams and you punch out at ${formatTime(scheduleAt)} on ${formatDate(scheduleAt)}.` }
    : MODES[mode] || MODES.bod;
  const { accounts } = useMsal();
  const { actingAs, realEmail } = useRole();
  // Act As (Jul 2026): while impersonating, the post is still attributed to and
  // sent as the TARGET employee (see act_as.py), but the real person at the
  // keyboard must stay visible to the team - so an "Entered by …" line is
  // appended naming the real actor. accounts[0] is always the REAL signed-in
  // account (MSAL is untouched by the Act As overlay), so its name is who was
  // really acting, not the target being impersonated.
  const actingEnteredByName = actingAs
    ? cleanName(accounts[0]?.name) || emailToName(realEmail)
    : '';
  // Draft persistence: the app can reload itself to recover from a deploy that
  // replaced its code chunks (public/guard.js). sessionStorage survives that
  // same-tab reload, so what someone typed after punching in is restored instead
  // of lost. Cleared once the message is sent or explicitly skipped.
  const DRAFT_KEY = `nexus:bodDraft:${mode}`;
  // This workday's only: a prompt closed unsent used to hand Monday's list to
  // Tuesday's post. Twelve hours, not the calendar day - a night shift crosses it.
  const _draft0 = (() => { try { const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || '{}'); return Date.now() - (d.savedAt || 0) < DRAFT_MS ? d : {}; } catch { return {}; } })();
  const clearDraft = () => { try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* storage blocked */ } };
  const [message, setMessage] = useState(_draft0.message || '');
  const [tasks, setTasks] = useState(_draft0.tasks || '');
  const [pending, setPending] = useState(_draft0.pending || '');   // EOD only - empty = no section in the post
  const [pendingSugg, setPendingSugg] = useState(''); // open Nexus tasks, offered via one-click insert
  const [doneSugg, setDoneSugg] = useState('');       // tasks closed this shift, filled in for them
  const [bound, setBound] = useState(null);          // { id, name } from the group binding
  const [chatErr, setChatErr] = useState(false);     // lookup FAILED (couldn't check) - not the same as "no binding"
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [ack, setAck] = useState(false);
  // One id per composed message, kept with the draft: every send attempt of
  // this message (retries, a replay after the tab reloads) carries the same
  // id, and the server records it at most once (bodQueue.js).
  const [msgId] = useState(() => _draft0.id || newBodId());
  const [isMobile, setIsMobile] = useState(isMobileViewport);
  // Location tag beside the time (Pranshu, 10/14): Remote / the site / Off-Site
  // Punch. Started on open so the GPS wait overlaps the typing, not the send.
  const whereRef = useRef(null);
  // Schedule Punch Out: where they are now - the clock-out is stamped with it (Neil, 12/01/2026, via Pranshu).
  const placeRef = useRef({});
  const messageRef = useRef(null);
  useEffect(() => {
    if (mode !== 'bod' && mode !== 'eod') return;
    // Oct 20 (some posts had no tag): BOD and EOD both get the full wait and
    // reuse the punch's own fix from the last 15 minutes when a fresh one is
    // slow (desktop Wi-Fi), and no fix at all now reads "Location Off" /
    // "No Location" like the Time Sheet instead of a blank.
    whereRef.current = getPosition(PUNCH_GEO_MS.in, { fallbackMaxAgeMs: 15 * 60 * 1000 })
      .then(async (pos) => {
        const off = !pos && (await locationPermission()) === 'denied';
        placeRef.current = pos ? { lat: String(pos.lat), lng: String(pos.lng), accuracy_m: Math.round(pos.accuracy_m || 0) } : { location_off: off };
        return api.timeWhere(pos, off);
      })
      .then((r) => r?.label || '').catch(() => '');
  }, [mode]);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)');
    const onChange = () => setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Persist the draft on every keystroke so a recovery reload can't lose it.
  // The filled-in list is not theirs until they edit it: it is read fresh instead.
  useEffect(() => {
    try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ id: msgId, savedAt: Date.now(), message, tasks: tasks === doneSugg ? '' : tasks, pending })); }
    catch { /* storage blocked */ }
  }, [message, tasks, pending, doneSugg, DRAFT_KEY]);

  // On open: resolve the ONE chat an admin bound to this person's group. Every
  // field starts EMPTY on purpose - pre-filling (yesterday's text, open tasks)
  // kept getting posted untouched (Jul 25). The person's open Nexus tasks are
  // fetched as a SUGGESTION they can insert with one click, never auto-posted.
  useEffect(() => {
    let live = true;
    (async () => {
      // Retry the lookup - a single blip used to fall straight through to "no team
      // chat" and (worse) the BOD then posted nowhere. The post itself is now
      // server-resolved regardless; this is just for an accurate label.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const my = await api.timeMyChat();
          if (!live) return;
          // A group chat, or a channel in a team (Oct 6) - the server says which.
          if (my?.chatId) setBound({ id: my.chatId, name: my.targetType === 'channel' ? `${my.teamName || 'Team'} › ${my.chatName}` : my.chatName,
            channelName: my.chatName, type: my.targetType || 'chat', teamId: my.teamId || '', teamName: my.teamName || '' });
          setChatErr(false); setLoading(false);
          return;
        } catch (_) {
          if (attempt < 2) await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
        }
      }
      if (!live) return;
      setChatErr(true); setLoading(false);   // couldn't check - server still routes on send
    })();
    if (mode === 'eod') {
      // Status alongside the tasks: it carries the punch history the completed
      // list is windowed on. It must never block the suggestion, so a failed
      // lookup resolves to null and the window falls back to midnight.
      // Open tasks and today's done ones: the recent part is enough (11/05/2026) - the full list was 16 MB.
      Promise.all([api.getTasksDelta('', 'recent').then((r) => r?.tasks || []), api.timeStatus().catch(() => null)]).then(([rows, status]) => {
        if (!live) return;
        const email = (msalInstance.getActiveAccount()?.username || '')
          .toLowerCase().replace('@greensg.onmicrosoft.com', '@greensglobal.com');
        const open = (rows || []).filter(t => (t.assigneeId || '').toLowerCase() === email && !t.completed);
        setPendingSugg(open.slice(0, 12).map(t => t.title).filter(Boolean).join('\n'));
        // What they closed this shift, written into the Completed box for them.
        // Unlike the pending suggestion this one is FILLED IN rather than
        // offered, because it is a record of what already happened rather than
        // a guess at what matters - the reason the earlier "don't pre-fill"
        // rule (Jul 25) existed was stale, speculative text being posted
        // untouched, and a list of today's finished work cannot go stale
        // within today. It is a plain textarea, so it can be edited or emptied.
        const done = completedSinceTitles(rows, email, eodWindowStart(status)).slice(0, 12);
        const joined = done.join('\n');
        setDoneSugg(joined);
        // Never over-write. A restored draft, or anything typed while the
        // fetch was in flight, wins - having your own words replaced by an
        // automatic list is worse than not being helped at all.
        if (joined) setTasks((prev) => (prev.trim() ? prev : joined));
      }).catch(() => {});
    }
    return () => { live = false; };
  }, [mode]);

  function buildHtml(where = '') {
    // The message itself stays first-person as the EMPLOYEE ("I'm on a
    // break…") - that's whose punch this is. This line must therefore name
    // who actually typed it, not read as if the admin were the one on break.
    const onBehalf = actingEnteredByName ? `<br/><i>Entered by ${esc(actingEnteredByName)}</i>` : '';
    if (mode === 'break_end') return `I'm back from break, resuming work.${message.trim() ? ` ${esc(message.trim())}` : ''}${onBehalf}`;
    if (M.reasonOnly) return `I'm on a break${message.trim() ? ` for ${esc(message.trim())}` : ''}.${onBehalf}`;
    // Three-line header (spec, Jul 24):
    //   End of Day
    //   Fri, July 24th, 2026
    //   12:50 AM
    const now = scheduleAt || new Date();
    const ordinal = (n) => { const v = n % 100; return n + (['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th'); };
    // Locale pinned to en-US so the post reads the same for everyone regardless
    // of the sender's browser locale. Date line format: "Fri, July 24th, 2026".
    const dateStr = `${now.toLocaleDateString('en-US', { weekday: 'short' })}, ${now.toLocaleDateString('en-US', { month: 'long' })} ${ordinal(now.getDate())}, ${now.getFullYear()}`;
    const timeStr = formatTime(now);
    const numbered = (lines) => lines.map((t, i) => `${i + 1}. ${esc(t)}`).join('<br/>');
    const taskLines = taskLinesOf(tasks);
    const pendingLines = mode === 'eod' ? taskLinesOf(pending) : [];
    return `<b>${scheduleAt ? MODES.eod.title : M.title}</b><br/>${dateStr}<br/>${timeStr}${where ? ` (${esc(where)})` : ''}${onBehalf}<br/><br/>${esc(message)}`
      + (taskLines.length ? `<br/><br/><b>${M.tasksHead}</b><br/>${numbered(taskLines)}` : '')
      + (pendingLines.length ? `<br/><br/><b>Pending Tasks</b><br/>${numbered(pendingLines)}` : '');
  }

  async function send() {
    if (busy) return;
    if (!message.trim() && !M.optionalMessage) { toastErr(M.reasonOnly ? 'Add a short reason.' : `Write a short ${M.title.toLowerCase()} message.`); return; }
    setBusy(true);
    const where = whereRef.current ? await whereRef.current : '';
    const targetId = bound?.id || '';
    const targetName = bound?.name || '';
    // The browser only COMPOSES; the SERVER delivers (teams_post.py) using the
    // session's own 90-day credential and retries until it lands. No client
    // Graph call, so a stale browser token can never lose a post and nothing
    // here can ever raise a Microsoft sign-in mid-punch.
    // Durable: retried while the outcome is unknown, parked and replayed if the
    // server can't be reached at all (bodQueue.js). One dropped request used to
    // lose the message outright - no row, nothing for the server to retry -
    // while the punch seconds later went through (Amy and Vicki, 09/16/2026).
    const r = await bodDurable({
      id: msgId,
      kind: mode, message, tasks, channel_id: targetId, channel_name: bound?.channelName || targetName,
      target_type: bound?.type || 'chat', team_id: bound?.teamId || '', team_name: bound?.teamName || '',
      // ALWAYS send the composed message. If our chat lookup blipped (targetId
      // empty), the SERVER resolves the person's bound chat and posts it - a
      // transient client failure can no longer silently drop the Teams post.
      html: buildHtml(where),
      sent: false, send_error: '',
      tz_offset_min: new Date().getTimezoneOffset(),
      ...(scheduleAt ? { schedule_out_at: scheduleAt.toISOString(), ...placeRef.current } : {}),
    });
    const resp = r.ok ? r.resp : null;
    if (resp?.scheduledOut) toastOk(`Scheduled - you punch out and your End of Day posts at ${formatTime(scheduleAt)} on ${formatDate(scheduleAt)}.`);
    else if (resp?.sent) toastOk(`Posted to ${targetName || 'your chat'} and recorded.`);
    else if (resp?.queued) toastOk(`Recorded - your ${MODES[mode]?.tag || 'Teams'} post to ${targetName || 'your chat'} is on its way.`);
    // ok without sent/queued = no bound chat, or an older backend answered
    // (mid-deploy version skew). The row recorded either way.
    else if (resp?.ok) toastOk('Recorded in Nexus.');
    else if (r.queued) toastErr('Nexus could not be reached - your message is saved on this device and will be sent automatically.');
    else if (r.unreachable) toastErr('Nexus could not be reached and this browser cannot save the message - please post it in Teams yourself.');
    else toastErr(r.error?.message || 'Could not record your message - check your connection and try again.');
    // Clear the saved draft once it's recorded OR parked for replay (the parked
    // copy is the draft now); if it was refused, keep it so reopening restores
    // what they typed.
    if (resp?.ok || resp?.sent || resp?.queued || r.queued) clearDraft();
    setBusy(false);
    if (onSent) onSent(); else onClose();
  }

  const skip = () => { clearDraft(); return onSkip ? onSkip() : onClose(); };

  // An unintentional exit (overlay click, X) used to silently discard
  // whatever was typed - only relevant when !required, since required gates
  // already keep the modal open. `required` is untouched here on purpose.
  const dirty = !required && !!(message.trim() || tasks.trim() || pending.trim());
  const guard = useUnsavedGuard(dirty, onClose, send);

  return (
    // `nx-bod-scrim`: the phone menu steps aside while this is open (style.css).
    <div className="nx-bod-scrim" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1420, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
      onClick={e => { if (e.target === e.currentTarget && !required) guard.requestClose(); }}>
      <div className="nx-popup" style={{ background: 'var(--card)', borderRadius: 16, boxShadow: 'var(--shadow-lg)', fontFamily: 'Inter,sans-serif', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '15px 22px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <M.Icon size={17} style={{ color: M.color }} />
          <div style={{ flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800 }}>{M.title}</h3>
            <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>{M.sub}</p>
          </div>
          <button data-nx-asks="" aria-label="Close" onClick={() => (required ? onClose() : guard.requestClose())} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>

        <div style={{ padding: '16px 22px', display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <div className={M.reasonOnly ? 'nx-fill' : undefined}>
            <div style={LABEL_ROW}>
              <label style={{ ...FL, marginBottom: 0 }}>{M.msgLabel}</label>
              <DictateButton target={messageRef} title="Say It" />
            </div>
            <textarea ref={messageRef} aria-label={M.msgLabel} className="form-input" rows={2} value={message} onChange={e => setMessage(e.target.value)}
              placeholder={M.msgPlaceholder} style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }} />
          </div>
          {!M.reasonOnly && (
            <div className="nx-fill">
              <div style={LABEL_ROW}>
                <label style={{ ...FL, marginBottom: 0 }}>{M.tasksLabel}</label>
                <DictateButton onText={(t) => setTasks((prev) => addSpokenLine(prev, t))} title="Say Each Task" />
              </div>
              <textarea aria-label={M.tasksLabel} className="form-input" rows={4} value={tasks} onChange={e => setTasks(e.target.value)}
                placeholder={M.tasksPlaceholder} style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }} />
              {/* Says where the text came from, so nobody wonders who typed it,
                  and offers it back if they cleared it or the box was already
                  in use when the fetch landed. */}
              {mode === 'eod' && doneSugg && (
                tasks.trim() === doneSugg.trim() ? (
                  <p style={{ margin: '4px 0 0', fontSize: 11, color: 'var(--muted)' }}>
                    Filled in from the {doneSugg.split('\n').length} task{doneSugg.split('\n').length === 1 ? '' : 's'} you closed this shift. Edit freely.
                  </p>
                ) : (
                  <button type="button" onClick={() => setTasks(doneSugg)}
                    style={{ marginTop: 4, border: 'none', background: 'none', padding: 0, cursor: 'pointer',
                             fontSize: 11, fontWeight: 600, color: M.color, fontFamily: 'Inter,sans-serif' }}>
                    + Add the {doneSugg.split('\n').length} task{doneSugg.split('\n').length === 1 ? '' : 's'} I closed today
                  </button>
                )
              )}
            </div>
          )}
          {mode === 'eod' && (
            <div className="nx-fill">
              <div style={LABEL_ROW}>
                <label style={{ ...FL, marginBottom: 0 }}>Pending tasks (one per line)</label>
                <DictateButton onText={(t) => setPending((prev) => addSpokenLine(prev, t))} title="Say Each Pending Task" />
              </div>
              <textarea aria-label="Pending tasks" className="form-input" rows={3} value={pending} onChange={e => setPending(e.target.value)}
                placeholder="Anything still open - leave empty to skip this section"
                style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }} />
              {pendingSugg && !pending.trim() ? (
                <button type="button" onClick={() => setPending(pendingSugg)}
                  style={{ marginTop: 4, border: 'none', background: 'none', padding: 0, cursor: 'pointer',
                           fontSize: 11, fontWeight: 600, color: M.color, fontFamily: 'Inter,sans-serif' }}>
                  + Add my open tasks ({pendingSugg.split('\n').length})
                </button>
              ) : (
                <p style={{ margin: '4px 0 0', fontSize: 11, color: 'var(--muted)' }}>
                  Left empty, this section is left out of the post.
                </p>
              )}
            </div>
          )}
          {/* Target chat - the single chat an admin bound to this person's group */}
          <div>
            <label style={FL}>Posts to</label>
            {loading ? (
              <div style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                <Spinner size={12} /> Finding your team chat…
              </div>
            ) : bound ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '7px 12px', borderRadius: 9, background: 'var(--bg)', fontSize: 13, fontWeight: 700 }}>
                  <MessageSquare size={13} style={{ color: 'var(--wk-brand-ink)' }} /> {bound.name || 'Your team chat'}
                </div>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>Posted as you, with a small "Sent by Nexus" line at the bottom.</span>
              </div>
            ) : chatErr ? (
              // Couldn't confirm the chat here, but the server resolves it on send -
              // so the post still routes. Never claim "no chat" on a mere blip.
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '7px 12px', borderRadius: 9, background: 'var(--bg)', fontSize: 13, fontWeight: 700 }}>
                <MessageSquare size={13} style={{ color: 'var(--wk-brand-ink)' }} /> Your team chat
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                No team chat set up for you yet - your message is recorded in Nexus.
                An admin sets it on your job role under Access &gt; Job Roles.
              </div>
            )}
          </div>
        </div>

        <div style={{ padding: '12px 22px', borderTop: '1px solid var(--line)', display: 'flex', gap: 10, alignItems: 'center' }}>
          {required && M.ackLabel && !M.noSkip && !isMobile && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--muted)', cursor: 'pointer', flex: 1 }}>
              <input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} />
              {M.ackLabel}
            </label>
          )}
          <div style={{ flex: required && M.ackLabel && !M.noSkip && !isMobile ? 'none' : 1 }} />
          {!M.noSkip && !isMobile && !scheduleAt && (
            <button className="secondary-btn" onClick={skip} disabled={required && !ack}
              title={required && !ack ? 'Tick the box if you already sent it' : ''}>Skip</button>
          )}
          <button className="primary-btn" onClick={send} disabled={busy}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {busy ? <Spinner size={13} /> : <Send size={13} />} {M.cta}
          </button>
        </div>
      </div>
      {guard.confirming && (
        <UnsavedChangesPrompt
          onKeepEditing={guard.keepEditing}
          onDiscard={() => { clearDraft(); onClose(); }}
          onSave={guard.saveAndClose}
          saving={busy}
        />
      )}
    </div>
  );
}
