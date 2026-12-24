// Performance > Me (Neil, 12/21/2026: "How can we really make this feel fun
// and exciting and not horrible for the user? It should be compliant but the
// culture of it should be good and feel like a real win"). It opens on what
// went well (backend/perf_wins.py, rules - never AI), then the goals, the KPIs,
// Kudos the full width under them (Neil, 12/16/2026) and the wins a review
// starts from. The status words are the ones their manager reads: a goal that
// slipped says so, plainly and without the red. No ranking against anyone.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Award, Check, MessageCircle, PartyPopper, Star, Target, X } from 'lucide-react';
import { api, getActAsSessionId } from '../api';
import ProgressTrack from '../ui/ProgressTrack';
import LoadingButton from '../ui/LoadingButton';
import { burstConfetti } from '../ui/Confetti';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { formatDate } from '../lib/datetime';
import { GiveKudosModal } from './Kudos';
import { GoalFormModal, GoalList } from './Goals';
import { KpiLine } from './Kpis';
import MyNumbers from './MyNumbers';
import { RowButtons } from './EditLine';
import ScoreCard from './Score';
import { measureText, muted } from './lib';

export function Head({ title, note, children }) {
  return (
    <div className="nx-me-head">
      <h3>{title}</h3>{note && <span>{note}</span>}
      {children && <div style={{ marginLeft: 'auto', display: 'inline-flex', gap: 14, alignItems: 'center' }}>{children}</div>}
    </div>
  );
}

const GOAL_WORD = { done: 'Done', on_track: 'On track', at_risk: 'At risk, could use a push', behind: 'Behind, let\'s get it moving', no_data: 'No number yet' };
const first = (n) => String(n || '').split(' ')[0];

export function GoalLine({ g, onOpen, onAccept, onTalk }) {
  const by = first(g.askedByName);
  const last = !g.measuredByNexus && g.status !== 'done' && g.lastCheckinAt ? `last update ${formatDate(g.lastCheckinAt)}` : '';
  // The track runs from where the number stood, so the line says where that was.
  const from = g.measuredByNexus && g.startValue && g.status !== 'done' ? `started at ${Number(g.startValue).toLocaleString('en-US', { maximumFractionDigits: 1 })}${g.unit || ''}` : '';
  return (
    <div className="nx-me-goal" data-goal={g.id} role="listitem">
      <div style={{ minWidth: 0 }}>
        <button type="button" className="nx-me-title" onClick={() => onOpen(g)}>{g.title}</button>
        <div className="nx-me-sub">{[g.measuredByNexus ? `Updates itself from ${g.kpiFrom || g.metricLabel}` : 'You update this one', g.dueOn && `by ${formatDate(g.dueOn)}`].filter(Boolean).join(' · ')}</div>
        {g.description && <div className="nx-me-why">{g.description}</div>}
        {g.proposed && <div className="nx-me-sub">Waiting for your manager to agree</div>}
        {g.asked && g.talkAt && <div className="nx-me-sub">You are talking this over with {by}</div>}
      </div>
      <div style={{ minWidth: 0 }}>
        <div className="nx-me-measure">{measureText(g)}</div>
        <ProgressTrack value={(g.progress || 0) / 100} state={g.status === 'done' ? 'done' : 'live'} label={`${g.title} progress`} valueText={`${g.progress}%`} />
        <div className="nx-me-sub" style={{ marginTop: 6 }}>{[g.status === 'done' && g.early ? `Done, ${g.early}` : GOAL_WORD[g.status] || g.statusLabel, from, last].filter(Boolean).join(' - ')}</div>
      </div>
      <div className="nx-me-acts">
        {g.canAnswer ? (
          <>
            <LoadingButton onClick={() => onAccept(g)} busyLabel="…" doneLabel="You're In" icon={<Check size={14} />}>I&apos;m In</LoadingButton>
            {!g.talkAt && <button type="button" className="secondary-btn" onClick={() => onTalk(g)}><MessageCircle size={14} /> Talk It Over</button>}
          </>
        ) : g.canCheckIn && g.status !== 'done' && <button type="button" className="secondary-btn" onClick={() => onOpen(g)}>Update</button>}
      </div>
    </div>
  );
}

// One line typed in place, sent, gone - Talk It Over, Add a Win, Ask for a 1:1.
// `value`: words already there, being changed (a win).
export function QuickLine({ label, placeholder, sendLabel, value = '', busyLabel = 'Sending…', doneLabel = 'Sent', optional = false, onSend, onClose }) {
  const [text, setText] = useState(value);
  const send = async () => { if (!optional && text.trim().length < 3) return false; await onSend(text.trim()); return () => onClose(); };
  return (
    <form className="nx-me-quick" onSubmit={(e) => { e.preventDefault(); Promise.resolve(send()).then((f) => { if (typeof f === 'function') f(); }).catch(() => {}); }}>
      <input className="form-input" autoFocus value={text} onChange={(e) => setText(e.target.value.slice(0, 300))} aria-label={label} placeholder={placeholder}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }} style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
      <LoadingButton type="button" onClick={send} busyLabel={busyLabel} doneLabel={doneLabel} disabled={!optional && text.trim().length < 3}>{sendLabel}</LoadingButton>
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
    </form>
  );
}

