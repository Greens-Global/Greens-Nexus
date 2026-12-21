// Workday > Performance, made simple (Neil, Oct 29 2026: "this really needs
// to be easy and it needs to provide some real metrics from Nexus"). One
// page: My Numbers, My Goals, My Review, My 1:1s. A manager also gets My
// Team - their direct reports with a few numbers, goal status and where
// their review is - and opens any of them on the same page the employee sees.
import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Plus, ChevronLeft, ClipboardCheck, Target } from 'lucide-react';
import { api } from '../api';
import { Avatar } from '../tasks/components';
import { SkeletonBlocks, ErrorBanner } from '../components/AsyncState';
import { useIsMobile } from '../lib/useIsMobile';
import { formatDateTime } from '../lib/datetime';
import { OneOnOneList, NewOneOnOneModal, OneOnOneModal } from './OneOnOnes';
import { ReviewList, ReviewStage, ReviewModal } from './Reviews';
import PersonPerformance from './PersonPerformance';
import { Segmented } from './MyNumbers';
import TeamPeople from './TeamPeople';
import { GoalFormModal } from './Goals';
import NewButton from '../components/NewButton';
import { card, cardHead, HD, muted, parsePerfSub } from './lib';
import { BonusReviewCard } from './BonusRuns';
import { FeedbackCard } from './Feedback';
import { KudosCard, GiveKudosModal } from './Kudos';
import { PlanCard } from './Plans';

