// The candidate card in Hiring (Neil, Oct 8 and Oct 14). Each stage has ONE
// obvious next step and nothing that belongs to a later stage:
//
//   Applied    - the resume came in: Move To Screening, or Reject
//   Screening  - screening notes, then Schedule Interview, or Reject
//                ("the action should not be moved to interview. It should be
//                schedule an interview")
//   Interview  - the rounds with date, time and who it is with; Open the
//                Interview Room when they come in; Move To Decision, or Reject
//   Decision   - (Neil, Oct 19) every interviewer answers Yes or No and why on
//                their "Decide on" task, the department head makes the final
//                call; then Make Offer (green) or Reject (red)
//   Offer      - the offer letter (Neil, Oct 14): Move To Offer opens Make An
//                Offer, the letter is verified by HR and signed by the
//                candidate only (Neil, Oct 22 2026: the company never signs
//                an offer), and that signature is the hire; another round
//                still possible (moves them back to Interview); Mark Hired By
//                Hand for paper
//   Hired      - the hiring packet ("right to work compliance") follows the
//                signed offer by itself - its status shows here
//   Rejected   - Reopen, or Remove From Board
//
// Laid out so it is clear where they are (Neil: "I'm not clear on what step
// I'm on"): the stages as a progress bar across the top, one Next box with
// the one thing to do, and the rest in tabs - Overview, Notes, Interviews,
// Offer & Documents - instead of one long scroll (Pranshu, Oct 15).
// Scheduling is one path (HiringSchedule.jsx) - it sends the Teams invite
// and moves the stage.
import { useEffect, useRef, useState } from 'react';
import { X, CalendarDays, FileText, FileSignature, XCircle, ChevronRight, Video, ClipboardList,
         RotateCcw, Trophy, Undo2, Check, CheckCircle2, Circle, AlertTriangle, Settings, ThumbsUp, ThumbsDown, Clock, Ban,
         ChevronDown, UserCheck, CircleDot } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { askWorkerType } from './hiring/askWorkerType';
import { formatDateTime } from '../lib/datetime';
import { Spinner } from './AsyncState';
import { HiringPacketStatus, packetIsActive, usDay } from './HiringPacket';
import { useEntities } from '../lib/queries';
import { RecordingLine } from './Interviews';
import CandidateNotes from './CandidateNotes';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';
import AnchoredMenu from './AnchoredMenu';
import { Modal } from '../tasks/components';
import { useHiringAi } from './hiring/useHiringAi';
import { formatPhone } from '../lib/phone';
import { openFile } from '../lib/openFile';

export const STAGES = ['applied', 'screening', 'interview', 'decision', 'offer', 'hired'];
export const STAGE_META = {
  applied:   { label: 'Applied',   hue: '215,15%,55%' },
  screening: { label: 'Screening', hue: '215,75%,45%' },
  interview: { label: 'Interview', hue: '30,80%,48%' },
  decision:  { label: 'Decision',  hue: '190,70%,36%' },
  offer:     { label: 'Offer',     hue: '271,60%,48%' },
  hired:     { label: 'Hired',     hue: '142,60%,35%' },
  rejected:  { label: 'Rejected',  hue: '350,65%,48%' },
};
export const candName = c => [c.firstName, c.lastName].filter(Boolean).join(' ');

// Where the offer stands, one step per line (Pranshu, Oct 15 2026: "it
// should show that the candidate has signed and HR too"). From the latest
// offer letter that was not voided; the hiring packet step reads the packet
// that follows it - it goes out by itself once the candidate has signed. The
// candidate is the offer's only signer (Neil, Oct 22 2026); a company step
// shows only on an offer sent before that, where HR signed too.
// Hiring Progress (Neil, 11/04/2026): every step to come is listed from the
// start, grey until it is done - through the hiring packet to the end.
export function offerSteps(events, firstName = '') {
  const all = events || [];
  const offers = all.filter(e => e.kind === 'offer');
  const ev = offers.find(e => e.status !== 'voided') || null;
  if (!ev) return null;
  const parties = ev.parties || [];
  const company = parties.filter(p => !p.isSubject && ['signer', 'countersigner', 'witness'].includes(p.partyRole || 'signer'));
  const cand = parties.find(p => p.isSubject);
  const when = (iso) => (iso ? formatDateTime(iso) : '');
  const verified = !!ev.verifiedAt || !['review', 'intake'].includes(ev.status);
  const companySigned = company.length > 0 && company.every(p => p.signedAt);
  const candSigned = !!cand?.signedAt || ev.status === 'completed';
  const hire = all.find(e => e.kind === 'hire' && e.status !== 'voided');
  const voidedPacket = !hire && ev.status === 'completed' && all.some(e => e.kind === 'hire' && e.status === 'voided');
  const stuck = (ev.flags || []).find(f => f.code === 'packet_not_started');
  const who = firstName || 'The candidate';
  const companyStep = company.length > 0 && {
    key: 'company', label: companySigned ? `Signed by ${company.map(p => p.name).filter(Boolean).join(', ') || 'the company'}` : 'Waiting for the company (HR) to sign',
    done: companySigned, at: when(company.map(p => p.signedAt).filter(Boolean).sort().pop()) };
  const companyFirst = !!companyStep && !!cand && company.some(p => p.order < cand.order);
  // No "Checked by HR" line (Neil, 12/09/2026: "this is giving a false illusion
  // that HR has reviewed it when HR hasn't"): the letter is created, then sent.
  // While it has not gone out yet, one line says so - it is never hidden.
  const steps = [
    { key: 'prepared', label: verified ? 'Offer letter created and sent' : 'Offer letter created', done: true, at: when(ev.verifiedAt || ev.createdAt) },
    !verified && { key: 'unsent', label: 'Not sent yet - check it and click Verify And Send', done: false },
    companyFirst && companyStep,
    { key: 'candidate', label: candSigned ? `Signed by ${who}` : `Waiting for ${who} to sign (no login)`, done: candSigned, at: when(cand?.signedAt) },
    !companyFirst && companyStep,
    { key: 'packet', label: hire ? 'Hiring packet sent' : voidedPacket ? 'The hiring packet was voided - click Start Hiring Packet Again' : stuck ? `Hiring packet did not start - ${stuck.message}` : `Hiring packet - goes out by itself once ${who === 'The candidate' ? 'they have' : `${who} has`} signed`,
      done: !!hire, error: !hire && (!!stuck || voidedPacket), at: when(hire?.createdAt) },
    ...packetSteps(hire, who),
  ].filter(Boolean);
  const ended = ['declined', 'expired'].includes(ev.status) ? ev.status : '';
  // Where it stands right now (Neil, 12/18/2026: "I want to know, where am I?").
  const current = ended ? null : steps.find(s => !s.done) || null;
  return { steps, ended, current, declineReason: ev.declineReason || '' };
}