const WIN_ICON = { goal: Target, kudos: Award, kpi: PartyPopper, own: Star };

export function WinLine({ w, onEdit, onRemove }) {
  const Icon = WIN_ICON[w.kind] || Star;
  const [editing, setEditing] = useState(false);
  if (editing) return <QuickLine label="Change This Win" placeholder="What went well?" sendLabel="Save" busyLabel="Saving…" doneLabel="Saved" value={w.title} onClose={() => setEditing(false)} onSend={(t) => onEdit(w, t)} />;
  return (
    <div className="nx-me-win" data-win={w.kind}>
      <Icon size={16} aria-hidden="true" />
      <div style={{ minWidth: 0 }}><div style={{ fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' }}>{w.title}</div><div className="nx-me-sub" style={{ overflowWrap: 'anywhere' }}>{w.line}</div></div>
      {w.mine && onRemove && <RowButtons what={w.title} onEdit={onEdit ? () => setEditing(true) : null} onRemove={() => onRemove(w)} />}
    </div>
  );
}

// A goal reached: the kudos card's own shape and its one burst of confetti,
// once per goal, never under Act As (backend: celebrated_at).
export function GoalWin({ goal, name, onSeen, onThank }) {
  const [note, setNote] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    let stop = () => {};
    const t = setTimeout(() => { if (ref.current) stop = burstConfetti(ref.current.getBoundingClientRect()); }, 120);
    return () => { clearTimeout(t); stop(); };
  }, [goal.id]);
  return (
    <div ref={ref} className="nx-kudos-moment" role="dialog" aria-label="Goal reached">
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <PartyPopper size={22} aria-hidden="true" style={{ color: 'var(--wk-brand-ink)', flexShrink: 0, marginTop: 1 }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 18, fontWeight: 700 }}>You did it{name ? `, ${name}` : ''}.</div>
          <div style={{ fontSize: 13, marginTop: 3, overflowWrap: 'anywhere' }}>{goal.title}{goal.early ? ` - ${goal.early}` : ''}. {goal.manager ? `${goal.manager} has been told, and it` : 'It'} is saved in My Wins.</div>
        </div>
        <button type="button" className="nx-perf-icon-btn" aria-label="Close" onClick={() => onSeen(note)}><X size={15} /></button>
      </div>
      <input className="form-input" value={note} onChange={(e) => setNote(e.target.value.slice(0, 300))} placeholder="What made the difference? (optional)" aria-label="What made the difference"
        style={{ fontSize: /* type-ok: iOS zooms a field under 16px */ 16 }} />
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        <button type="button" className="secondary-btn" onClick={() => onThank(note)}>Thank Someone Who Helped</button>
        <button type="button" className="primary-btn" onClick={() => onSeen(note)}>Nice</button>
      </div>
    </div>
  );
}

