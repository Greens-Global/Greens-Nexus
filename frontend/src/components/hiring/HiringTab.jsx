// People > Hiring: the candidates and their board.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import { InterviewPanel, LeaderboardModal } from '../Interviews';
import { SendHiringPacketModal, PacketSigner } from '../HiringPacket';
import PacketReview from '../PacketReview';
import OfferModal from '../OfferModal';
import CandidateDetailModal, { STAGES, STAGE_META, candName } from '../HiringCandidateDetail';
import { ScheduleInterviewModal } from '../HiringSchedule';
import CandidateFormModal from '../HiringCandidateForm';
import { useHiringAi } from './useHiringAi';
import { CandidateCard, ClosedColumn, boardSummary } from './HiringBoard';
import { UserPlus, AlertTriangle, UserCheck } from 'lucide-react';
import { api } from '../../api';
import { dialog } from '../../ui/dialog';
import { askWorkerType } from './askWorkerType';
import { SkeletonBlocks, ErrorBanner, LoadingState } from '../AsyncState';
import { useRole } from '../../contexts/RoleContext';
import NewButton from '../NewButton';
import FilterSelect from '../filters/FilterSelect';
// Hiring > Openings and Headcount (Neil, Oct 27 2026) - lazy, own chunks.
const JobOpenings = lazy(() => import('./JobOpenings'));
const HeadcountRequests = lazy(() => import('./HeadcountRequests'));

// ── Hiring pipeline (Phase 2) ─────────────────────────────────────────────────