// The hiring packet's own steps - listed (not done) before it exists.
function packetSteps(hire, who) {
  const parties = hire?.parties || [];
  const cand = parties.find(p => p.isSubject);
  const company = parties.filter(p => !p.isSubject && ['signer', 'countersigner', 'witness'].includes(p.partyRole || 'signer'));
  const finished = hire?.status === 'completed';
  const signed = finished || !!cand?.signedAt;
  const countersigned = finished || (company.length > 0 && company.every(p => p.signedAt));
  const when = (iso) => (iso ? formatDateTime(iso) : '');
  const paper = !!hire?.inputs?.paper_path;    // Signed On Paper: HR uploaded the scan (11/05/2026)
  // Two lines, not four (Neil, 12/09/2026: "I don't think you need a separate
  // step for waiting for them to sign versus fill in details"): the person
  // completes the packet - their details and their signature - then hiring is
  // complete. A company signature still to come is said on the last line.
  const companyWaits = signed && !finished && company.length > 0 && !countersigned;
  const dead = ['declined', 'expired'].includes(hire?.status) ? hire.status : '';
  return [
    dead ? { key: 'packetDone', label: `The hiring packet ${dead === 'expired' ? 'expired' : 'was declined'} - click Start Hiring Packet Again`, done: false, error: true }
      : { key: 'packetDone', label: paper ? `Hiring packet completed on paper by ${who}` : signed ? `Hiring packet completed by ${who}` : `Waiting for ${who} to complete the hiring packet`,
      done: signed, at: when(paper ? hire.completedAt : cand?.signedAt) },
    { key: 'complete', label: companyWaits ? 'Hiring complete - once the company has signed too' : 'Hiring complete', done: finished, at: when(hire?.completedAt) },
  ];
}

function OfferProgress({ events, firstName }) {
  const st = offerSteps(events, firstName);
  if (!st) return null;
  return (
    <div role="list" aria-label="Hiring progress" style={{ marginBottom: 16, display: 'grid', gap: 8 }}>
      <div style={{ fontSize: 15, fontWeight: 700 }}>Hiring Progress</div>
      {st.ended && (
        <div style={{ fontSize: 13, color: 'hsl(var(--color-red))', fontWeight: 600 }}>
          The offer was {st.ended}{st.declineReason ? ` - ${st.declineReason}` : ''}. Make the offer again to continue.
        </div>
      )}
      {st.steps.map(s => {
        // The step it is on now stands out: the live accent on its mark, its words in full ink.
        const now = s === st.current && !s.error;
        return (
        <div key={s.key} role="listitem" data-step={s.key} data-done={s.done || undefined} data-now={now || undefined} aria-current={now ? 'step' : undefined}
          style={{ display: 'flex', alignItems: 'center', gap: 9, fontSize: 13, color: s.done || now ? 'var(--ink)' : s.error ? 'var(--warn-fg)' : 'var(--muted)' }}>
          {s.done ? <CheckCircle2 size={16} style={{ color: 'hsl(var(--color-green))', flexShrink: 0 }} />
            : s.error ? <AlertTriangle size={16} style={{ flexShrink: 0 }} />
              : now ? <CircleDot size={16} style={{ color: 'var(--wk-live)', flexShrink: 0 }} />
                : <Circle size={16} style={{ flexShrink: 0, opacity: 0.6 }} />}
          <span style={{ flex: 1, minWidth: 0, fontWeight: now ? 700 : s.done ? 600 : 500 }}>{s.label}{now ? ' - now' : ''}</span>
          {s.at && <span style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }}>{s.at}</span>}
        </div>
        );
      })}
    </div>
  );
}

// The Decision step (Neil, Oct 19): each interviewer's Yes / No and why, from
// their "Decide on" task, and the department head's final call.
function DecisionPanel({ candidateId, refreshKey, onReload }) {
  const [d, setD] = useState(null);
  useEffect(() => { api.candidateDecision(candidateId).then(setD).catch(() => setD(false)); }, [candidateId, refreshKey]);
  if (d === null) return <div style={{ marginBottom: 16 }}><Spinner size={16} /></div>;
  if (!d) {
    return (
      <div style={{ fontSize: 13, color: 'hsl(var(--color-red))', marginBottom: 16 }}>
        Could not load the interview feedback. <button className="secondary-btn" style={{ fontSize: 12, padding: '2px 10px', marginLeft: 6 }} onClick={onReload}>Try Again</button>
      </div>
    );
  }
  const final = d.decision === 'hire' ? ['Hire', 'green'] : d.decision === 'reject' ? ['Reject', 'red'] : null;
  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 12, padding: '12px 14px', marginBottom: 18 }}>
      <div style={{ fontSize: 13, fontWeight: 800 }}>Interview Feedback</div>
      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>Answered on the "Decide on" task with Yes or No and why.</div>
      {d.votes.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--warn-fg)', padding: '8px 0' }}>Nobody to ask - set the department&apos;s head in Settings &gt; Companies &gt; the company &gt; Departments.</div>
      ) : d.votes.map(v => (
        <div key={v.email} style={{ display: 'flex', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)', alignItems: 'flex-start' }}>
          {v.vote === 'yes' ? <ThumbsUp size={15} style={{ color: 'hsl(var(--color-green))', flexShrink: 0, marginTop: 2 }} aria-label="Yes" />
            : v.vote === 'no' ? <ThumbsDown size={15} style={{ color: 'hsl(var(--color-red))', flexShrink: 0, marginTop: 2 }} aria-label="No" />
              : <Clock size={15} style={{ color: 'var(--muted)', flexShrink: 0, marginTop: 2 }} aria-label="Waiting" />}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {v.name}
              {v.final && <span style={{ marginLeft: 8, padding: '1px 8px', borderRadius: 10, fontSize: 11, fontWeight: 700, background: 'var(--mist)', color: 'var(--muted)' }}>Final Call</span>}
            </div>
            <div style={{ fontSize: 13, color: 'var(--muted)', wordBreak: 'break-word', marginTop: 1 }}>{v.vote ? v.note : 'Waiting for their answer'}</div>
          </div>
          {v.at && <span style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }}>{formatDateTime(v.at)}</span>}
        </div>
      ))}
      <div style={{ marginTop: 10, fontSize: 13 }}>
        {final
          ? <><b style={{ color: `hsl(var(--color-${final[1]}))` }}>Final Call: {final[0]}</b><span style={{ color: 'var(--muted)' }}> - {d.decisionByName}, {formatDateTime(d.decisionAt)}</span></>
          : <span style={{ color: 'var(--muted)' }}>Waiting on {d.deciderName || 'the department head'} for the final call.</span>}
      </div>
      {/* Not set up (Neil, 12/08/2026): say why the final call is not a department head, and where to fix it. */}
      {d.noHead && !final && d.votes.length > 0 && (
        <div style={{ marginTop: 6, fontSize: 13, color: 'var(--warn-fg)' }}>
          {d.department ? `${d.department} has` : 'This role\'s department has'} no department head, so {d.deciderName || 'HR'} makes the final call.{' '}
          <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('nexus:navigate', {
            detail: { view: 'admin-console', sub: d.companyId ? `companies:company-profile@${d.companyId}` : 'companies' } }))}
            style={{ background: 'none', border: 'none', padding: 0, color: 'var(--pine)', fontWeight: 600, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit' }}>
            Set One
          </button>
        </div>
      )}
    </div>
  );
}

