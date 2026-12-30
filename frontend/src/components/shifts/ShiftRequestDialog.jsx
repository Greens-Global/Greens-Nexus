// The one request dialog (Oct 2026): swap a shift, offer one away, or ask
// for an open shift. Workday > Time Off opens it from New Request; My Shifts
// opens it from the Request link under a shared shift with that shift
// filled in. The two near-identical forms it replaces (RequestDialog and
// NewRequestDialog in ShiftSelfService.jsx) are gone.
// Shifts Phase 3b (Oct 15): a fourth kind, Release - put one of my shifts in
// the open pool for a teammate to pick up. It shows only when the company
// turned releases on; a manager approves it unless the company lets a
// release go straight to the pool (`releaseNeedsApproval: false`). An open
// shift from another group says "Other Team" when the company lets people
// claim across teams.
// 12/29/2026: the app's sheet from the right (PlannerSheet); the button that
// sends carries its own answer (the Roll) and the sheet closes once its check
// has been seen; "nothing to ask for" is said in words, not in a tinted box.
import { useState } from 'react';
import { ArrowLeftRight, Send, Hand, Undo2 } from 'lucide-react';
import { api } from '../../api';
import { formatDate, formatWeekday } from '../../lib/datetime';
import { ShiftBlock } from './ShiftBlock';
import { shiftTimeText, todayIso } from './shiftLib';
import { PlannerSheet, LBL } from './ScheduleToolbar';
import LoadingButton from '../../ui/LoadingButton';
import { FS } from '../../lib/typeScale';

export const PENDING = ['pending_peer', 'pending_manager'];
export const span = (s) => (s ? `${formatWeekday(s.date, 'short')} ${formatDate(s.date)} · ${shiftTimeText(s)}` : '');
const FIELDS = { display: 'grid', gap: 14, maxWidth: 640 };