export function HiringTab({ isMobile, toastOk, toastErr, onEmployeeCreated, onSendForSignature, onOpenPerson, openId = '', onOpened, canEditFallback = false }) {
  const [candidates, setCandidates] = useState(null);
  // AI scoring is off unless switched on for the server (ai_switch): no score
  // chips, Leaderboard or Final Round while it is.
  const aiOn = useHiringAi();
  const [addOpen, setAddOpen] = useState(false);
  const [detail, setDetail] = useState(null);
  // People > New > From Hiring (11/13/2026) lands here with the candidate picked:
  // their card opens once the board has loaded.
  useEffect(() => {
    if (!openId || !candidates) return;
    const c = candidates.find(x => x.id === openId);
    if (c) setDetail(c);
    onOpened?.();
  }, [openId, candidates]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false);
  const [showInactive, setShowInactive] = useState(false);   // rejected ones taken off the board
  const [dragOver, setDragOver] = useState('');              // the lane a card is being dragged over
  const [lbOpen, setLbOpen] = useState(false);      // interview leaderboard
  const [ivFor, setIvFor] = useState(null);         // candidate for the interview room
  const [loadErr, setLoadErr] = useState(false);
  const [editing, setEditing] = useState(null);            // candidate open in the edit form
  const [editEmailOnly, setEditEmailOnly] = useState(false); // Interview through Offer: the email alone
  const [scheduling, setScheduling] = useState(null);      // { candidate, replace } - the one scheduling path
  const [packetFor, setPacketFor] = useState(null);        // candidate the hiring packet is being sent to
  const [offerFor, setOfferFor] = useState(null);          // candidate the offer is being made to (Oct 14)
  const [signParty, setSignParty] = useState(null);        // HR's own signature on a packet
  const [reviewFor, setReviewFor] = useState(null);        // a packet built from Documents, being reviewed (Oct 14)
  const [packetRefresh, setPacketRefresh] = useState(0);
  const { canAccessModule } = useRole();
  const canSeePay = canAccessModule('hr_comp', 'owner', 'viewer');
  // Pipeline | Openings | Headcount (Neil, Oct 27 2026): hiring starts before the
  // candidate - a headcount request, then the job opening the careers page lists.
  const [hView, setHView] = useState('pipeline');
  const [openings, setOpenings] = useState([]);
  const [openingFilter, setOpeningFilter] = useState('');   // '' = every candidate
  const [openingFocus, setOpeningFocus] = useState('');     // a headcount request's Open In Hiring
  const loadOpenings = useCallback(() => { api.listOpenings().then(setOpenings).catch(() => {}); }, []);
  useEffect(() => { loadOpenings(); }, [loadOpenings]);
  // Headcount Requests are off per company until Settings turns them on (Neil,
  // Oct 30 2026): no Headcount tab without any, and where they are off HR
  // starts openings by hand (directOpeningCompanies).
  // canEdit is the server's answer (canEditHiring): until it comes, + New is
  // not offered - a viewer used to see it first (People review, 12/29/2026).
  // A read that FAILED has no answer, and + New must not vanish for good: it
  // then follows what People already knows about the caller (`canEditFallback`,
  // the test the chart uses); the server still refuses what it does not allow.
  const [hcMeta, setHcMeta] = useState({ showTab: false, directOpeningCompanies: [], canEdit: false, failed: false });
  useEffect(() => {
    Promise.resolve().then(() => api.headcountMeta())
      .then(m => setHcMeta({ showTab: !!m?.showTab, directOpeningCompanies: m?.directOpeningCompanies || [], canEdit: m?.canEditHiring !== false, failed: false }))
      .catch(() => setHcMeta(m => ({ ...m, failed: true })));
  }, []);
  const canAdd = hcMeta.failed ? !!canEditFallback : hcMeta.canEdit;
  // Roles typed in as Other on Add Candidate that have no hiring packet yet
  // (Neil, Oct 12) - the Packets button carries the count until each has one.
  const [needPackets, setNeedPackets] = useState([]);
  const loadNeedPackets = useCallback(() => {
    api.getPackets().then(p => setNeedPackets(p?.rolesNeedingPacket || [])).catch(() => {});
  }, []);
  useEffect(() => { loadNeedPackets(); }, [loadNeedPackets]);

  const loadCandidates = useCallback(() => {
    setLoadErr(false); setCandidates(null);
    api.getCandidates().then(setCandidates).catch(() => setLoadErr(true));
  }, []);
  useEffect(() => { loadCandidates(); }, [loadCandidates]);
  // Refresh the board (and the open card) without the full-page spinner.
  const refreshBoard = useCallback(() => api.getCandidates().then(rows => {
    setCandidates(rows);
    setDetail(d => (d ? rows.find(x => x.id === d.id) || d : d));
  }).catch(() => {}), []);

  function afterMove(c, stage, updated) {
    setCandidates(prev => prev.map(x => x.id === c.id ? { ...x, ...updated } : x));
    setDetail(stage === 'hired' ? null : { ...c, ...updated });
    if (stage === 'hired') {
      toastOk(`${candName(c)} hired - added to People as Onboarding (${updated.createdEmployee?.employeeCode || ''}).`);
      if (updated.createdEmployee) onEmployeeCreated(updated.createdEmployee);
    } else if (stage === 'rejected') toastOk(`${candName(c)} marked rejected.`);
    else toastOk(`${candName(c)} → ${STAGE_META[stage].label}.`);
    refreshBoard();          // the chip: a round this move withdrew, days in the new stage, votes still owed
  }
  // `extra`: { skip_to: true } from the card's Skip To (HR++, 12/16/2026).
  // Answers whether it moved, so the card keeps a typed note when it did not.
  async function moveStage(c, stage, note, extra = {}) {
    if (busy) return false;
    setBusy(true);
    let moved = false;
    try {
      afterMove(c, stage, await api.updateCandidate(c.id, { stage, stage_note: note || '', ...extra }));
      moved = true;
    } catch (err) { toastErr(err?.message || 'Could not update stage.'); }
    setBusy(false);
    return moved;
  }

  if (loadErr) return <ErrorBanner message="Couldn't load candidates right now." onRetry={loadCandidates} />;
  if (candidates === null) return <LoadingState />;

  // Neil, Oct 14: Hired and Rejected stay on the board ("there's no need to keep
  // this closed"); a rejected candidate leaves it when removed, or after 90 days.
  // The opening picked narrows the inactive list too, so its count follows the filter.
  const inactive = candidates.filter(c => c.inactive && (!openingFilter || c.openingId === openingFilter));
  const byStage = s => candidates.filter(c => c.stage === s && !c.inactive && (!openingFilter || c.openingId === openingFilter));
  const LANES = [...STAGES, 'rejected'];
  // The openings still taking candidates, with how many are on the board for each.
  const activeOpenings = openings.filter(o => ['draft', 'open', 'paused'].includes(o.status) || o.id === openingFilter);
  const viewTabs = (
    <div className="wk-seg" role="tablist" aria-label="Hiring">
      {[['pipeline', 'Pipeline'], ['openings', `Openings${activeOpenings.length ? ` ${activeOpenings.length}` : ''}`], ...(hcMeta.showTab ? [['headcount', 'Headcount']] : [])].map(([k, label]) => (
        <button key={k} type="button" role="tab" aria-selected={hView === k} onClick={() => { setHView(k); setOpeningFocus(''); if (k === 'pipeline') { refreshBoard(); loadOpenings(); } }}
          className={hView === k ? 'on' : undefined}>{label}</button>
      ))}
    </div>
  );
  if (hView !== 'pipeline') {
    return (
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>{viewTabs}</div>
        <Suspense fallback={<SkeletonBlocks count={3} height={64} />}>
          {hView === 'openings'
            ? <JobOpenings key={openingFocus || 'all'} focusId={openingFocus} toastOk={toastOk} toastErr={toastErr} canSeePay={canSeePay} directCompanies={hcMeta.directOpeningCompanies}
              onCreated={loadOpenings} onFilterPipeline={id => { setOpeningFilter(id); setHView('pipeline'); refreshBoard(); loadOpenings(); }} />
            : <HeadcountRequests toastOk={toastOk} toastErr={toastErr} onOpenOpening={id => { setOpeningFocus(id); setHView('openings'); loadOpenings(); }} />}
        </Suspense>
      </div>
    );
  }

  // Drag a card to another stage (Neil, Oct 14: "you should be able to drag
  // and drop people ... you should be able to go backwards"). Each target runs
  // the same action its button does - Interview is reached by scheduling one.
  async function dropOn(id, stage) {
    setDragOver('');
    const c = candidates.find(x => x.id === id);
    if (!c || c.stage === stage) return;
    if (c.stage === 'hired') { toastErr(`${candName(c)} is hired - that is final.`); return; }
    const from = LANES.indexOf(c.stage), to = LANES.indexOf(stage);
    if (stage === 'rejected') {
      const why = await dialog.prompt(`Reject ${candName(c)}? Add a reason for the notes (optional).`, { title: 'Reject', confirmText: 'Reject' });
      if (why !== null) moveStage(c, 'rejected', why);
      return;
    }
    if (c.stage === 'rejected') {
      // A rejected candidate starts again: Screening or Applied, wherever the card was dropped.
      const back = stage === 'screening' ? 'screening' : 'applied';
      if (await dialog.confirm(`Reopen ${candName(c)} in ${STAGE_META[back].label}?`, { title: 'Reopen', confirmText: 'Reopen' })) moveStage(c, back, 'Reopened');
      return;
    }
    if (stage === 'hired') {      // by hand from any open stage (Neil, 12/15/2026)
      if (!c.canSkip) { toastErr('Only HR can mark someone hired by hand.'); return; }
      markHiredByHand(c);
      return;
    }
    if (stage === 'interview' && from < to) {
      if (!c.email) { toastErr('Add their email first (open them, then Edit) - the Teams invite goes there.'); return; }
      setScheduling({ candidate: c, replace: null });     // Interview means a scheduled interview
      return;
    }
    // Decision sits between Interview and Offer (Neil, Oct 19).
    if (stage === 'decision' && from < to && c.stage !== 'interview') { toastErr('Interview them first - schedule the interview.'); return; }
    if (stage === 'offer' && c.stage !== 'decision') {
      toastErr(c.stage === 'interview' ? 'Move them to Decision first - the interviewers and the department head decide before the offer.'
        : 'Interview them before the offer - schedule the interview first.');
      return;
    }
    // Into Offer means making the offer: the offer questions come up (Oct 14).
    if (stage === 'offer' && from < to) { setOfferFor(c); return; }
    if (to < from && !await dialog.confirm(`Move ${candName(c)} back to ${STAGE_META[stage].label}?`, { title: 'Move Back', confirmText: 'Move Back' })) return;
    moveStage(c, stage, to < from ? `Moved back to ${STAGE_META[stage].label}` : '');
  }
  // Only for an offer signed on paper - and never without saying why. The
  // last step is a hold (Hold to confirm): it makes an employee record.
  async function markHiredByHand(c) {
    let updated = null;
    const workerType = await askWorkerType(candName(c));
    if (!workerType) return;
    await dialog.prompt(`Mark ${candName(c)} hired without the hiring packet? Say why - for example "signed the offer on paper". They are added to People as Onboarding.`,
      { title: 'Mark Hired By Hand', confirmText: 'Mark Hired', doneText: 'Hired', required: true, hold: true, holdIcon: UserCheck,
        onConfirm: async (why) => {
          const text = String(why || '').trim();
          if (!text) throw new Error('Say why they are marked hired by hand.');
          updated = await api.updateCandidate(c.id, { stage: 'hired', stage_note: text, worker_type: workerType });
        } });
    if (updated) afterMove(c, 'hired', updated);
  }

  // The card face is the name, the role and ONE chip - its next step or what
  // blocks it (11/14/2026, components/hiring/HiringBoard.jsx). Days in the
  // stage are in its title; 7+ days shows a small dot.
  const scoreChip = c => (aiOn && c.interviewScore != null && !['hired', 'rejected'].includes(c.stage) ? (
    <span title="Calibrated interview score (0-100)"
      style={{ display: 'inline-flex', alignItems: 'center', fontSize: 11, fontWeight: 800, padding: '2px 8px', borderRadius: 12,
        background: c.interviewScore >= 70 ? 'hsla(var(--color-green),0.12)' : c.interviewScore >= 45 ? 'var(--warn-bg)' : 'hsla(var(--color-red),0.12)',
        color: c.interviewScore >= 70 ? 'hsl(var(--color-green))' : c.interviewScore >= 45 ? 'var(--warn-fg)' : 'hsl(var(--color-red))' }}>
      Score {c.interviewScore}
    </span>
  ) : null);
  const card = c => (
    <CandidateCard key={c.id} c={c} draggable={!isMobile && c.stage !== 'hired' && c.canEdit !== false} onOpen={setDetail} scoreChip={scoreChip(c)} />
  );
  const shown = candidates.filter(c => !openingFilter || c.openingId === openingFilter);
  const summary = boardSummary(shown);
  const WORK_LANES = STAGES.filter(s => s !== 'hired');

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
        {viewTabs}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {/* Neil, Oct 14: the questionnaires and the documents are settings -
              set up in Settings > Hiring & Onboarding, never edited on the board. */}
          <button className="secondary-btn"
            onClick={() => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'admin-console', sub: 'hiring' } }))}
            title={needPackets.length ? `${needPackets.map(r => r.name).join(', ')} - added while hiring, no hiring documents yet` : 'Hiring documents and interview questionnaires, in Settings'}
            style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6,
              ...(needPackets.length ? { borderColor: '#b45309', color: 'var(--dk-amber-ink, #b45309)', background: 'rgba(180,83,9,0.08)', fontWeight: 700 } : {}) }}>
            {needPackets.length > 0 && <AlertTriangle size={13} />}
            Hiring Setup
            {needPackets.length > 0 && (
              <span style={{ fontSize: 11, fontWeight: 800, padding: '1px 7px', borderRadius: 999, background: '#b45309', color: '#fff' }}>{needPackets.length}</span>
            )}
          </button>
          {aiOn && <button className="secondary-btn" style={{ fontSize: 13 }} onClick={() => setLbOpen(true)}>Leaderboard</button>}
          {inactive.length > 0 && (
            <button className="secondary-btn" style={{ fontSize: 13 }} onClick={() => setShowInactive(s => !s)}
              title="Rejected candidates removed from the board, or rejected more than 90 days ago">
              {showInactive ? 'Hide' : 'Show'} Inactive ({inactive.length})
            </button>
          )}
          {/* "+ New", the one create button across Nexus (Neil, 11/13/2026). */}
          {canAdd && <NewButton items={[{ key: 'candidate', label: 'Candidate' }]} onPick={() => setAddOpen(true)} />}
        </div>
      </div>

      {/* One line instead of four stat tiles, one select instead of a row of
          opening chips (11/14/2026). */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
        <div data-testid="hiring-summary" style={{ fontSize: 13, color: 'var(--muted)', flex: '1 1 260px' }}>{summary.text}</div>
        {activeOpenings.length > 0 && (
          <FilterSelect aria-label="Job opening" label="Job Opening" value={openingFilter} onChange={setOpeningFilter}
            style={{ fontSize: 13, padding: '6px 10px', width: 'auto', maxWidth: 280 }}>
            <option value="">All Openings</option>
            {activeOpenings.map(o => (
              <option key={o.id} value={o.id}>{o.title} ({candidates.filter(c => c.openingId === o.id && !c.inactive).length})</option>
            ))}
          </FilterSelect>
        )}
      </div>

      {candidates.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '56px 20px', color: 'var(--muted)', border: '1px dashed var(--line)', borderRadius: 14 }}>
          <UserPlus size={32} style={{ opacity: .25, display: 'block', margin: '0 auto 10px' }} />
          <div style={{ fontSize: 14, fontWeight: 600 }}>No candidates yet.</div>
          <div style={{ fontSize: 13, marginTop: 4 }}>Add one and walk them through Applied → Hired - hiring creates the employee record automatically.</div>
        </div>
      ) : isMobile ? (
        /* Phone: stage-grouped stacks, same data as the desktop board */
        <div>
          {LANES.map(s => {
            const items = byStage(s);
            if (!items.length) return null;
            return (
              <div key={s} style={{ marginBottom: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '0 4px 8px' }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: `hsl(${STAGE_META[s].hue})` }} />
                  <b style={{ fontSize: 13 }}>{STAGE_META[s].label}</b>
                  <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 800, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 20, padding: '1px 8px', color: 'var(--muted)' }}>{items.length}</span>
                </div>
                {items.map(card)}
              </div>
            );
          })}
        </div>
      ) : (
        /* Desktop: the five working stages share the width, Hired and Rejected
           fold into one narrow column of two tiles - a 1280px window shows
           every name in full (11/14/2026). */
        <div data-testid="hiring-board" style={{ display: 'grid', gridTemplateColumns: `repeat(${WORK_LANES.length}, minmax(160px, 1fr)) 112px`, gap: 8, alignItems: 'stretch', overflowX: 'auto' }}>
          {WORK_LANES.map(s => {
            const items = byStage(s);
            return (
              <div key={s} role="list" aria-label={`${STAGE_META[s].label} lane`}
                onDragOver={e => { if (e.dataTransfer.types.includes('text/x-candidate')) { e.preventDefault(); if (dragOver !== s) setDragOver(s); } }}
                onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(''); }}
                onDrop={e => { e.preventDefault(); dropOn(e.dataTransfer.getData('text/x-candidate'), s); }}
                style={{ background: dragOver === s ? `hsla(${STAGE_META[s].hue},0.08)` : 'rgba(255,255,255,0.55)',
                  border: dragOver === s ? `1.5px dashed hsl(${STAGE_META[s].hue})` : '1px solid var(--line)', borderRadius: 14, padding: 8, minWidth: 0,
                  minHeight: 'max(420px, calc(100vh - 360px))', display: 'flex', flexDirection: 'column' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '2px 4px 10px' }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: `hsl(${STAGE_META[s].hue})` }} />
                  <b style={{ fontSize: 13 }}>{STAGE_META[s].label}</b>
                  <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 800, background: 'var(--mist)', border: '1px solid var(--line)', borderRadius: 20, padding: '0 7px', color: 'var(--muted)' }}>{items.length}</span>
                </div>
                {items.map(card)}
                {items.length === 0 && (
                  <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1.5px dashed var(--line)', borderRadius: 10, margin: '2px 2px 4px', minHeight: 90, padding: 8, textAlign: 'center' }}>
                    <span style={{ fontSize: 12, color: 'var(--muted)', opacity: 0.8 }}>No one in {STAGE_META[s].label.toLowerCase()}</span>
                  </div>
                )}
              </div>
            );
          })}
          <ClosedColumn candidates={shown} dragOver={dragOver} onDragState={setDragOver} onDrop={dropOn} onOpen={setDetail} />
        </div>
      )}
      {showInactive && inactive.length > 0 && (
        <div style={{ marginTop: 24 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)', paddingBottom: 8, marginBottom: 12, borderBottom: '1px solid var(--line)' }}>
            Inactive - Rejected and Off the Board ({inactive.length})
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 8 }}>
            {inactive.map(card)}
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>Open one and click Reopen to put them back in the pipeline.</div>
        </div>
      )}

      {addOpen && <CandidateFormModal onClose={() => setAddOpen(false)} toastOk={toastOk} toastErr={toastErr}
        onSaved={(c, next) => {
          setCandidates(prev => [c, ...prev]);
          // The interview already happened and went well: straight to the offer (12/08/2026).
          if (next?.makeOffer) setOfferFor(c);
          toastOk(c.roleCreated
            ? `${candName(c)} added. "${c.roleCreated}" is now a role of the company - add its hiring documents in Settings > Hiring & Onboarding.`
            : `${candName(c)} added to the pipeline.`);
          refreshBoard();
          if (c.roleCreated) loadNeedPackets();
        }} />}
      {detail && <CandidateDetailModal candidate={detail} onClose={() => setDetail(null)} onStage={moveStage} onSendForSignature={onSendForSignature} busy={busy}
        onMarkHired={c => markHiredByHand(c)}
        refreshKey={packetRefresh}
        onUpdated={u => { if (u) { setCandidates(prev => prev.map(x => x.id === u.id ? { ...x, ...u } : x)); setDetail(d => d && d.id === u.id ? { ...d, ...u } : d); } else refreshBoard(); }}
        onEdit={(cand, o) => { setEditEmailOnly(!!o?.emailOnly); setEditing(cand); }}
        onOpenPerson={onOpenPerson ? cand => { setDetail(null); onOpenPerson(cand.employeeId); } : undefined}
        onSchedule={(cand, replace) => setScheduling({ candidate: cand, replace: replace || null })}
        onOpenRoom={cand => { setDetail(null); setIvFor(cand); }}
        onSendPacket={cand => setPacketFor(cand)} onMakeOffer={cand => setOfferFor(cand)} onSignPacket={setSignParty}
        toastOk={toastOk} toastErr={toastErr} />}
      {/* Whoever makes an offer enters its pay - no Pay & Benefits grant needed for their own offer (Neil, 12/09/2026). */}
      {offerFor && <OfferModal candidate={offerFor} canSeePay toastErr={toastErr}
        onClose={() => setOfferFor(null)}
        onMoveWithout={cand => { setOfferFor(null); moveStage(cand, 'offer', 'Moved to Offer - no offer letter set up yet'); }}
        onStarted={ev => {
          setOfferFor(null); setPacketRefresh(n => n + 1); refreshBoard();
          setDetail(d => (d && d.id === ev.candidateId ? { ...d, stage: 'offer' } : d));
          // Check the filled-in letter and send it - the same review every packet uses.
          setReviewFor(ev.id);
        }} />}
      {scheduling && <ScheduleInterviewModal candidate={scheduling.candidate} replace={scheduling.replace}
        onClose={() => setScheduling(null)} toastOk={toastOk} toastErr={toastErr}
        onScheduled={() => { setScheduling(null); setPacketRefresh(n => n + 1); refreshBoard(); }} />}
      {editing && <CandidateFormModal candidate={editing} emailOnly={editEmailOnly} onClose={() => setEditing(null)} toastErr={toastErr}
        onSaved={u => {
          setCandidates(prev => prev.map(x => x.id === u.id ? { ...x, ...u } : x)); setDetail(d => d && d.id === u.id ? { ...d, ...u } : d); toastOk(`${candName(u)} updated.`);
          refreshBoard();
          // The open card reloads: the "Details changed" note, and who makes the final call if the role moved.
          setPacketRefresh(n => n + 1);
        }} />}
      {packetFor && <SendHiringPacketModal candidate={packetFor} canSeePay={canSeePay} toastErr={toastErr}
        onClose={() => setPacketFor(null)}
        onSent={ev => {
          setPacketFor(null); setPacketRefresh(n => n + 1);
          if (ev.openReview) setReviewFor(ev.id);
          else if (ev.intakeUrl) toastOk(`Details link sent to ${ev.subjectEmail}. The documents are generated when they fill it in.`);
          else if (ev.senderPartyId) setSignParty(ev.senderPartyId);
          else toastOk(`Hiring packet sent to ${ev.subjectEmail}.`);
        }} />}
      {reviewFor && <PacketReview eventId={reviewFor} onClose={() => setReviewFor(null)}
        onChanged={() => setPacketRefresh(n => n + 1)} onSignNow={setSignParty} toastOk={toastOk} toastErr={toastErr} />}
      <PacketSigner partyId={signParty} toastOk={toastOk} toastErr={toastErr}
        onClose={() => { setSignParty(null); setPacketRefresh(n => n + 1); }}
        onDone={() => {
          setSignParty(null); setPacketRefresh(n => n + 1);
          toastOk('Signed - the new hire has been emailed the packet to sign.');
        }} />
      {aiOn && lbOpen && <LeaderboardModal onClose={() => setLbOpen(false)} toastOk={toastOk} toastErr={toastErr} />}
      {ivFor && <InterviewPanel candidate={ivFor} onClose={() => { setIvFor(null); refreshBoard(); }} toastOk={toastOk} toastErr={toastErr}
        onDecision={(kind, cand) => {
          // The offer and the rejection wait for the Decision step (Oct 19).
          if (kind === 'another') setScheduling({ candidate: cand, replace: null });
        }} />}
    </div>
  );
}