const NEXT_STEP = {
  applied: 'Read the resume, then move them to Screening - or reject.',
  screening: 'Add your screening notes, then schedule the interview - or reject.',
  interview: 'Open the Interview Room when they come in. When it is over (End Interview, or Nexus sees the meeting has ended) they move to Decision.',
  decision: 'Everyone who interviewed them answers Yes or No and why on their "Decide on" task, and the department head makes the final call. Then Make Offer - or Reject.',
  offer: 'HR checks the offer letter, then they sign it (no login) - nobody signs an offer for the company. When they have signed, they are hired and their hiring packet goes out by itself.',
  rejected: 'Closed. Reopen to put them back in the pipeline, or remove them from the board.',
  hired: 'Hired - their record is in People. Their hiring packet (right to work paperwork) is tracked below and on their Checklist.',
};
const ROUND_STATUS = {
  scheduled: ['Scheduled', 'blue'], live: ['In Progress', 'orange'], completed: ['Completed', 'gray'],
  scored: ['Scored', 'green'], canceled: ['Canceled', 'gray'],
};
const chip = (tone) => ({ padding: '2px 9px', borderRadius: 12, fontSize: 11, fontWeight: 700,
  background: tone === 'gray' ? 'var(--mist)' : `hsla(var(--color-${tone}),0.12)`, color: tone === 'gray' ? 'var(--muted)' : `hsl(var(--color-${tone}))` });
// Reject is a quiet red word on the left, the way forward the one green
// button in the Next box (Neil, Oct 19: "red or green"; 11/14/2026).
const rejectBtn = { background: 'none', border: 'none', borderRadius: 8, padding: '7px 4px', fontSize: 13, cursor: 'pointer', color: 'hsl(var(--color-red))', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5, fontFamily: 'Inter,sans-serif' };
const goGreen = { background: 'hsl(var(--color-green-solid))', borderColor: 'hsl(var(--color-green-solid))', color: '#fff' };

