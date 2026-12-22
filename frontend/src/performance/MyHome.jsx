// Performance > Me (Neil, 12/21/2026: "make this feel fun and exciting and not
// horrible ... compliant but the culture of it should be good and feel like a
// real win"). The page opens on what went well, then the goals, the KPIs and
// the wins that a review starts from. Everything here is what the manager
// sees too - no hidden list, no ranking against other people.
import { useState } from 'react';
import { Check, MessageCircle, PartyPopper, Award, Target, X } from 'lucide-react';
import ProgressTrack from '../ui/ProgressTrack';
import { formatDate } from '../lib/datetime';
import { muted } from './lib';

function Head({ title, note, children }) {
  return (
    <div className="nx-me-head">
      <h3>{title}</h3>{note && <span>{note}</span>}
      {children && <div style={{ marginLeft: 'auto' }}>{children}</div>}
    </div>
  );
}

const GOAL_WORD = { done: 'Done', on_track: 'On track', at_risk: 'At risk, could use a push', behind: 'Behind, let\'s get it moving', no_data: 'Just started' };
const KPI_WORD = { met: 'On target', partly: 'Close', missed: 'Below target', unmeasured: 'No data yet' };

function GoalLine({ g, onOpen, onUpdate, onAccept, onTalk }) {
  return (
    <div className="nx-me-goal" data-goal={g.id}>
      <div style={{ minWidth: 0 }}>
        <button type="button" className="nx-me-title" onClick={() => onOpen?.(g)}>{g.title}</button>
        <div className="nx-me-sub">{[g.auto ? `Updates itself from ${g.auto}` : 'You update this one', g.dueOn && `by ${formatDate(g.dueOn)}`].filter(Boolean).join(' · ')}</div>
        {g.why && <div className="nx-me-why">Why it matters: {g.why}</div>}
      </div>
      <div style={{ minWidth: 0 }}>
        <div className="nx-me-measure"><b>{g.now}</b> {g.of}</div>
        <ProgressTrack value={g.progress / 100} state={g.status === 'done' ? 'done' : 'live'} label={`${g.title} progress`} valueText={`${g.progress}%`} />
        <div className="nx-me-sub" style={{ marginTop: 6 }}>{GOAL_WORD[g.status]}{g.next ? ` - ${g.next}` : ''}</div>
      </div>
      <div className="nx-me-acts">
        {g.asked ? (
          <>
            <button type="button" className="primary-btn" onClick={() => onAccept?.(g)}><Check size={14} /> I&apos;m In</button>
            <button type="button" className="secondary-btn" onClick={() => onTalk?.(g)}><MessageCircle size={14} /> Talk It Over</button>
          </>
        ) : !g.auto && <button type="button" className="secondary-btn" onClick={() => onUpdate?.(g)}>Update</button>}
      </div>
    </div>
  );
}

function KpiLine({ k }) {
  return (
    <div className="nx-me-kpi" data-kpi={k.key}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{k.name}</div>
        <div className="nx-me-sub">{k.from}</div>
      </div>
      <div style={{ fontSize: 18, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{k.display}</div>
      <div className="nx-me-sub">Target {k.target}</div>
      <div className="nx-me-sub">{k.trend}</div>
      <div className={`nx-me-state is-${k.status}`}>{KPI_WORD[k.status]}</div>
    </div>
  );
}

const WIN_ICON = { goal: Target, kudos: Award, kpi: PartyPopper };

export default function MyHome({ home, onAdd, aside = null, after = null, ...act }) {
  const met = home.kpis.filter((k) => k.status === 'met').length;
  const asked = home.goals.filter((g) => g.asked);
  const goals = [...asked, ...home.goals.filter((g) => !g.asked)];
  return (
    <div className="nx-me">
      <header>
        <h2>{home.hello}</h2>
        <p>{home.sentence}</p>
      </header>
      <div className="nx-me-cols">
        <div style={{ minWidth: 0 }}>
          <Head title="My Goals" note={asked.length ? `${asked.length} new from ${asked[0].fromName}` : ''}>
            <button type="button" className="secondary-btn" onClick={onAdd}>Add Goal</button>
          </Head>
          {goals.map((g) => <GoalLine key={g.id} g={g} {...act} />)}
          {!goals.length && <div style={{ ...muted, padding: '14px 0' }}>Pick one thing you want to be proud of this quarter.</div>}
          <Head title="My KPIs" note={`${met} of ${home.kpis.length} on target this month`}>
            <button type="button" className="nx-me-link">How This Works</button>
          </Head>
          {home.kpis.map((k) => <KpiLine key={k.key} k={k} />)}
        </div>
        <div style={{ minWidth: 0 }}>
          <Head title="My Wins" note="Saved for your next review" />
          {home.wins.map((w) => {
            const Icon = WIN_ICON[w.kind];
            return (
              <div key={w.id} className="nx-me-win">
                <Icon size={16} aria-hidden="true" />
                <div><div style={{ fontSize: 14, fontWeight: 600 }}>{w.title}</div><div className="nx-me-sub">{w.line}</div></div>
              </div>
            );
          })}
          <button type="button" className="nx-me-link" style={{ marginTop: 10 }}>Add a Win</button>
          {aside}
        </div>
      </div>
      {after}
    </div>
  );
}

// A goal reached: the kudos card's own shape and confetti, once.
export function GoalWin({ goal, onClose }) {
  const [note, setNote] = useState('');
  return (
    <div className="nx-kudos-moment" role="dialog" aria-label="Goal reached">
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <PartyPopper size={22} style={{ color: 'var(--wk-brand)', flexShrink: 0, marginTop: 1 }} />
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 18, fontWeight: 700 }}>You did it, {goal.first}.</div>
          <div style={{ fontSize: 13, marginTop: 3 }}>{goal.title} - reached {goal.early}. {goal.manager} has been told, and it is saved in My Wins.</div>
        </div>
        <button type="button" className="nx-perf-icon-btn" aria-label="Close" onClick={onClose}><X size={15} /></button>
      </div>
      <input className="form-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What made the difference? (optional)" aria-label="What made the difference" style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" className="secondary-btn">Thank Someone Who Helped</button>
        <button type="button" className="primary-btn" onClick={onClose}>Nice</button>
      </div>
    </div>
  );
}