// `under` - Kudos, the full width under the KPIs. `aside` - under My Wins.
// `after` - reviews, feedback, a plan. `onOpenGoal` opens the goal's sheet.
export default function MyHome({ ctx, round = 0, onOpenGoal, onChanged, toastOk, toastErr, under = null, aside = null, after = null }) {
  const [home, setHome] = useState(null);
  const [goals, setGoals] = useState(null);
  const [err, setErr] = useState('');
  const [add, setAdd] = useState(false);
  const [talk, setTalk] = useState('');
  const [winning, setWinning] = useState(false);
  const [all, setAll] = useState(false);
  const [thank, setThank] = useState(false);
  const load = useCallback(() => {
    api.perfHome().then((r) => setHome(r || {})).catch(() => setHome({}));   // the page still works without its opening words
    return api.perfGoals('mine').then((r) => { setErr(''); setGoals(Array.isArray(r) ? r : []); }).catch((e) => setErr(e?.message || 'Could not load the goals.'));
  }, []);
  useEffect(() => { load(); }, [load, round]);
  const refresh = () => { load(); onChanged?.(); };
  const mine = useMemo(() => (goals || []).filter((g) => g.level === 'personal'), [goals]);
  const shared = useMemo(() => (goals || []).filter((g) => g.level !== 'personal'), [goals]);
  const asked = mine.filter((g) => g.canAnswer && !g.talkAt);
  const list = [...asked, ...mine.filter((g) => !asked.includes(g)).sort((a, b) => (a.status === 'done') - (b.status === 'done'))];
  const full = mine.filter((g) => g.status !== 'done').length >= (ctx?.maxGoals || 5);
  const kpis = home?.kpis || [];
  const wins = home?.wins || [];
  const act = async (p, ok) => { try { const r = await p; if (ok) toastOk?.(ok); refresh(); return r; } catch (e) { toastErr?.(e?.message || 'Could not do that.'); throw e; } };
  const reached = getActAsSessionId?.() ? null : (home?.reached || [])[0];
  const seen = async (note) => {
    const g = reached;
    setHome((h) => ({ ...h, reached: (h.reached || []).filter((x) => x.id !== g.id) }));
    try { await api.perfGoalCelebrated(g.id, note); if (note) load(); } catch { /* it comes back on the next load */ }
  };
  return (
    <div className="nx-me">
      <header>
        {home ? <><h2>{home.hello || 'Performance'}</h2>{home.sentence && <p>{home.sentence}</p>}</> : <SkeletonBlocks count={1} height={56} />}
      </header>
      <div className="nx-me-cols">
        <div style={{ minWidth: 0 }}>
          <section aria-label="My Goals">
            <Head title="My Goals" note={asked.length ? `${asked.length} new from ${first(asked[0].askedByName)}` : ''}>
              <button type="button" className="secondary-btn" onClick={() => setAdd(true)} disabled={full} title={full ? `${ctx?.maxGoals || 5} open goals already - finish or archive one first` : undefined}>Add Goal</button>
            </Head>
            {err ? <ErrorBanner message={err} onRetry={load} /> : goals === null ? <SkeletonBlocks count={2} height={64} /> : (
              <div role="list">
                {list.map((g) => (
                  <div key={g.id}>
                    <GoalLine g={g} onOpen={onOpenGoal} onTalk={(x) => setTalk(x.id)}
                      onAccept={async (x) => { await act(api.perfGoalAccept(x.id)); }} />
                    {talk === g.id && <QuickLine label="What would you like to talk about?" placeholder="What would make this a goal you can get behind?" sendLabel="Send" optional onClose={() => setTalk('')}
                      onSend={async (t) => { const r = await act(api.perfGoalTalk(g.id, t)); toastOk?.(r?.onAgenda ? `${first(g.askedByName)} has it, and it is on your next 1:1.` : `${first(g.askedByName)} has it.`); }} />}
                  </div>
                ))}
                {!list.length && <div style={{ ...muted, padding: '16px 0' }}>No goals yet. Add one, or your manager can add one with you.</div>}
              </div>
            )}
          </section>
          {kpis.length > 0 && (
            <section aria-label="My KPIs">
              <Head title="My KPIs" note={home.kpiCounts?.measured ? `${home.kpiCounts.met} of ${home.kpiCounts.measured} on target this month` : ''} />
              {kpis.map((k) => <KpiLine key={k.key} k={k} />)}
              <button type="button" className="nx-me-link" style={{ marginTop: 12 }} aria-expanded={all} onClick={() => setAll((v) => !v)}>{all ? 'Hide My Other Numbers' : 'See All My Numbers'}</button>
            </section>
          )}
        </div>
        <div style={{ minWidth: 0 }}>
          <section aria-label="My Wins">
            <Head title="My Wins" note="Saved for your next review" />
            {!home ? <SkeletonBlocks count={2} height={44} /> : wins.map((w) => (
              <WinLine key={w.id} w={w} onEdit={(x, t) => act(api.perfWinUpdate(x.id.replace(/^own:/, ''), t))}
                onRemove={(x) => act(api.perfWinRemove(x.id.replace(/^own:/, ''))).catch(() => {})} />
            ))}
            {home && !wins.length && <div style={{ ...muted, padding: '14px 0 4px' }}>Goals you reach and kudos you get land here by themselves.</div>}
            {winning ? <QuickLine label="A win" placeholder="What went well?" sendLabel="Add" onClose={() => setWinning(false)} onSend={(t) => act(api.perfWinAdd(t))} />
              : <button type="button" className="nx-me-link" style={{ marginTop: 12 }} onClick={() => setWinning(true)}>Add a Win</button>}
          </section>
          {aside}
        </div>
      </div>
      <div style={{ display: 'grid', gap: 14, marginTop: 28 }}>
        {(all || (home && !kpis.length)) && <MyNumbers />}
        {all && kpis.some((k) => k.kind === 'scorecard') && <ScoreCard toastOk={toastOk} toastErr={toastErr} />}
        {under}
        {shared.length > 0 && <section aria-label="Company and Department Goals"><Head title="Company and Department Goals" /><div style={{ marginTop: 12 }}><GoalList goals={shared} onOpen={onOpenGoal} /></div></section>}
        {after}
      </div>
      {add && <GoalFormModal ctx={ctx} parents={goals || []} toastErr={toastErr} onClose={() => setAdd(false)} onSaved={() => { setAdd(false); toastOk?.('Goal added.'); refresh(); }} />}
      {reached && <GoalWin key={reached.id} goal={reached} name={home.first} onSeen={seen} onThank={(n) => { seen(n); setThank(true); }} />}
      {thank && <GiveKudosModal me={ctx?.email} onClose={() => setThank(false)} toastErr={toastErr} onGiven={(k) => { setThank(false); toastOk?.(`Kudos sent to ${k.toName}.`); refresh(); }} />}
    </div>
  );
}