// The stages as a bar: done, here, still to come. Rejected shows on its own.
// A skipped interview is drawn skipped - a dashed circle, its name struck
// through - never a plain tick and never extra words that run into the next
// stage (11/14/2026). Wide: six steps, each name under its circle. Narrow
// (under 641px, or a sheet under 560px): "<Stage> - Step N of 6" over a thin
// six-segment track. Both are drawn; style.css's "Hiring stage bar" block
// shows the one that fits.
export function StageBar({ stage, interviewSkipped = false }) {
  if (stage === 'rejected') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 0 4px', fontSize: 13, fontWeight: 700, color: `hsl(${STAGE_META.rejected.hue})` }}>
        <XCircle size={15} /> Rejected
      </div>
    );
  }
  const at = STAGES.indexOf(stage);
  const state = (s, i) => (i === at ? 'here' : i < at ? (s === 'interview' && interviewSkipped ? 'skipped' : 'done') : 'todo');
  const here = STAGE_META[stage] || STAGE_META.applied;
  return (
    <div className="hc-stagebar">
      <ol className="hc-stagebar-wide" aria-label="Hiring stages" style={{ display: 'flex', listStyle: 'none', margin: 0, padding: '14px 0 4px' }}>
        {STAGES.map((s, i) => {
          const st = state(s, i);
          const hue = STAGE_META[s].hue;
          return (
            <li key={s} aria-current={st === 'here' ? 'step' : undefined} data-stage={s} data-state={st}
              aria-label={`${STAGE_META[s].label}${st === 'skipped' ? ' - skipped' : st === 'done' ? ' - done' : ''}`}
              style={{ position: 'relative', flex: '1 1 0', minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
              {i < STAGES.length - 1 && (
                <span aria-hidden="true" style={{ position: 'absolute', top: 12, left: 'calc(50% + 17px)', right: 'calc(-50% + 17px)', height: 2,
                  background: i < at ? 'hsla(var(--color-green),0.45)' : 'var(--line)' }} />
              )}
              <span aria-hidden="true" style={{ width: 26, height: 26, borderRadius: 13, boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 800,
                background: st === 'here' ? `hsl(${hue})` : st === 'done' ? 'hsla(var(--color-green),0.15)' : 'transparent',
                color: st === 'here' ? '#fff' : st === 'done' ? 'hsl(var(--color-green))' : 'var(--muted)',
                border: st === 'here' ? 'none' : st === 'skipped' ? '1.5px dashed var(--muted)' : st === 'done' ? '1px solid hsla(var(--color-green),0.35)' : '1px solid var(--line)',
                boxShadow: st === 'here' ? `0 0 0 4px hsla(${hue},0.16)` : 'none' }}>
                {st === 'done' ? <Check size={12} /> : st === 'skipped' ? '' : i + 1}
              </span>
              <span style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12,
                fontWeight: st === 'here' ? 800 : 600, textDecoration: st === 'skipped' ? 'line-through' : 'none',
                color: st === 'here' ? `hsl(${hue})` : st === 'done' ? 'var(--ink)' : 'var(--muted)' }}>
                {STAGE_META[s].label}
              </span>
            </li>
          );
        })}
      </ol>
      <div className="hc-stagebar-narrow" style={{ padding: '12px 0 4px' }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: `hsl(${here.hue})` }}>
          {here.label} <span style={{ color: 'var(--muted)', fontWeight: 600 }}>- Step {at + 1} of {STAGES.length}</span>
        </div>
        <div style={{ display: 'flex', gap: 4, marginTop: 8 }}>
          {STAGES.map((s, i) => {
            const st = state(s, i);
            return (
              <span key={s} data-seg={st} style={{ flex: 1, height: 4, borderRadius: 2, boxSizing: 'border-box',
                background: st === 'done' ? 'hsl(var(--color-green-solid))' : st === 'here' ? 'hsl(var(--color-purple-solid))' : st === 'skipped' ? 'transparent' : 'var(--line)',
                border: st === 'skipped' ? '1px dashed var(--muted)' : 'none' }} />
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default function CandidateDetailModal({
  candidate: c, onClose, onStage, onUpdated, busy, refreshKey,
  onEdit, onSchedule, onOpenRoom, onSendPacket, onMakeOffer, onSignPacket, onSendForSignature, onOpenPerson, onMarkHired, toastOk, toastErr,
}) {
  const [rounds, setRounds] = useState(null);
  const [packetEvents, setPacketEvents] = useState(null);
  const [packetPick, setPacketPick] = useState(null);   // which packet Send will use (Offer stage)
  useEffect(() => {
    if (c.stage !== 'offer') { setPacketPick(null); return; }
    api.hiringPacketOptions(c.id).then(setPacketPick).catch(() => setPacketPick({ picked: null, options: [] }));
  }, [c.id, c.stage, c.roleId, refreshKey]);
  // The draft in the Notes box goes along with a move made from this card.
  const [note, setNote] = useState('');
  const [notesKey, setNotesKey] = useState(0);
  const [resumeBusy, setResumeBusy] = useState(false);
  const resumeRef = useRef(null);
  const hiredRow = useRef(null);       // the row Mark Hired answered with, shown once its check has been seen
  // The tab that matters for the stage opens first.
  const [tab, setTab] = useState(() => (c.stage === 'interview' ? 'interviews' : ['offer', 'hired'].includes(c.stage) ? 'documents' : 'overview'));
  const [decisionKey, setDecisionKey] = useState(0);

  useEffect(() => { api.ivList(c.id).then(setRounds).catch(() => setRounds([])); }, [c.id, c.stage, refreshKey]);
  const aiOn = useHiringAi();
  // The packet status re-reads after a Void from the footer.
  const [docsKey, setDocsKey] = useState(0);
  const docsRefresh = `${refreshKey ?? ''}-${docsKey}`;

  const sm = STAGE_META[c.stage] || STAGE_META.applied;
  const closed = c.stage === 'hired' || c.stage === 'rejected';
  const live = (rounds || []).filter(r => r.status !== 'canceled');
  const upcoming = live.filter(r => ['scheduled', 'live'].includes(r.status));
  const hadInterview = live.some(r => ['completed', 'scored'].includes(r.status));
  const roomAllowed = ['interview', 'decision', 'offer'].includes(c.stage) && live.length > 0;
  const packetOut = packetIsActive(packetEvents);
  // HR's own turn on an offer or packet sent before Oct 22 2026, when the
  // company still signed first - it keeps working until it is signed or voided.
  // Nothing new waits on HR: the person signs first (Neil, Oct 22 2026).
  const awaitingMe = (packetEvents || []).find(e => ['offer', 'hire'].includes(e.kind) && e.status === 'awaiting_sender' && e.senderPartyId) || null;
  // Offer letters this company can send (Oct 14). The offer comes first
  // (Pranshu, Oct 15): with none set up, Move To Offer says so instead of
  // quietly moving the stage, and the hiring packet waits for a signed offer.
  // A failed check is an error (offerErr), never read as "none set up".
  const [offerChoices, setOfferChoices] = useState(null);
  const [offerErr, setOfferErr] = useState(false);
  const loadOfferChoices = () => api.offerOptions(c.id)
    .then(o => { const list = o.choices || []; setOfferChoices(list); setOfferErr(false); return list; })
    .catch(() => { setOfferErr(true); return null; });
  useEffect(() => {
    if (!['decision', 'offer'].includes(c.stage) || !onMakeOffer) { setOfferChoices(null); setOfferErr(false); return; }
    loadOfferChoices();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only whether there is an offer flow, not the callback's identity
  }, [c.id, c.stage, refreshKey, !!onMakeOffer]);
  const offers = onMakeOffer && (offerChoices === null || offerChoices.length > 0);
  const noOfferLetter = !!onMakeOffer && Array.isArray(offerChoices) && offerChoices.length === 0;
  const offerSigned = (packetEvents || []).some(e => e.kind === 'offer' && e.status === 'completed');
  const nowStep = ['offer', 'hired'].includes(c.stage) ? offerSteps(packetEvents, c.firstName)?.current || null : null;
  const goHiringSettings = () => { onClose?.(); window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'admin-console', sub: 'hiring' } })); };
  // Everything is editable until the offer goes out (Neil, 12/08/2026: "edit
  // and update at any stage of that process"; Pranshu: up to Offer). At Offer
  // the email alone stays editable (11/14/2026): a typo there would send the
  // offer letter nowhere, and the letter already out follows the corrected
  // address. The server holds the same line (routers/hr.py OFFER_LOCKED).
  // A People viewer reads the card and adds notes; the server refuses the rest (`canEdit` false).
  const viewOnly = c.canEdit === false;
  const canEdit = !viewOnly && ['applied', 'screening', 'interview', 'decision'].includes(c.stage);
  const canEditEmail = canEdit || (!viewOnly && c.stage === 'offer');
  const { data: entities } = useEntities();
  const companyName = (entities || []).find(e => e.id === c.company)?.name || '';
  // A move takes the note being written with it, then the box is clear.
  // A move that was refused leaves the note where it was typed.
  const moveWith = async (stage, words, extra) => {
    if (await onStage(c, stage, words, ...(extra ? [extra] : [])) === false) return;
    setNote(''); setNotesKey(k => k + 1);
  };
  const move = (stage, fallback = '') => moveWith(stage, note.trim() || fallback);
  // A note typed but not added is not lost to a stray click (11/14/2026):
  // closing asks first, and Add Note keeps it.
  async function addTypedNote() {
    try { await api.addCandidateNote(c.id, note.trim()); setNote(''); onClose(); }
    catch (e) { toastErr?.(e?.message || 'Could not add the note.'); }
  }
  async function uploadResume(file) {
    if (!file) return;
    setResumeBusy(true);
    try { const f = new FormData(); f.append('file', file); onUpdated?.(await api.candidateResumeUpload(c.id, f)); toastOk?.('Resume uploaded.'); }
    catch (e) { toastErr?.(e?.message || 'Could not upload the resume.'); }
    setResumeBusy(false);
    if (resumeRef.current) resumeRef.current.value = '';
  }
  async function viewResume() {
    try { await openFile(() => api.candidateResumeUrl(c.id)); }
    catch (e) { toastErr?.(e?.message || 'Could not open the resume.'); }
  }
  async function cancelRound(r) {
    if (!await dialog.confirm('Cancel this interview? The Teams invite is withdrawn.', { title: 'Cancel Interview', confirmText: 'Cancel Interview' })) return;
    try { await api.ivCancel(r.id); setRounds(await api.ivList(c.id)); onUpdated?.(null); toastOk?.('Interview canceled.'); }
    catch (e) { toastErr?.(e?.message || 'Could not cancel it.'); }
  }
  async function toOffer() {
    // An interview skipped on purpose (Skip Interview) is not a missing one.
    if (!hadInterview && !c.interviewSkippedBy && !await dialog.confirm('No interview has been completed yet. Make the offer anyway?', { title: 'Make Offer', confirmText: 'Continue' })) return;
    if (c.stage === 'decision' && c.decision !== 'hire' && !await dialog.confirm(
      c.decision === 'reject' ? 'The department head said No. Make the offer anyway?' : 'The department head has not made the final call yet. Make the offer anyway?',
      { title: 'Make Offer', confirmText: 'Continue' })) return;
    await makeOfferNow();
  }
  async function makeOfferNow() {
    // The offer questions come up right here (Neil: "right when you click move
    // to offer, these questions should come up").
    if (!onMakeOffer) { move('offer'); return; }   // a screen with no offer flow
    // Not loaded yet, or the last check failed: ask again before deciding.
    const list = (offerChoices === null || offerErr) ? await loadOfferChoices() : offerChoices;
    if (list === null) { toastErr?.('Could not check the offer letters for this company - try again.'); return; }
    if (!list.length) {
      // No offer letter set up: say so here, not by silently moving the stage
      // (Pranshu, Oct 15). The hiring packet follows a signed offer.
      const go = await dialog.confirm(
        `No offer letter is set up for ${companyName || 'this company'} yet. The offer letter comes first - once ${c.firstName ? `${c.firstName} has` : 'they have'} signed it, the hiring packet goes out by itself.\n\nAdd one under Settings > Hiring & Onboarding > Hiring Documents > Offer Letter, then click Move To Offer again.`,
        { title: 'Set Up an Offer Letter First', confirmText: 'Open Hiring Documents' });
      if (go) goHiringSettings();
      return;
    }
    onMakeOffer(c);
  }
  async function markHiredByHand() {
    // Neil, Oct 14: hiring "backwards" outside Nexus is what we are getting
    // away from - so a hire by hand always says why.
    if (onMarkHired) { onMarkHired(c); return; }
    const workerType = await askWorkerType(candName(c));
    if (!workerType) return;
    const why = note.trim() || await dialog.prompt(`Mark ${candName(c)} hired without the hiring packet? Say why - for example "signed the offer on paper".`,
      { title: 'Mark Hired By Hand', confirmText: 'Mark Hired', required: true });
    if (why) onStage(c, 'hired', why, { worker_type: workerType });
  }
  // Skip To (Pranshu, 12/16/2026): HR for the company sends them to any stage at
  // once. Offer opens Make An Offer and Hired is Mark Hired By Hand - each still
  // asks what it needs; the rest move now, with a note for the record.
  async function skipTo(stage) {
    if (stage === 'offer') { await makeOfferNow(); return; }
    if (stage === 'hired') { await markHiredByHand(); return; }
    const label = STAGE_META[stage].label;
    const why = await dialog.prompt(`Skip ${candName(c)} to ${label}? Add a note for the record (optional).`,
      { title: `Skip To ${label}`, confirmText: `Skip To ${label}`, defaultValue: note.trim() });
    if (why === null) return;
    moveWith(stage, why.trim() || `Skipped to ${label}`, { skip_to: true });
  }
  async function removeFromBoard(inactive) {
    try { onUpdated?.(await api.updateCandidate(c.id, { inactive })); toastOk?.(inactive ? `${candName(c)} removed from the board - find them under Inactive.` : `${candName(c)} is back on the board.`); }
    catch (e) { toastErr?.(e?.message || 'Could not update them.'); }
  }

  const primary = (label, onClick, icon, disabled, look) => (
    <button className="primary-btn" onClick={onClick} disabled={busy || disabled} data-next-action=""
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, ...look }}>
      {busy ? <Spinner size={14} /> : icon} {label}
    </button>
  );
  // An offer letter or hiring packet still out (11/14/2026): the server
  // refuses Reject, Another Interview and Mark Hired By Hand under it, so the
  // card says why instead of a 409, and Void sits right beside them.
  const openEvent = c.stage === 'offer' ? (packetEvents || []).find(e => ['offer', 'hire'].includes(e.kind)
    && ['intake', 'review', 'awaiting_sender', 'sent'].includes(e.status)) || null : null;
  const openWhat = openEvent ? (openEvent.kind === 'offer' ? 'offer letter' : 'hiring packet') : '';
  const voidFirst = openEvent ? `Void the ${openWhat} first` : '';
  async function voidOpen() {
    try { await api.voidLifeEvent(openEvent.id); toastOk?.(`The ${openWhat} was voided.`); }
    catch (e) { throw new Error(e?.message || 'Could not void it.', { cause: e }); }
  }
  const voidBtn = openEvent && !viewOnly && (
    <HoldButton key="void" size="sm" label={openEvent.kind === 'offer' ? 'Void Offer Letter' : 'Void Hiring Packet'} doneLabel="Voided" icon={Ban}
      holdMs={HOLD_RECORD_MS} onConfirm={voidOpen} onDone={() => { setDocsKey(k => k + 1); onUpdated?.(null); }}
      fallbackMessage={`Void the ${openWhat}? It can no longer be signed.`} />
  );
  // Reject asks for the reason, the same as dropping the card on Rejected
  // (11/14/2026); a note still in the box is offered as the reason.
  async function rejectWithReason() {
    const why = await dialog.prompt(`Reject ${candName(c)}? Add a reason for the notes (optional).`,
      { title: 'Reject', confirmText: 'Reject', defaultValue: note.trim() });
    if (why === null) return;
    moveWith('rejected', why.trim());
  }
  // Already in People, added there by hand or by Microsoft 365 (Neil,
  // 12/28/2026): the one thing left is to close the card onto that record.
  const here = !closed && c.inPeople ? c.inPeople : null;
  async function hiredAs() {
    try { hiredRow.current = await api.candidateHiredAs(c.id, here.id); }
    catch (e) { throw new Error(e?.message || 'Could not mark them hired.', { cause: e }); }
  }
  const hiredAsBtn = here && c.canSkip && !voidFirst && (
    <HoldButton key="hired-as" size="sm" label="Mark Hired" doneLabel="Hired" icon={UserCheck} holdMs={HOLD_RECORD_MS} onConfirm={hiredAs}
      onDone={() => { onUpdated?.(hiredRow.current); onUpdated?.(null); toastOk?.(`${candName(c)} marked hired.`); }}
      fallbackMessage={`Mark ${candName(c)} hired? Their card is joined to ${here.name} in People. Hired is final.`} />
  );
  const reject = !closed && !viewOnly && (
    <button type="button" onClick={rejectWithReason} disabled={busy || !!voidFirst} title={voidFirst || undefined}
      style={{ ...rejectBtn, ...(voidFirst ? { opacity: 0.5, cursor: 'not-allowed' } : null) }}>Reject</button>
  );
  const scheduleOrSay = () => (c.email ? onSchedule(c)
    : toastErr?.('Add the candidate\'s email first (Edit, top right) - the Teams invite goes there.'));
  const packetWaiting = onMakeOffer && !offerSigned && !(packetEvents || []).some(e => e.kind === 'hire' && e.status !== 'voided');

  // ONE next step, in the Next box (11/14/2026).
  const nextAction = viewOnly && c.stage !== 'hired' ? null : {
    applied: primary('Move To Screening', () => move('screening'), <ChevronRight size={14} />),
    screening: primary('Schedule Interview', scheduleOrSay, <Video size={14} />),
    interview: primary('Move To Decision', () => move('decision'), <ChevronRight size={14} />),
    decision: noOfferLetter ? primary('Set Up Offer Letter', toOffer, <Settings size={14} />)
      : primary('Make Offer', toOffer, <FileSignature size={14} />, false, goGreen),
    offer: awaitingMe && onSignPacket ? primary('Sign Now', () => onSignPacket(awaitingMe.senderPartyId), <FileSignature size={14} />)
      : !packetOut && noOfferLetter ? primary('Set Up Offer Letter', goHiringSettings, <Settings size={14} />)
        : !packetOut && offers && !offerSigned ? primary('Make Offer', () => onMakeOffer(c), <FileSignature size={14} />, packetEvents === null, goGreen)
          : !packetOut && !onMakeOffer ? primary(packetPick?.picked?.engine === 'documents' ? 'Start Hiring Packet' : 'Send Hiring Packet',
            () => onSendPacket(c), <FileText size={14} />, packetEvents === null)
            : null,
    rejected: primary('Reopen', () => move('applied', 'Reopened'), <RotateCcw size={14} />),
    hired: c.employeeId && onOpenPerson ? primary('Open In People', () => onOpenPerson(c), <ChevronRight size={14} />) : null,
  }[c.stage] || null;

  // Everything else is under More: { key, label, icon, run, disabled, title }.
  // In Decision, Another Round stands in the footer instead (Neil, 12/08/2026:
  // "how do I go from a decision backwards to interview?").
  const roundBtn = c.stage === 'decision' && !viewOnly && (
    <button type="button" className="secondary-btn" onClick={scheduleOrSay} disabled={busy}
      style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <CalendarDays size={14} /> Another Round
    </button>
  );
  const more = viewOnly ? [] : [
    c.stage === 'interview' && { key: 'round', label: 'Another Round', icon: CalendarDays, run: scheduleOrSay },
    c.stage === 'offer' && { key: 'round', label: 'Another Interview', icon: Undo2, run: scheduleOrSay, disabled: !!voidFirst, title: voidFirst },
    roomAllowed && { key: 'room', label: 'Interview Room', icon: ClipboardList, run: () => onOpenRoom(c) },
    // From any open stage (Neil, 12/15/2026: an offer made outside Nexus).
    // HR for the company only, like Skip To (Neil, 12/16/2026).
    !closed && c.canSkip && { key: 'hand', label: 'Mark Hired By Hand', icon: UserCheck, run: markHiredByHand, disabled: !!voidFirst, title: voidFirst },
    // The hiring packet follows a signed offer (Pranshu, Oct 15): listed, but
    // not clickable, until the candidate has signed - it then goes out by itself.
    c.stage === 'offer' && packetWaiting && { key: 'packet', label: 'Send Hiring Packet', icon: FileText, disabled: true,
      title: `Goes out by itself once ${c.firstName || 'the candidate'} has signed the offer letter` },
    c.stage === 'rejected' && !c.inactive && { key: 'remove', label: 'Remove From Board', icon: XCircle, run: () => removeFromBoard(true) },
  ].filter(Boolean);

  const offerClosed = c.stage === 'rejected' ? 'Reopen them first' : '';
  const skipItems = c.canSkip && c.stage !== 'hired' ? STAGES.filter(s => s !== c.stage).map(s => ({
    key: s, label: STAGE_META[s].label, run: () => skipTo(s),
    disabled: !!voidFirst || (['offer', 'hired'].includes(s) && !!offerClosed),
    title: voidFirst || (['offer', 'hired'].includes(s) ? offerClosed : '') || undefined,
  })) : [];

  const TABS = [
    ['overview', 'Overview & Notes'],
    ...(live.length > 0 || ['interview', 'decision', 'offer'].includes(c.stage) ? [['interviews', `Interviews${live.length ? ` (${live.length})` : ''}`]] : []),
    ...(['offer', 'hired'].includes(c.stage) ? [['documents', 'Offer & Documents']] : []),
  ];
  const shownTab = TABS.some(([k]) => k === tab) ? tab : 'overview';

  // About on the left, the notes thread on the right - a busy candidate
  // never pushes the notes off the bottom (Pranshu, Oct 15).
  const about = (label, value, missing) => (
    <div style={{ padding: '7px 0', borderBottom: '1px solid var(--line)' }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.04em' }}>{label}</div>
      <div style={{ fontSize: 13, marginTop: 2, wordBreak: 'break-word', color: missing ? 'var(--warn-fg)' : 'var(--ink)' }}>{value}</div>
    </div>
  );
  const overview = (<>
    {(c.stage === 'decision' || c.decision) && <DecisionPanel candidateId={c.id} refreshKey={`${refreshKey}-${c.stage}-${decisionKey}`} onReload={() => setDecisionKey(k => k + 1)} />}
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0 28px' }}>
      <div style={{ gridColumn: 'span 1', maxWidth: 320 }}>
        {about('Email', c.email || (canEditEmail ? 'No email yet - add it with Edit' : 'No email yet'), !c.email)}
        {c.phone && about('Phone', formatPhone(c.phone))}
        {c.expectedStart && about('Expected Start', usDay(c.expectedStart))}
        {c.expectedInterviewOn && ['applied', 'screening'].includes(c.stage) && about('Interview Expected By', `${usDay(c.expectedInterviewOn)} - screening due the business day before`)}
        {c.source && about('Came From', c.source)}
        {c.location && about('Location', c.location)}
        {c.linkedinUrl && /^https?:\/\//i.test(c.linkedinUrl) && about('LinkedIn', <a href={c.linkedinUrl} target="_blank" rel="noopener noreferrer" style={{ color: 'hsl(var(--color-blue))' }}>{c.linkedinUrl.replace(/^https?:\/\/(www\.)?/i, '')}</a>)}
        <div style={{ padding: '7px 0' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.04em' }}>Resume</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
            {c.resumeUrl ? <button onClick={viewResume} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-blue))', fontFamily: 'Inter,sans-serif', padding: 0 }}>View Resume</button>
              : <span style={{ fontSize: 13, color: 'var(--muted)' }}>None on file</span>}
            <input ref={resumeRef} type="file" accept=".pdf,.doc,.docx" style={{ display: 'none' }} onChange={e => uploadResume(e.target.files?.[0])} />
            {!closed && !viewOnly && <button className="secondary-btn" style={{ fontSize: 12, padding: '3px 10px' }} disabled={resumeBusy} onClick={() => resumeRef.current?.click()}>
              {resumeBusy ? 'Uploading...' : c.resumeUrl ? 'Replace' : 'Upload'}</button>}
          </div>
        </div>
        {c.inactive && <div style={{ fontSize: 13, color: 'var(--warn-fg)', padding: '7px 0' }}>Inactive - off the board (removed, or rejected more than 90 days ago). Reopen to bring them back.</div>}
      </div>
      <div style={{ gridColumn: 'span 1', minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 800, margin: '4px 0 10px' }}>Notes</div>
        <CandidateNotes candidateId={c.id} refreshKey={`${refreshKey}-${c.stage}-${notesKey}`} draft={note} onDraft={setNote}
          canAdd={c.stage !== 'hired'} toastErr={toastErr} />
        {!closed && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 10 }}>A note still in the box goes with the next move you make here.</div>}
      </div>
    </div>
  </>);

  const interviews = (
    <div>
      {rounds === null ? <Spinner size={16} /> : live.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>No interview scheduled.</div>
      ) : live.map((r, i) => {
        const [label, tone] = ROUND_STATUS[r.status] || [r.status, 'gray'];
        return (
          <div key={r.id} style={{ border: '1px solid var(--line)', borderRadius: 12, padding: '12px 14px', marginBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <b style={{ fontSize: 13 }}>Interview {i + 1}</b>
              <span style={{ fontSize: 13, color: 'var(--muted)' }}>{formatDateTime(r.at)}</span>
              <span style={chip(tone)}>{label}</span>
              {aiOn && r.status === 'scored' && r.totalScore != null && <span style={{ fontSize: 13, fontWeight: 800, color: 'hsl(var(--color-green))' }}><Trophy size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />{Math.round(r.totalScore)}/100</span>}
              <span style={{ flex: 1 }} />
              {r.status === 'scheduled' && !closed && !viewOnly && (
                <button className="secondary-btn" style={{ fontSize: 12, padding: '3px 10px' }} onClick={() => onSchedule(c, r)}>Reschedule</button>
              )}
              {/* A round still booked on a rejected card can be canceled (never rescheduled). */}
              {r.status === 'scheduled' && c.stage !== 'hired' && !viewOnly && (
                <button className="secondary-btn" style={{ fontSize: 12, padding: '3px 10px' }} onClick={() => cancelRound(r)}>Cancel</button>
              )}
            </div>
            <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 5 }}>
              With {(r.interviewerNames || r.interviewerEmails || []).join(', ') || 'no one set'} · {r.durationMin} minutes
              {r.templateName ? ` · Questionnaire: ${r.templateName}` : ' · No questionnaire'}
            </div>
            <div style={{ marginTop: 8 }}><RecordingLine iv={r} toastErr={toastErr} compact /></div>
          </div>
        );
      })}
      {upcoming.length === 0 && c.stage === 'interview' && live.length > 0 && <div style={{ fontSize: 13, color: 'var(--muted)' }}>Nothing coming up - schedule another round, or move them on.</div>}
    </div>
  );

  const documents = (
    <div>
      <OfferProgress events={packetEvents} firstName={c.firstName} />
      <HiringPacketStatus candidateId={c.id} refreshKey={docsRefresh} onEvents={setPacketEvents} hideSign readOnly={viewOnly}
        onSignNow={onSignPacket} onChanged={() => onUpdated?.(null)} toastOk={toastOk} toastErr={toastErr} />
      {c.stage === 'offer' && !packetOut && packetEvents !== null && !(packetEvents || []).length && (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '14px 0' }}>
          {noOfferLetter ? (
            <span style={{ color: 'var(--warn-fg)' }}>
              No offer letter is set up for {companyName || 'this company'} yet. The offer letter comes first - add one under
              Settings &gt; Hiring &amp; Onboarding &gt; Hiring Documents &gt; Offer Letter (Set Up Offer Letter, above), then Make Offer.
            </span>
          ) : offerErr ? (
            <span style={{ color: 'hsl(var(--color-red))' }}>Could not check the offer letters for this company - close and reopen the card to try again.</span>
          ) : onMakeOffer ? 'No offer made yet - click Make Offer above. The hiring packet goes out by itself once they have signed it.'
            : packetPick?.picked
              ? <><b style={{ color: 'var(--ink)' }}>Hiring packet:</b> {packetPick.picked.templateName} <span>- {packetPick.picked.why}</span></>
              : <span style={{ color: 'var(--warn-fg)' }}>No hiring packet is set up for this company and role - add one in Settings &gt; Hiring &amp; Onboarding &gt; Hiring Documents before sending.</span>}
        </div>
      )}
      {c.stage === 'offer' && c.email && onSendForSignature && !viewOnly && (
        <button onClick={() => { onSendForSignature(c); onClose(); }}
          style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 13, color: 'var(--muted)', textDecoration: 'underline', fontFamily: 'Inter,sans-serif', marginTop: 8 }}>
          Send a different document for signature
        </button>
      )}
    </div>
  );

  // A sheet from the right (shared Modal, the 72% rule), the full-screen
  // bottom sheet on a phone (11/14/2026). A note typed but not added asks
  // before the card closes - Add Note keeps it.
  const header = (titleId, requestClose) => (
    <div style={{ padding: '18px clamp(16px, 4vw, 28px) 0', flexShrink: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div id={titleId} style={{ fontWeight: 800, fontSize: 18, overflowWrap: 'anywhere' }}>{candName(c)}</div>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
            {[c.roleTitle, c.department, companyName].filter(Boolean).join(' · ')}
          </div>
        </div>
        {skipItems.length > 0 && <MoreMenu items={skipItems} busy={busy} label="Skip To" menuLabel="Skip to a stage" />}
        {onEdit && canEditEmail && <button className="secondary-btn" onClick={() => onEdit(c, { emailOnly: !canEdit })}
          title={canEdit ? undefined : 'Only the email can change once the offer is out'}
          style={{ fontSize: 13, padding: '5px 12px', flexShrink: 0 }}>{canEdit ? 'Edit' : 'Edit Email'}</button>}
        <button onClick={requestClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
      </div>
      <StageBar stage={c.stage} interviewSkipped={!!c.interviewSkippedBy} />
      <div data-next-box="" style={{ background: `hsla(${sm.hue},0.08)`, borderRadius: 12, padding: '11px 14px', fontSize: 13, display: 'flex', gap: 12, alignItems: 'center', marginTop: 10, lineHeight: 1.5, flexWrap: 'wrap' }}>
        <span style={{ flex: '1 1 240px', minWidth: 0 }}>{here
          ? <><b>{here.name} is already in People</b>{` (${[here.employeeCode, here.startDate && `start date ${usDay(here.startDate)}`].filter(Boolean).join(', ')}). `}
            {voidFirst ? `${voidFirst}, then mark them hired.` : c.canSkip ? 'Mark them hired to close this card.' : 'HR can mark them hired to close this card.'}</>
          : nowStep
          // Said on every tab, not only under Offer & Documents (Neil, 12/18/2026: "it needs to be more obvious").
          ? <span data-now-line=""><b>Now:</b> {nowStep.label}</span>
          : <><b>Next:</b> {c.stage === 'offer' && noOfferLetter && !packetOut
          // The real blocker, said where the eye goes first (11/14/2026).
          ? `Set up the offer letter for ${companyName || 'this company'}, then Make Offer. ${c.firstName || 'They'} signs it - nobody signs for the company - and the hiring packet goes out by itself.`
          : NEXT_STEP[c.stage]}</>}</span>
        {here ? hiredAsBtn : nextAction}
      </div>
      <div role="tablist" aria-label="Candidate sections" className="scroll-tabs" style={{ display: 'flex', gap: 2, marginTop: 14, borderBottom: '1px solid var(--line)', overflowX: 'auto' }}>
        {TABS.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={shownTab === k} onClick={() => setTab(k)}
            style={{ padding: '8px 14px 10px', border: 'none', borderBottom: `2px solid ${shownTab === k ? 'var(--pine)' : 'transparent'}`, background: 'none', cursor: 'pointer',
              fontFamily: 'inherit', fontSize: 13, fontWeight: shownTab === k ? 800 : 600, color: shownTab === k ? 'var(--ink)' : 'var(--muted)', whiteSpace: 'nowrap' }}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
  const footer = (reject || voidBtn || roundBtn || more.length > 0) ? (
    <>
      {reject}
      <span style={{ flex: 1 }} />
      {voidBtn}
      {roundBtn}
      {more.length > 0 && <MoreMenu items={more} busy={busy} />}
    </>
  ) : null;

  return (
    <Modal onClose={onClose} header={header} footer={footer} footerStyle={{ justifyContent: 'flex-start' }}
      isDirty={!!note.trim()} onSave={addTypedNote} saveText="Add Note"
      confirmText="The note you typed has not been added yet. Closing now will discard it."
      bodyStyle={{ display: 'block', padding: '16px clamp(16px, 4vw, 28px) 20px' }}>
      {shownTab === 'overview' && overview}
      {shownTab === 'interviews' && interviews}
      {shownTab === 'documents' && documents}
      {/* The packet status is read even when its tab is not open - the actions depend on it. */}
      {shownTab !== 'documents' && ['offer', 'hired'].includes(c.stage) && (
        <div style={{ display: 'none' }}>
          <HiringPacketStatus candidateId={c.id} refreshKey={docsRefresh} onEvents={setPacketEvents} hideSign onSignNow={onSignPacket} onChanged={() => onUpdated?.(null)} toastOk={toastOk} toastErr={toastErr} />
        </div>
      )}
    </Modal>
  );
}

// The card's More menu: everything that is not the one next step.
function MoreMenu({ items, busy, label = 'More', menuLabel = 'More actions' }) {
  const btn = useRef(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button ref={btn} type="button" className="secondary-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)}
        style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        {label} <ChevronDown size={14} />
      </button>
      <AnchoredMenu anchorRef={btn} open={open} onClose={() => setOpen(false)} align="end" aria-label={menuLabel} minWidth={220}
        style={{ padding: 6, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, boxShadow: 'var(--shadow-lg)' }}>
        {items.map(it => {
          const Icon = it.icon;
          const off = busy || it.disabled;
          return (
            <button key={it.key} type="button" role="menuitem" disabled={off} title={it.title || undefined} aria-disabled={off || undefined}
              onClick={() => { if (off) return; setOpen(false); it.run?.(); }}
              style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 9, textAlign: 'left', background: 'none', border: 'none', borderRadius: 8,
                padding: '8px 10px', fontSize: 13, fontFamily: 'Inter,sans-serif', color: off ? 'var(--muted)' : 'var(--ink)', cursor: off ? 'not-allowed' : 'pointer', opacity: off ? 0.6 : 1 }}>
              {Icon && <Icon size={14} style={{ flexShrink: 0 }} />}
              <span style={{ flex: 1 }}>{it.label}</span>
            </button>
          );
        })}
        {items.some(it => it.disabled && it.title) && (
          <div style={{ fontSize: 12, color: 'var(--muted)', padding: '6px 10px 4px', borderTop: '1px solid var(--line)', marginTop: 4 }}>
            {[...new Set(items.filter(it => it.disabled && it.title).map(it => it.title))].join('. ')}.
          </div>
        )}
      </AnchoredMenu>
    </>
  );
}