export default function ShiftRequestDialog({ reqs, myShifts = [], shift = null, kind: initialKind = '', nameOf, onClose, onDone }) {
  const cfg = reqs?.settings || {};
  const teammates = reqs?.teammates || [];
  const teamShifts = reqs?.swapShifts || {};
  const openShifts = cfg.openShifts ? (reqs?.openShifts || []).filter((s) => s.date >= todayIso()) : [];
  const kinds = [
    ['swap', 'Swap', ArrowLeftRight, cfg.swaps === true, 'Trade one of your shifts for a teammate’s'],
    ['offer', 'Offer', Send, cfg.offers === true, 'Give one of your shifts to a teammate'],
    ['open', 'Open Shift', Hand, cfg.openShifts === true, 'Ask for a shift nobody has yet'],
    ...(cfg.releaseShifts === true ? [['release', 'Release', Undo2, true, 'Put one of your shifts in the open pool for a teammate to pick up']] : []),
  ];
  const instantRelease = cfg.releaseNeedsApproval === false;
  const [kind, setKind] = useState(() => (initialKind && kinds.find((k) => k[0] === initialKind && k[3]) ? initialKind : (kinds.find((k) => k[3]) || kinds[0])[0]));
  const [shiftId, setShiftId] = useState(shift?.id || '');
  const [target, setTarget] = useState('');
  const [targetShift, setTargetShift] = useState('');
  const [openId, setOpenId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const pending = new Set((reqs?.mine || []).filter((r) => PENDING.includes(r.status)).map((r) => r.shift?.id));
  const free = myShifts.filter((s) => !pending.has(s.id) && s.date >= todayIso());
  const theirs = (teamShifts[target] || []).filter((s) => s.date >= todayIso());
  const who = (email, stored) => (nameOf ? nameOf(email, stored) : (stored || email));
  const blocked = kind === 'open'
    ? (!openShifts.length ? 'There are no open shifts to ask for right now.' : '')
    : kind === 'release'
      ? (!free.length ? 'You have no shared shifts coming up. A release needs a shift your manager has shared.' : '')
      : !teammates.length ? 'You are not in a group yet, so there is nobody to swap with. Ask your manager to add you to one.'
        : !free.length ? 'You have no shared shifts coming up. A swap or an offer needs a shift your manager has shared.' : '';
  const ready = !busy && !blocked && (kind === 'open' ? !!openId : kind === 'release' ? !!shiftId : (shiftId && target && (kind === 'offer' || targetShift)));
  const mine = free.find((s) => s.id === shiftId) || shift;
  const picked = theirs.find((s) => s.id === targetShift);

  // Resolves what to do once the check has been seen: tell the screen that
  // opened this (it closes the sheet and says what was sent). A refusal is
  // said under the fields and the button rolls back.
  async function send() {
    setBusy(true); setErr('');
    try {
      let said;
      if (kind === 'open') {
        await api.shiftRequestCreate({ kind: 'open', shift_id: openId });
        said = 'Request sent. A manager will approve it.';
      } else if (kind === 'release') {
        const r = await api.shiftRequestCreate({ kind: 'release', shift_id: shiftId, note });
        // The server's answer, not the setting: it returns the request with
        // `status` 'approved' (and decidedBy = me) when no approval was needed.
        said = r?.status === 'approved' ? 'Shift released to the open pool.' : 'Release requested. A manager will approve it.';
      } else {
        await api.shiftRequestCreate({ kind, shift_id: shiftId, target_email: target, target_shift_id: kind === 'swap' ? targetShift : '', note });
        const name = who(target, teammates.find((t) => t.email === target)?.name);
        said = kind === 'swap' ? `Swap request sent to ${name}.` : `Shift offered to ${name}.`;
      }
      return () => onDone(said);
    } catch (e) { setErr(e.message || 'Could not send the request.'); setBusy(false); throw e; }
  }
  const sendWord = kind === 'swap' ? 'Send Swap Request' : kind === 'offer' ? 'Send Offer' : kind === 'release' ? 'Release Shift' : 'Request Shift';

  return (
    <PlannerSheet label="New Request" onClose={onClose} bodyStyle={{ gap: 14 }}
      footer={(exit) => (
        <>
          <button type="button" className="secondary-btn" onClick={exit} disabled={busy}>Cancel</button>
          <LoadingButton onClick={send} disabled={!ready} busyLabel={kind === 'release' ? 'Releasing…' : 'Sending…'} doneLabel={kind === 'release' ? 'Released' : 'Sent'}>{sendWord}</LoadingButton>
        </>
      )}>
        <div role="group" aria-label="Request type" style={{ display: 'grid', gridTemplateColumns: `repeat(${kinds.length}, minmax(0, 1fr))`, gap: 8, maxWidth: 640 }}>
          {kinds.map(([k, label, Icon, on]) => (
            <button key={k} type="button" aria-pressed={kind === k} disabled={!on} title={on ? undefined : 'Turned off by your company'}
              onClick={() => { setKind(k); setErr(''); setTargetShift(''); }}
              style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5, padding: '10px 6px', borderRadius: 10, cursor: on ? 'pointer' : 'default',
                fontFamily: 'inherit', fontSize: 13, fontWeight: 700, opacity: on ? 1 : 0.45,
                border: `1px solid ${kind === k ? 'var(--wk-brand)' : 'var(--wk-line2)'}`,
                background: kind === k ? 'var(--wk-brand-tint)' : 'var(--card)', color: kind === k ? 'var(--wk-brand-ink)' : 'var(--ink)' }}>
              <Icon size={16} /> {label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: FS.body, color: 'var(--muted)' }}>
          {kinds.find((k) => k[0] === kind)[4]}.{kind === 'open' ? ' A manager approves it.' : kind === 'release' ? (instantRelease ? ' It goes to the open pool right away.' : ' A manager approves it.') : ' Your teammate accepts first, then a manager approves.'}
        </div>

        {blocked ? (
          <div role="note" style={{ fontSize: FS.body, fontWeight: 600, color: 'var(--ink)', paddingTop: 12, borderTop: '1px solid var(--line)' }}>{blocked}</div>
        ) : kind === 'open' ? (
          <div className="nx-fill" style={{ display: 'grid', gap: 8, alignContent: 'start', maxWidth: 640 }}>
            <div style={LBL}>Open shifts</div>
            {openShifts.map((s) => (
              <label key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: s.requested ? 'default' : 'pointer', opacity: s.requested ? 0.6 : 1 }}>
                <input type="radio" name="open-shift" aria-label={`Open shift ${span(s)}`} checked={openId === s.id} disabled={!!s.requested} onChange={() => setOpenId(s.id)} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <ShiftBlock shift={s} open style={{ marginBottom: 0 }}>
                    <div style={{ fontSize: 11, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                      <span>{formatWeekday(s.date, 'short')} {formatDate(s.date)} · {s.openSlots || 1} {s.openSlots === 1 ? 'spot' : 'spots'}{s.team ? ` · ${s.team}` : ''}{s.requested ? ' · Requested' : ''}</span>
                      {s.crossTeam && <span data-cross-team title="A shift of another team. Your company lets open shifts be claimed across teams." style={{ fontSize: FS.meta, fontWeight: 700, color: 'hsl(var(--color-blue))' }}>Other Team</span>}
                    </div>
                  </ShiftBlock>
                </span>
              </label>
            ))}
          </div>
        ) : kind === 'release' ? (
          <div style={FIELDS}>
            <label><div style={LBL}>Your shift</div>
              <select className="form-select" aria-label="Your shift" value={shiftId} onChange={(e) => setShiftId(e.target.value)} style={{ width: '100%' }}>
                <option value="">Pick one of your shifts</option>
                {free.map((s) => <option key={s.id} value={s.id}>{span(s)}{s.label ? ` · ${s.label}` : ''}</option>)}
              </select>
            </label>
            {mine && <ShiftBlock shift={mine} style={{ marginBottom: 0 }}><div style={{ fontSize: 11, color: 'var(--muted)' }}>You · {formatDate(mine.date)}</div></ShiftBlock>}
            <label><div style={LBL}>Note (optional)</div>
              <input className="form-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why, or anything a teammate should know" style={{ width: '100%' }} />
            </label>
          </div>
        ) : (
          <div style={FIELDS}>
            <label><div style={LBL}>Your shift</div>
              <select className="form-select" aria-label="Your shift" value={shiftId} onChange={(e) => setShiftId(e.target.value)} style={{ width: '100%' }}>
                <option value="">Pick one of your shifts</option>
                {free.map((s) => <option key={s.id} value={s.id}>{span(s)}{s.label ? ` · ${s.label}` : ''}</option>)}
              </select>
            </label>
            <label><div style={LBL}>Teammate</div>
              <select className="form-select" aria-label="Teammate" value={target} onChange={(e) => { setTarget(e.target.value); setTargetShift(''); }} style={{ width: '100%' }}>
                <option value="">Pick a teammate</option>
                {teammates.map((t) => <option key={t.email} value={t.email}>{who(t.email, t.name)}</option>)}
              </select>
            </label>
            {kind === 'swap' && target && (
              <label><div style={LBL}>Their shift</div>
                {theirs.length ? (
                  <select className="form-select" aria-label="Their shift" value={targetShift} onChange={(e) => setTargetShift(e.target.value)} style={{ width: '100%' }}>
                    <option value="">Pick one of their shifts</option>
                    {theirs.map((s) => <option key={s.id} value={s.id}>{span(s)}{s.label ? ` · ${s.label}` : ''}</option>)}
                  </select>
                ) : (
                  <div style={{ fontSize: 13, color: 'var(--muted)' }}>They have no shared shifts coming up. Offer your shift instead, or pick someone else.</div>
                )}
              </label>
            )}
            {mine && (kind === 'offer' || picked) && (
              <div style={{ display: 'grid', gridTemplateColumns: kind === 'swap' ? '1fr auto 1fr' : '1fr', gap: 8, alignItems: 'center' }}>
                <ShiftBlock shift={mine} style={{ marginBottom: 0 }}><div style={{ fontSize: 11, color: 'var(--muted)' }}>You · {formatDate(mine.date)}</div></ShiftBlock>
                {kind === 'swap' && <ArrowLeftRight size={14} color="var(--muted)" />}
                {kind === 'swap' && picked && <ShiftBlock shift={picked} style={{ marginBottom: 0 }}><div style={{ fontSize: 11, color: 'var(--muted)' }}>{who(target, teammates.find((t) => t.email === target)?.name)} · {formatDate(picked.date)}</div></ShiftBlock>}
              </div>
            )}
            <label><div style={LBL}>Note (optional)</div>
              <input className="form-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why, or anything they should know" style={{ width: '100%' }} />
            </label>
          </div>
        )}
        {err && <div role="alert" style={{ fontSize: FS.body, color: 'hsl(var(--color-red))' }}>{err}</div>}
    </PlannerSheet>
  );
}