// `focus`: { sub } from a bell or link (TimeClock), used once - onFocusUsed
// clears it so coming back to the tab does not reopen it.
export default function PerformanceTab({ focus = null, onFocusUsed, toastOk, toastErr }) {
  const phone = useIsMobile('(max-width: 900px)');
  const [ctx, setCtx] = useState(null);
  const [err, setErr] = useState('');
  const [oneOnOnes, setOneOnOnes] = useState(null);
  const [team, setTeam] = useState(null);
  const [reviews, setReviews] = useState(null);
  const initial = parsePerfSub(focus?.sub) || { view: 'me' };
  const [view, setView] = useState(initial.view);
  const [openGoal, setOpenGoal] = useState(initial.goal || '');
  const [openSeries, setOpenSeries] = useState(initial.oneOnOne || '');
  const [openReview, setOpenReview] = useState(initial.review || '');
  const [newOneOnOne, setNewOneOnOne] = useState(initial.newOneOnOne ? { reportEmail: '' } : null); // null | { reportEmail }
  const [person, setPerson] = useState(null);
  // Add Goal from My Team: { owners: [emails] } | null.
  const [goalFor, setGoalFor] = useState(null);
  const [openFeedback, setOpenFeedback] = useState(initial.feedback || '');
  const [openKudos, setOpenKudos] = useState(initial.kudos || '');
  // Give Kudos opened from outside the card (the header's Quick Actions); kudosRound reloads the card after one is sent.
  const [giveKudos, setGiveKudos] = useState(!!initial.newKudos);
  const [kudosRound, setKudosRound] = useState(0);
  const [openPlan, setOpenPlan] = useState(initial.plan || '');

  // A new bell while the tab is open opens what it points at.
  const [seenFocus, setSeenFocus] = useState(focus);
  if (focus && focus !== seenFocus) {
    setSeenFocus(focus);
    const p = parsePerfSub(focus.sub);
    if (p?.goal) setOpenGoal(p.goal);
    if (p?.oneOnOne) setOpenSeries(p.oneOnOne);
    if (p?.review) setOpenReview(p.review);
    if (p?.feedback || p?.kudos || p?.plan || p?.newKudos) { setView('me'); setPerson(null); }
    if (p?.feedback) setOpenFeedback(p.feedback);
    if (p?.kudos) setOpenKudos(p.kudos);
    if (p?.plan) setOpenPlan(p.plan);
    if (p?.newOneOnOne) setNewOneOnOne({ reportEmail: '' });
    if (p?.newKudos) setGiveKudos(true);
    if (p?.view === 'team') { setView('team'); setPerson(null); }
  }
  useEffect(() => { if (focus) onFocusUsed?.(); }, [focus, onFocusUsed]);

  const loadOneOnOnes = useCallback(() => api.perfOneOnOnes().then(setOneOnOnes).catch(() => setOneOnOnes([])), []);
  const loadReviews = useCallback(() => api.perfReviews().then(setReviews).catch(() => setReviews({ mine: [], team: [] })), []);
  // The month's score rides along on each row (perf_scores); a failed score read leaves the column blank.
  const loadTeam = useCallback(() => Promise.all([api.perfPeople(), api.perfTeamScores().catch(() => [])])
    .then(([rows, scores]) => setTeam(rows.map(p => ({ ...p, score: (Array.isArray(scores) ? scores : []).find(s => s.email === (p.email || '').toLowerCase())?.score ?? null }))))
    .catch(() => setTeam([])), []);
  const loadCtx = useCallback(() => api.perfMe().then(setCtx).catch(e => setErr(e?.message || 'Could not load Performance.')), []);
  useEffect(() => { loadCtx(); loadOneOnOnes(); loadReviews(); }, [loadCtx, loadOneOnOnes, loadReviews]);
  // A principal has My Team even with nobody reporting to them: everyone is theirs to open.
  const hasTeam = !!(ctx?.hasTeam || ctx?.seesEveryone);
  // Reviews someone writes show for them even with nobody reporting to them
  // (a reviewer HR picked).
  const writes = (reviews?.team || []).filter(r => r.yours);
  const showTeam = hasTeam || writes.length > 0;
  useEffect(() => { if (hasTeam && view === 'team' && team === null) loadTeam(); }, [hasTeam, view, team, loadTeam]);

  if (err && !ctx) return <ErrorBanner message={err} onRetry={() => { setErr(''); loadCtx(); }} />;
  if (!ctx) return <SkeletonBlocks count={3} height={140} />;

  const changed = () => { loadReviews(); if (team !== null) loadTeam(); };
  const theirReviews = person ? (reviews?.team || []).filter(r => r.employeeEmail === person.email) : [];
  const toWrite = writes.filter(r => ['self_review', 'manager_review'].includes(r.stage));

  const everyone = !!ctx.seesEveryone;
  const whose = (
    <Segmented label="Whose performance" value={view} onChange={(v) => { setView(v); setPerson(null); setOpenReview(''); setOpenGoal(''); }}
          options={[{ key: 'me', label: 'Me' }, { key: 'team', label: 'My Team' }]} />
  );
  const byEmail = Object.fromEntries((team || []).map(p => [p.email, p]));
  // "Reports to Dana Cole, who reports to you" - where they stand to the viewer.
  const lineOf = (p) => {
    if (!p?.manager || p.manager === ctx.email) return 'Reports to you';
    const m = byEmail[p.manager];
    return `Reports to ${p.managerName || m?.name || p.manager}${m?.manager === ctx.email ? ', who reports to you' : ''}`;
  };
  const start = (key) => (key === 'goal' ? setGoalFor({ owners: [] }) : setNewOneOnOne({ reportEmail: '' }));
  const newButton = (
    <NewButton onPick={start} items={[
      { key: 'goal', label: 'Goal', hint: 'For one person or several at once', Icon: Target },
      { key: '1on1', label: '1:1', hint: 'A one-on-one meeting, once or repeating', Icon: CalendarClock },
    ]} />
  );

  return (
    <div style={{ fontFamily: 'var(--wk-font)', display: 'grid', gap: 14 }}>
      {showTeam && !(view === 'team' && hasTeam && !person) && <div>{whose}</div>}
      {view === 'team' && showTeam ? (
        person ? (
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" className="secondary-btn" onClick={() => setPerson(null)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minHeight: 40 }}><ChevronLeft size={15} /> My Team</button>
              <Avatar email={person.email} name={person.name} size={32} card={false} />
              <span style={{ fontSize: 15, fontWeight: 700 }}>{person.name}</span>
              <span style={muted}>{[person.title || person.department, lineOf(person)].filter(Boolean).join(' · ')}</span>
              <button type="button" className="secondary-btn" onClick={() => setNewOneOnOne({ reportEmail: person.email })}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto', minHeight: 40 }}><Plus size={14} /> Set Up a 1:1</button>
            </div>
            <PersonPerformance key={person.email} ctx={ctx} email={person.email} name={person.name} reviews={theirReviews}
              canAdd onChanged={changed} toastOk={toastOk} toastErr={toastErr}
              under={<KudosCard ctx={ctx} person={person.email} name={person.name} toastOk={toastOk} toastErr={toastErr} />}
              extra={(
                <>
                  <PlanCard email={person.email} name={person.name} canStart toastOk={toastOk} toastErr={toastErr} />
                  <FeedbackCard ctx={ctx} email={person.email} name={person.name} toastOk={toastOk} toastErr={toastErr} />
                </>
              )} />
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 14 }}>
            {hasTeam && (
              <TeamPeople rows={team} me={ctx.email} everyone={everyone} lead={whose} actions={newButton}
                onOpen={setPerson} onAddGoal={p => setGoalFor({ owners: [p.email] })} />
            )}
            {toWrite.length > 0 && (
              <section style={card} aria-label="Reviews to Write">
                <div style={cardHead}><span className="wkc-chip"><ClipboardCheck size={14} /></span><span style={HD}>Reviews to Write</span></div>
                <ReviewList items={toWrite} onOpen={r => setOpenReview(r.id)} showPerson />
              </section>
            )}
            {hasTeam && <BonusReviewCard toastOk={toastOk} toastErr={toastErr} />}
            {writes.filter(r => !['self_review', 'manager_review'].includes(r.stage)).length > 0 && (
              <section style={card} aria-label="Team Reviews">
                <div style={cardHead}><span className="wkc-chip"><ClipboardCheck size={14} /></span><span style={HD}>Team Reviews</span></div>
                <ReviewList items={writes.filter(r => !['self_review', 'manager_review'].includes(r.stage))} onOpen={r => setOpenReview(r.id)} showPerson />
              </section>
            )}
          </div>
        )
      ) : (
        <PersonPerformance ctx={ctx} reviews={reviews?.mine || []} openGoalId={openGoal} openReviewId={view === 'me' ? openReview : ''}
          onChanged={changed} toastOk={toastOk} toastErr={toastErr} wide={!phone}
          top={<PlanCard self focusId={openPlan} toastOk={toastOk} toastErr={toastErr} />}
          under={<KudosCard key={`${openKudos}:${kudosRound}`} ctx={ctx} focusId={openKudos} toastOk={toastOk} toastErr={toastErr} />}
          extra={<FeedbackCard ctx={ctx} focusId={openFeedback} toastOk={toastOk} toastErr={toastErr} />} aside={(
          <section style={card} aria-label="My 1:1s">
            <div style={cardHead}>
              <span className="wkc-chip"><CalendarClock size={14} /></span>
              <span style={HD}>My 1:1s</span>
              {hasTeam && (
                <button type="button" className="secondary-btn" onClick={() => setNewOneOnOne({ reportEmail: '' })}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto', minHeight: 36 }}><Plus size={14} /> Set Up a 1:1</button>
              )}
            </div>
            {oneOnOnes === null ? <SkeletonBlocks count={2} height={52} /> : (
              <OneOnOneList items={oneOnOnes} onOpen={s => setOpenSeries(s.id)}
                empty={ctx.manager ? `No 1:1s yet - ${ctx.manager.name} sets them up.` : 'No 1:1s yet.'} />
            )}
            {(oneOnOnes || []).some(s => s.next?.at) && (
              <div style={{ ...muted, fontSize: 12, marginTop: 8 }}>Next: {formatDateTime((oneOnOnes.find(s => s.next?.at) || {}).next.at)}</div>
            )}
          </section>
        )} />
      )}

      {view === 'team' && openReview && (
        <ReviewModal reviewId={openReview} onClose={() => { setOpenReview(''); changed(); }} toastOk={toastOk} toastErr={toastErr} />
      )}
      {goalFor && (
        <GoalFormModal ctx={ctx} defaults={goalFor} people={team || []} toastErr={toastErr} onClose={() => setGoalFor(null)}
          onSaved={() => { setGoalFor(null); toastOk?.('Goal added.'); loadTeam(); }} />
      )}
      {giveKudos && ctx && (
        <GiveKudosModal me={ctx.email} onClose={() => setGiveKudos(false)} toastErr={toastErr}
          onGiven={(k) => { setGiveKudos(false); toastOk?.(`Kudos sent to ${k.toName}.`); setKudosRound(n => n + 1); }} />
      )}
      {newOneOnOne && (
        <NewOneOnOneModal ctx={ctx} reportEmail={newOneOnOne.reportEmail} onClose={() => setNewOneOnOne(null)} toastOk={toastOk} toastErr={toastErr}
          onCreated={(s) => { setNewOneOnOne(null); loadOneOnOnes(); setOpenSeries(s.id); }} />
      )}
      {openSeries && (
        <OneOnOneModal seriesId={openSeries} onClose={() => { setOpenSeries(''); loadOneOnOnes(); }} onChanged={() => {}} toastOk={toastOk} toastErr={toastErr} />
      )}
    </div>
  );
}

