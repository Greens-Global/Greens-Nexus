// One incident case (Neil, 12/07/2026) - a sheet from the right. A notice
// ready to issue leads: preview or print it, then deliver it. Below it the
// write-up as written and the day's time; for HR, the review (only on the
// cases that go to HR first) or HR's notes on its copy - the server never
// sends either to anyone else.
//
// Delivering is the person's choice each time:
//   * Send in Nexus Sign - the employee signs first, then whoever delivers it
//     countersigns (the company never signs before the employee);
//   * Print for Signature - a paper copy to sign together in the meeting,
//     then record Signed or Refused to Sign (a witness for a refusal) and,
//     if wanted, attach a scan.
// A notice out in Nexus Sign can be printed instead at any time.
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download, ExternalLink, Paperclip, PenLine, Printer, Send } from 'lucide-react';
import { api } from '../api';
import { Modal, DateField } from '../tasks/components';
import { SkeletonBlocks } from '../components/AsyncState';
import HoldButton, { HOLD_MAJOR_MS } from '../ui/HoldButton';
import { dialog } from '../ui/dialog';
import { printPdf } from '../lib/printPdf';
import { openPersonProfile } from '../lib/personNav';
import { uploadToSupabase } from '../investor/lib/upload';
import { filesFromPaste } from '../tasks/lib';
import { FS } from '../lib/typeScale';
import { BODY, ERR, H2, HAIR, HINT, LABEL, TONE, day, first, problemsOf, when } from './lib';

const LINK = { marginTop: 0, color: 'var(--wk-brand-ink)' };
const ROW = { display: 'flex', gap: 12, alignItems: 'baseline', padding: '6px 0', ...HAIR };
const FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function Line({ label, children }) {
  if (children == null || children === '' || children === false) return null;
  return (
    <div style={ROW}>
      <span style={{ ...HINT, width: 150, flexShrink: 0 }}>{label}</span>
      <span style={{ ...BODY, flex: 1, minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{children}</span>
    </div>
  );
}

function Warn({ children }) {
  return (
    <div style={{ display: 'flex', gap: 8, ...BODY, margin: '8px 0' }}>
      <AlertTriangle size={15} aria-hidden="true" style={{ color: '#ca8a04', flexShrink: 0, marginTop: 2 }} />
      <span>{children}</span>
    </div>
  );
}

function Btn({ primary, icon: Icon, children, ...rest }) {
  return (
    <button type="button" className={primary ? 'primary-btn' : 'secondary-btn'}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} {...rest}>
      {Icon && <Icon size={14} aria-hidden="true" />}{children}
    </button>
  );
}

// ── HR Review ────────────────────────────────────────────────────────────────

function HrReview({ c, catalog, act, busy }) {
  const hr = c.hr;
  const rv = hr.review;
  // An HR-first case opens on the level the manager picked, with their reason.
  const [decision, setDecision] = useState(rv.decision || c.level || hr.suggested);
  const [override, setOverride] = useState(rv.overrideReason || (c.level && c.level !== hr.suggested ? c.levelReason : '') || '');
  const [rationale, setRationale] = useState(rv.rationale || '');
  const [notes, setNotes] = useState(rv.notes || '');
  const [hrSide, setHrSide] = useState({ discussedDate: c.discussedDate || todayIso(), employeeReason: c.employeeReason || '' });
  const levelLabel = (k) => catalog.levels.find((l) => l.key === k)?.label || catalog.closeDecisions.find((l) => l.key === k)?.label || k;
  const protectedOn = rv.protected || [];
  const toggle = (key) => {
    const next = protectedOn.includes(key) ? protectedOn.filter((k) => k !== key) : [...protectedOn, key];
    act('review', () => api.incidentReview(c.id, { protected: next, noneConfirmed: false }));
  };
  const closing = catalog.closeDecisions.some((d) => d.key === decision);
  const discipline = !closing;
  const blocked = discipline ? hr.blocked : '';
  const needsOverride = discipline && decision && decision !== hr.suggested;
  const canReview = c.can.review;

  return (
    <section aria-label="HR Review">
      <h3 style={H2}>HR Review</h3>
      <div style={{ ...HINT, marginBottom: 6 }}>Only HR sees this section. None of it is printed on the notice.</div>
      {!!hr.holdReasons.length && (
        <>
          <span style={LABEL}>Why it came to HR first</span>
          {hr.holdReasons.map((h) => <Warn key={h}>{h}</Warn>)}
        </>
      )}

      <span style={{ ...LABEL, marginTop: 12 }}>Protected-reason check</span>
      <div style={{ ...HINT, marginBottom: 6 }}>Mark anything that applies to this incident. If one does, it cannot count against the employee.</div>
      <div role="group" aria-label="Protected reasons">
        {catalog.protected.map((p) => (
          <label key={p.key} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '5px 0', ...HAIR, ...BODY }}>
            <input type="checkbox" checked={protectedOn.includes(p.key)} disabled={!canReview || busy} onChange={() => toggle(p.key)} style={{ marginTop: 3 }} />
            <span>{p.label}</span>
          </label>
        ))}
        <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '7px 0', ...HAIR, ...BODY, fontWeight: 600 }}>
          <input type="checkbox" checked={!!rv.noneConfirmed} disabled={!canReview || busy || protectedOn.length > 0}
            onChange={(e) => act('review', () => api.incidentReview(c.id, { noneConfirmed: e.target.checked }))} style={{ marginTop: 3 }} />
          <span>None of These</span>
        </label>
      </div>

      {hr.sickCase && (
        <div style={{ marginTop: 12 }}>
          <span style={LABEL}>Did the call-ins go beyond the protected paid sick balance, or come with no notice at all?</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {['yes', 'no'].map((v) => (
              <button key={v} type="button" disabled={!canReview || busy} className={rv.sickBeyond === v ? 'primary-btn' : 'secondary-btn'}
                style={{ padding: '5px 14px' }} onClick={() => act('review', () => api.incidentReview(c.id, { sickBeyond: v }))}>
                {v === 'yes' ? 'Yes' : 'No'}
              </button>
            ))}
          </div>
          <div style={{ ...HINT, marginTop: 4 }}>Sick time within the balance can never count as an occurrence.</div>
        </div>
      )}

      {!c.employeeAsked && canReview && (
        <div style={{ marginTop: 14 }}>
          <span style={LABEL}>The employee's side</span>
          <div style={{ ...HINT, marginBottom: 6 }}>Nobody has asked the employee for their side yet. Record it here once HR has.</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(160px, 190px) 1fr auto', gap: 10, alignItems: 'start' }}>
            <DateField value={hrSide.discussedDate} onChange={(v) => setHrSide({ ...hrSide, discussedDate: v })} max={todayIso()} />
            <input className="form-input" placeholder="Their reason, in their words" value={hrSide.employeeReason}
              onChange={(e) => setHrSide({ ...hrSide, employeeReason: e.target.value })} aria-label="Their reason" />
            <Btn disabled={busy} onClick={() => act('review', () => api.incidentReview(c.id, { employeeAsked: true, ...hrSide }), 'Saved.')}>Save</Btn>
          </div>
        </div>
      )}

      <span style={{ ...LABEL, marginTop: 16 }}>Earlier incidents in this category (12 months)</span>
      {hr.priors.length ? hr.priors.map((p) => (
        <div key={p.id} style={ROW}>
          <span style={{ ...BODY, width: 96 }}>{day(p.date)}</span>
          <span style={{ ...BODY, flex: 1 }}>{p.item}{p.levelLabel ? ` - ${p.levelLabel}` : ''}</span>
          <span style={HINT}>{p.caseNo} - {p.state}</span>
        </div>
      )) : <div style={HINT}>None.</div>}

      {canReview && (
        <>
          <span style={{ ...LABEL, marginTop: 16 }}>Decision</span>
          {c.level && (
            <div style={{ ...BODY, marginBottom: 4 }}>
              {first(c.reportedByName)} picked <strong>{levelLabel(c.level)}</strong>{c.levelReason ? `: "${c.levelReason}"` : '.'}
            </div>
          )}
          <div style={{ ...BODY, marginBottom: 8 }}>
            Nexus suggests <strong>{levelLabel(hr.suggested)}</strong>
            {hr.priors.some((p) => p.level) ? ', the next step after the earlier notices.' : hr.priors.length >= 2 ? ', because this happened before.' : ', the first step.'}
          </div>
          <div role="radiogroup" aria-label="Decision" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', columnGap: 16 }}>
            {[...catalog.levels, ...catalog.closeDecisions].map((l) => (
              <label key={l.key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '5px 0', ...BODY }}>
                <input type="radio" name={`decision-${c.id}`} checked={decision === l.key} onChange={() => setDecision(l.key)} />
                <span>{l.label}{l.key === hr.suggested ? ' (suggested)' : ''}{l.needsApproval ? ' - needs approval' : ''}</span>
              </label>
            ))}
          </div>
          {blocked && <Warn>{blocked}</Warn>}
          {needsOverride && (
            <label style={{ display: 'block', marginTop: 8 }}>
              <span style={LABEL}>Why {levelLabel(decision)} instead of {levelLabel(hr.suggested)}?</span>
              <textarea className="form-input" rows={2} value={override} onChange={(e) => setOverride(e.target.value)} aria-label="Why a different step" />
            </label>
          )}
          <label style={{ display: 'block', marginTop: 8 }}>
            <span style={LABEL}>HR's reasoning (optional, HR only)</span>
            <textarea className="form-input" rows={2} value={rationale} onChange={(e) => setRationale(e.target.value)} aria-label="HR's reasoning" />
          </label>
          <label style={{ display: 'block', marginTop: 8 }}>
            <span style={LABEL}>HR notes (HR only)</span>
            <textarea className="form-input" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
              onBlur={() => notes !== (rv.notes || '') && act('review', () => api.incidentReview(c.id, { notes }))} aria-label="HR notes" />
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <Btn primary disabled={busy || !decision || (discipline && !!blocked)}
              onClick={() => act('decide', () => api.incidentDecide(c.id, { decision, overrideReason: override, rationale }),
                closing ? 'Case closed.' : `Handed back to ${first(c.reportedByName)}.`)}>
              {closing ? `Close as ${levelLabel(decision)}` : decision === 'termination' || decision === 'suspension' ? 'Send for Approval' : `Hand Back to ${first(c.reportedByName)} to Issue`}
            </Btn>
            {c.can.hold && (
              <Btn disabled={busy} onClick={async () => {
                const note = await dialog.prompt('Why is the case on hold?', { placeholder: 'For example, checking the video' });
                if (note) act('hold', () => api.incidentHold(c.id, note), 'On hold.');
              }}>Put On Hold</Btn>
            )}
            {c.can.sendBack && (
              <Btn disabled={busy} onClick={async () => {
                const note = await dialog.prompt(`What should ${first(c.reportedByName)} add or fix?`, { placeholder: 'For example, the gate log time' });
                if (note) act('sendBack', () => api.incidentSendBack(c.id, note), 'Sent back.', true);
              }}>Send Back to {first(c.reportedByName)}</Btn>
            )}
          </div>
        </>
      )}
      {!canReview && rv.decision && (
        <>
          <Line label="Decision">{levelLabel(rv.decision)}{rv.decidedBy ? ` - ${rv.decidedBy}, ${when(rv.decidedAt)}` : ''}</Line>
          <Line label="Nexus suggested">{rv.suggested ? levelLabel(rv.suggested) : ''}</Line>
          <Line label="Why different">{rv.overrideReason}</Line>
          <Line label="HR's reasoning">{rv.rationale}</Line>
          <Line label="Approved by">{rv.approvedBy}</Line>
          <Line label="HR notes">{rv.notes}</Line>
        </>
      )}
    </section>
  );
}

// ── The notice ───────────────────────────────────────────────────────────────

function NoticeSection({ c, act, busy, toastErr }) {
  const n = c.notice;
  const [form, setForm] = useState({ summary: n.summary, expectations: n.expectations, followUpDate: n.followUpDate,
    suspensionFrom: n.suspensionFrom, suspensionTo: n.suspensionTo });
  const [dirty, setDirty] = useState(false);
  const [meeting, setMeeting] = useState(todayIso());
  const [result, setResult] = useState({ result: '', on: todayIso(), witness: '', statement: '' });
  const [follow, setFollow] = useState({ result: '', note: '' });
  const [pdfBusy, setPdfBusy] = useState('');
  const [upBusy, setUpBusy] = useState(false);
  const fileRef = useRef(null);
  const set = (p) => { setForm((f) => ({ ...f, ...p })); setDirty(true); };
  const name = first(c.employee.name);

  const pdf = async (how) => {
    setPdfBusy(how);
    try {
      const { blob, filename } = await api.incidentNoticePdf(c.id);
      if (how === 'print') printPdf(blob);
      else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = filename || `Corrective Action Notice ${c.caseNo}.pdf`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    } catch (e) { toastErr?.(e?.message || 'Could not make the PDF'); }
    finally { setPdfBusy(''); }
  };
  const signed = async () => {
    try { const r = await api.downloadSign(n.signRequestId); if (r?.url) window.open(r.url, '_blank', 'noopener'); }
    catch (e) { toastErr?.(e?.message || 'Could not open the signed copy'); }
  };
  const attach = async (files) => {
    const file = files?.[0];
    if (!file) return;
    setUpBusy(true);
    const safe = file.name.replace(/[^\w.-]+/g, '-');
    const up = await uploadToSupabase(file, 'task-files', `incidents/${c.id}/signed-${Date.now()}-${safe}`, FILE_TYPES);
    setUpBusy(false);
    if (up.error) { toastErr?.(up.error); return; }
    act('copy', () => api.incidentCopy(c.id, up.url, file.name), 'Signed copy attached.');
  };

  const printButtons = c.can.print && (
    <>
      <Btn icon={Printer} disabled={!!pdfBusy} onClick={() => pdf('print')}>{pdfBusy === 'print' ? 'Preparing...' : 'Print'}</Btn>
      <Btn icon={Download} disabled={!!pdfBusy} onClick={() => pdf('download')}>{pdfBusy === 'download' ? 'Preparing...' : 'Download PDF'}</Btn>
    </>
  );

  return (
    <section aria-label="Notice">
      <h3 style={H2}>Notice - {n.levelLabel}</h3>
      {c.can.editNotice ? (
        <>
          <div style={{ ...HINT, marginBottom: 8 }}>What {name} receives. Keep it to dated facts and clear expectations - none of HR's review is printed.</div>
          <label style={{ display: 'block', marginBottom: 10 }}>
            <span style={LABEL}>What happened</span>
            <textarea className="form-input" rows={5} value={form.summary} onChange={(e) => set({ summary: e.target.value })} aria-label="What happened" />
          </label>
          <label style={{ display: 'block', marginBottom: 10 }}>
            <span style={LABEL}>What is expected</span>
            <textarea className="form-input" rows={4} value={form.expectations} onChange={(e) => set({ expectations: e.target.value })} aria-label="What is expected" />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', columnGap: 16 }}>
            <div role="group" style={{ display: 'block', marginBottom: 10 }}>
              <span style={LABEL}>Follow-up review</span>
              <DateField value={form.followUpDate} onChange={(v) => set({ followUpDate: v })} />
            </div>
            {n.level === 'suspension' && (
              <>
                <div role="group" style={{ display: 'block', marginBottom: 10 }}>
                  <span style={LABEL}>Suspension from</span>
                  <DateField value={form.suspensionFrom} onChange={(v) => set({ suspensionFrom: v })} />
                </div>
                <div role="group" style={{ display: 'block', marginBottom: 10 }}>
                  <span style={LABEL}>Suspension through</span>
                  <DateField value={form.suspensionTo} onChange={(v) => set({ suspensionTo: v })} />
                </div>
              </>
            )}
          </div>
          <div style={{ ...HINT, marginBottom: 10 }}>Delivered and countersigned by {n.issuerName || 'the reporter'}.</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Btn primary disabled={busy || !dirty} onClick={() => act('notice', () => api.incidentNotice(c.id, form), 'Notice saved.').then((ok) => ok && setDirty(false))}>Save Notice</Btn>
            {dirty && <Btn disabled={busy} onClick={() => { setForm({ summary: n.summary, expectations: n.expectations, followUpDate: n.followUpDate, suspensionFrom: n.suspensionFrom, suspensionTo: n.suspensionTo }); setDirty(false); }}>Discard Changes</Btn>}
            {!dirty && printButtons}
          </div>
        </>
      ) : (
        <>
          <Line label="What happened">{n.summary}</Line>
          <Line label="What is expected">{n.expectations}</Line>
          <Line label="Suspension">{n.suspensionFrom ? `${day(n.suspensionFrom)} through ${day(n.suspensionTo)}` : ''}</Line>
          <Line label="Follow-up review">{day(n.followUpDate)}</Line>
          <Line label="Delivered by">{n.issuerName}</Line>
          {!c.can.issue && c.status === 'decided' && <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>{printButtons}</div>}
        </>
      )}

      {c.can.issue && !dirty && (
        <div style={{ marginTop: 18 }}>
          <span style={LABEL}>Deliver it</span>
          <div style={{ ...HINT, marginBottom: 8 }}>
            Meet with {name} first and go over it together. Then send it in Nexus Sign - {name} signs first, then {n.issuerName ? first(n.issuerName) : 'you'} countersign{n.issuerName ? 's' : ''} -
            or print it and sign it together on paper.
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={HINT}>Meeting date</span>
            <div style={{ width: 170 }}><DateField value={meeting} onChange={setMeeting} max={todayIso()} /></div>
            <Btn primary icon={Send} disabled={busy} onClick={() => act('issue', () => api.incidentIssue(c.id, 'sign', meeting), `Sent to ${name} in Nexus Sign.`)}>Send in Nexus Sign</Btn>
            <Btn icon={Printer} disabled={busy} onClick={async () => {
              if (await act('issue', () => api.incidentIssue(c.id, 'paper', meeting), 'Marked as printed. Record the signature after the meeting.')) pdf('print');
            }}>Print for Signature</Btn>
          </div>
        </div>
      )}

      {c.status === 'issued' && (
        <div style={{ marginTop: 16 }}>
          {n.delivery === 'sign' ? (
            <>
              <div style={{ ...BODY, marginBottom: 6 }}>
                {n.signState === 'declined'
                  ? <>{name} did not sign in Nexus Sign{n.signNote ? `: "${n.signNote}"` : ''}. Record the refusal with a witness, or print it to sign on paper.</>
                  : n.signState === 'employee_signed' ? <>{name} signed. Waiting on {n.issuerName || 'the countersignature'}.</>
                    : <>Sent to {name} in Nexus Sign on {when(n.issuedAt)}.</>}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {c.can.switchToPaper && <Btn icon={Printer} disabled={busy} onClick={async () => {
                  if (await act('issue', () => api.incidentIssue(c.id, 'paper', n.meetingDate), 'The Nexus Sign copy was canceled. Print it and record the signature.')) pdf('print');
                }}>Print Instead</Btn>}
                {c.can.print && (c.can.switchToPaper
                  ? <Btn icon={Download} disabled={!!pdfBusy} onClick={() => pdf('download')}>{pdfBusy === 'download' ? 'Preparing...' : 'Download PDF'}</Btn>
                  : printButtons)}
                <Btn disabled={busy} onClick={() => setResult({ ...result, result: 'refused' })}>Record a Refusal</Btn>
              </div>
            </>
          ) : (
            <>
              <div style={{ ...BODY, marginBottom: 8 }}>Printed for the meeting on {day(n.meetingDate)}. Record what happened.</div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                <Btn primary={result.result === 'signed'} icon={PenLine} onClick={() => setResult({ ...result, result: 'signed' })}>{name} Signed</Btn>
                <Btn primary={result.result === 'refused'} onClick={() => setResult({ ...result, result: 'refused' })}>Refused to Sign</Btn>
                {printButtons}
              </div>
            </>
          )}
          {result.result && (
            <div style={{ marginTop: 10, paddingTop: 10, ...HAIR }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', columnGap: 16 }}>
                <div role="group" style={{ display: 'block', marginBottom: 10 }}>
                  <span style={LABEL}>{result.result === 'signed' ? 'Signed on' : 'Declined on'}</span>
                  <DateField value={result.on} onChange={(v) => setResult({ ...result, on: v })} max={todayIso()} />
                </div>
                {result.result === 'refused' && (
                  <label style={{ display: 'block', marginBottom: 10 }}>
                    <span style={LABEL}>Witness</span>
                    <input className="form-input" value={result.witness} onChange={(e) => setResult({ ...result, witness: e.target.value })} placeholder="Who saw it" aria-label="Witness" />
                  </label>
                )}
              </div>
              <label style={{ display: 'block', marginBottom: 10 }}>
                <span style={LABEL}>{name}'s comments (optional)</span>
                <textarea className="form-input" rows={2} value={result.statement} onChange={(e) => setResult({ ...result, statement: e.target.value })} aria-label="Employee comments" />
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <Btn primary disabled={busy} onClick={() => act('result', () => api.incidentResult(c.id, result), result.result === 'signed' ? 'Signature recorded.' : 'Refusal recorded.')}>
                  {result.result === 'signed' ? 'Record the Signature' : 'Record the Refusal'}
                </Btn>
                <Btn onClick={() => setResult({ ...result, result: '' })}>Cancel</Btn>
              </div>
            </div>
          )}
        </div>
      )}

      {['acknowledged', 'refused', 'closed'].includes(c.status) && n.delivery && (
        <div style={{ marginTop: 12 }}>
          <Line label="Delivered">{n.delivery === 'sign' ? `Nexus Sign, meeting ${day(n.meetingDate)}` : `On paper, meeting ${day(n.meetingDate)}`}</Line>
          <Line label="Signed">{n.acknowledgedAt ? day(n.acknowledgedAt) : ''}</Line>
          <Line label="Refused to sign">{n.refused ? `${day(n.refusedOn)} - witness: ${n.witness}` : ''}</Line>
          <Line label="Employee comments">{n.statement}</Line>
          <Line label="Follow-up">{n.followUpResult ? `${n.followUpResult === 'met' ? 'Met' : 'Not met'}${n.followUpNote ? ` - ${n.followUpNote}` : ''}` : ''}</Line>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            {n.delivery === 'sign' && n.signState === 'signed' && <Btn icon={ExternalLink} onClick={signed}>Open the Signed Copy</Btn>}
            {n.signedCopyUrl && <Btn icon={ExternalLink} onClick={() => window.open(n.signedCopyUrl, '_blank', 'noopener')}>Open the Scan{n.signedCopyName ? ` (${n.signedCopyName})` : ''}</Btn>}
            {printButtons}
            {c.can.attachCopy && n.delivery === 'paper' && (
              <span onPaste={(e) => { const f = filesFromPaste(e); if (f.length) { e.preventDefault(); attach(f); } }} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <Btn icon={Paperclip} disabled={upBusy} onClick={() => fileRef.current?.click()}>{upBusy ? 'Attaching...' : n.signedCopyUrl ? 'Replace the Scan' : 'Attach the Signed Scan'}</Btn>
                <input ref={fileRef} type="file" hidden accept={FILE_TYPES.join(',')} onChange={(e) => { attach(e.target.files); e.target.value = ''; }} />
                <span style={HINT}>or press Ctrl+V to paste a picture</span>
              </span>
            )}
          </div>
        </div>
      )}

      {c.can.followUp && (
        <div style={{ marginTop: 18 }}>
          <span style={LABEL}>Follow-up review{n.followUpDate ? ` - ${day(n.followUpDate)}` : ''}</span>
          <div style={{ ...HINT, marginBottom: 8 }}>Were the expectations met? Not Met starts the next report, linked to this one.</div>
          <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
            <Btn primary={follow.result === 'met'} onClick={() => setFollow({ ...follow, result: 'met' })}>Met</Btn>
            <Btn primary={follow.result === 'not_met'} onClick={() => setFollow({ ...follow, result: 'not_met' })}>Not Met</Btn>
          </div>
          {follow.result && (
            <>
              <textarea className="form-input" rows={2} placeholder={follow.result === 'not_met' ? 'What was not met (it starts the next report)' : 'Notes (optional)'}
                value={follow.note} onChange={(e) => setFollow({ ...follow, note: e.target.value })} aria-label="Follow-up notes" />
              <div style={{ marginTop: 8 }}>
                <Btn primary disabled={busy} onClick={() => act('follow', () => api.incidentFollowUp(c.id, follow.result, follow.note),
                  follow.result === 'met' ? 'Follow-up recorded. Case closed.' : 'Recorded. The next report is started as a draft.')}>Record the Follow-Up</Btn>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}

// ── The sheet ────────────────────────────────────────────────────────────────

export default function IncidentCase({ id, onClose, onChanged, onEdit, onOpenCase, toastOk, toastErr }) {
  const [c, setC] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const load = useCallback(() => Promise.all([api.incident(id), api.incidentCatalog()])
    .then(([data, cat]) => { setC(data); setCatalog(cat); setErr(''); })
    .catch((e) => setErr(e?.status === 404 ? 'This incident is not open to you.' : (e?.message || 'Could not load this incident'))), [id]);
  useEffect(() => { load(); }, [load]);

  // Every action: run it, take the server's fresh case, tell the list. Returns true when it went through.
  const act = async (key, fn, ok, closeAfter = false) => {
    setBusy(key);
    try {
      const out = await fn();
      if (out && out.id === id && out.caseNo) setC(out); else await load();
      if (ok) toastOk?.(ok);
      onChanged?.();
      if (out?.result?.nextId) onOpenCase?.(out.result.nextId);
      if (closeAfter) onClose?.();
      return true;
    } catch (e) {
      toastErr?.(problemsOf(e)[0]);
      return false;
    } finally { setBusy(''); }
  };

  // A notice waiting on its manager leads the sheet: that is the next step.
  const noticeFirst = !!(c?.notice && ['decided', 'issued'].includes(c.status) && (c.can.issue || c.can.recordResult));
  const footer = c && (
    <div style={{ display: 'flex', gap: 8, width: '100%', alignItems: 'center', flexWrap: 'wrap' }}>
      {c.can.void && (
        c.status === 'draft' ? (
          <HoldButton label="Discard Draft" doneLabel="Discarded" onConfirm={() => api.incidentVoid(c.id, '').then(() => { onChanged?.(); onClose?.(); })} />
        ) : (
          <Btn disabled={!!busy} onClick={() => dialog.prompt(`Void ${c.caseNo}? It leaves the open lists, and every record of it is kept. Say why.`, {
            placeholder: 'For example, the wrong employee was picked', minLength: 5, required: true,
            hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Void Case', doneText: 'Voided',
            onConfirm: (reason) => api.incidentVoid(c.id, reason).then(() => { toastOk?.('Case voided.'); load(); onChanged?.(); }),
          })}>Void Case</Btn>
        )
      )}
      {c.can.close && <Btn disabled={!!busy} onClick={async () => {
        const note = await dialog.prompt('Close this case without a follow-up? Add a note (optional).', { placeholder: 'Optional note', required: false });
        if (note !== null && note !== undefined) act('close', () => api.incidentClose(c.id, note || ''), 'Case closed.');
      }}>Close Case</Btn>}
      {c.can.reopen && <Btn disabled={!!busy} onClick={async () => {
        if (await act('reopen', () => api.incidentReopen(c.id), 'Back to a draft.')) onEdit?.(await api.incident(c.id));
      }}>Back to Draft</Btn>}
      <span style={{ flex: 1 }} />
      <Btn onClick={onClose}>Close</Btn>
      {c.can.edit && <Btn primary onClick={() => onEdit?.(c)}>Edit and Send</Btn>}
    </div>
  );

  return (
    <Modal title={c ? `${c.caseNo} - ${c.employee.name}` : 'Incident'} onClose={onClose} footer={footer}>
      {err ? <div style={ERR}>{err}</div> : !c || !catalog ? <SkeletonBlocks count={5} height={52} /> : (
        <div className="nx-cascade">
          <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap' }}>
            <span style={{ fontSize: FS.section, fontWeight: 700, color: 'var(--ink)' }}>{c.itemLabel || 'Incident'}</span>
            <span style={{ fontSize: FS.body, fontWeight: 600, color: TONE[c.state.tone] }}>{c.state.text}</span>
          </div>
          <div style={{ ...HINT, marginTop: 2 }}>
            {[c.categoryLabel, day(c.incidentDate) + (c.incidentTime ? ` at ${c.incidentTime}` : ''), `Reported by ${c.reportedByName}`,
              c.submittedAt && `sent ${when(c.submittedAt)}`, c.jurisdiction ? `Works in ${c.jurisdiction}` : 'Work state unknown'].filter(Boolean).join(' - ')}
          </div>
          {c.holdMessage && <Warn>{c.holdMessage}</Warn>}
          {noticeFirst && <NoticeSection key={`${c.status}-${c.notice.delivery}-${c.notice.signState}`} c={c} act={act} busy={!!busy} toastErr={toastErr} />}
          {c.linkedFromId && (
            <div style={{ ...HINT, marginTop: 6 }}>
              Started from a follow-up that was not met. <button type="button" className="link-btn" style={LINK} onClick={() => onOpenCase?.(c.linkedFromId)}>Open the earlier case</button>
            </div>
          )}

          <h3 style={H2}>Employee</h3>
          <Line label="Name">
            <button type="button" className="link-btn" style={{ ...LINK, fontSize: FS.body }} onClick={() => openPersonProfile(c.employee.email)}>{c.employee.name}</button>
          </Line>
          <Line label="Job title">{c.employee.jobTitle}</Line>
          <Line label="Work site">{c.employee.site}</Line>
          <Line label="Manager">{c.employee.managerName}</Line>

          <h3 style={H2}>What Happened</h3>
          {c.items.map((it) => (
            <div key={it.code} style={{ ...ROW, display: 'block' }}>
              <div style={{ ...BODY, fontWeight: 600 }}>{it.label}{it.primary ? '' : ' (related)'}</div>
              {!!it.detailWords.length && <div style={HINT}>{it.detailWords.map((d) => `${d.label}: ${d.value}`).join(' - ')}</div>}
            </div>
          ))}
          <Line label="Facts">{c.facts}</Line>
          <Line label="Discovered">{c.discoveredDate && c.discoveredDate !== c.incidentDate ? day(c.discoveredDate) : ''}</Line>
          {!!c.guidance.length && (
            <ol style={{ ...BODY, margin: '8px 0 0', paddingLeft: 20 }}>{c.guidance.map((g) => <li key={g}>{g}</li>)}</ol>
          )}

          <h3 style={H2}>The Employee's Side</h3>
          {c.employeeAsked ? (
            <>
              <Line label="Asked on">{day(c.discussedDate)}</Line>
              <Line label="Their reason">{c.employeeReason || 'No reason given.'}</Line>
              <Line label="Mentioned a protected reason">{c.screenAnswer === 'yes' ? `Yes${c.screenNote ? ` - ${c.screenNote}` : ''}` : 'No'}</Line>
            </>
          ) : <div style={HINT}>Not asked yet.</div>}

          <h3 style={H2}>Evidence</h3>
          {c.evidence.length ? c.evidence.map((e) => (
            <div key={e.id} style={ROW}>
              <span style={{ ...BODY, fontWeight: 600, width: 150, flexShrink: 0 }}>{e.kindLabel}</span>
              <span style={{ ...BODY, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                {[e.note, e.reference && `Ref ${e.reference}`, e.witness && `Witness: ${e.witness}`].filter(Boolean).join(' - ')}
                {e.fileUrl && <> {' '}<a href={e.fileUrl} target="_blank" rel="noopener noreferrer">{e.fileName || 'Open the file'}</a></>}
              </span>
              <span style={HINT}>{e.addedBy}</span>
            </div>
          )) : <div style={HINT}>None.</div>}
          {c.can.addEvidence && c.status !== 'draft' && <AddEvidence c={c} catalog={catalog} act={act} busy={!!busy} />}

          {c.time && (
            <>
              <h3 style={H2}>Time Clock on {day(c.time.date)}</h3>
              <Line label="Scheduled">{c.time.schedule.length ? c.time.schedule.map((s) => `${s.start}${s.end ? ` to ${s.end}` : ''}`).join(', ') : 'No shift scheduled'}</Line>
              {c.time.punches.length ? c.time.punches.map((p, i) => (
                <Line key={i} label={p.kind}>{p.at}{p.site ? ` - ${p.site}` : ''}{p.edited ? ' - edited' : ''}</Line>
              )) : <Line label="Punches">None that day</Line>}
            </>
          )}

          {!!c.payNotes.length && (
            <>
              <h3 style={H2}>Pay</h3>
              <div style={{ ...HINT, marginBottom: 4 }}>Pay is never part of discipline. The Time Sheet prices everything below.</div>
              {c.payNotes.map((p) => <div key={p} style={{ ...ROW, ...BODY, display: 'block' }}>{p}</div>)}
            </>
          )}

          {c.hr && c.can.review && <HrReview key={`${c.status}-${c.hr.review.decidedAt}`} c={c} catalog={catalog} act={act} busy={!!busy} />}
          {c.hr && !c.can.review && <HrNotes c={c} act={act} busy={!!busy} />}

          {c.can.approve && (
            <section aria-label="Approval">
              <h3 style={H2}>Approval</h3>
              <div style={{ ...BODY, marginBottom: 8 }}>HR chose {c.decision?.label} for {c.employee.name}. A suspension or a termination needs a Super Administrator's approval.</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <Btn primary disabled={!!busy} onClick={() => act('approve', () => api.incidentApprove(c.id, true), 'Approved.')}>Approve</Btn>
                <Btn disabled={!!busy} onClick={async () => {
                  const note = await dialog.prompt('Why is it not approved? HR hears your note.', { placeholder: 'Your reason' });
                  if (note) act('approve', () => api.incidentApprove(c.id, false, note), 'Sent back to HR.');
                }}>Not Approved</Btn>
              </div>
            </section>
          )}

          {c.decision && !c.hr && (
            <>
              <h3 style={H2}>HR's Decision</h3>
              <Line label="Decision">{c.decision.label}{c.decision.approvalNeeded && !c.decision.approved ? ' - waiting on approval' : ''}</Line>
            </>
          )}

          {c.notice && !noticeFirst && <NoticeSection key={`${c.status}-${c.notice.delivery}-${c.notice.signState}`} c={c} act={act} busy={!!busy} toastErr={toastErr} />}

          {c.outcomeNote && c.status === 'closed' && <><h3 style={H2}>Outcome</h3><Line label={c.state.text}>{c.outcomeNote}</Line></>}

          <h3 style={H2}>History</h3>
          {c.trail.map((t, i) => (
            <div key={i} style={ROW}>
              <span style={{ ...HINT, width: 150, flexShrink: 0 }}>{when(t.at)}</span>
              <span style={{ ...BODY, flex: 1, minWidth: 0 }}>
                <strong style={{ fontWeight: 600 }}>{t.byName}</strong> {TRAIL[t.action] || t.action.replace(/_/g, ' ')}
                {t.note ? <span style={{ color: 'var(--muted)' }}> - {t.note}</span> : null}
              </span>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

const TRAIL = {
  created: 'started the report', submitted: 'sent it to HR', sent_to_hr: 'sent it to HR first',
  ready: 'made the notice ready to issue', reopened: 'took it back to a draft', hr_note: 'added an HR note', hold: 'put it on hold', released: 'released the hold',
  sent_back: 'sent it back', decided: 'decided', approved: 'approved', not_approved: 'did not approve', issued: 'issued the notice',
  signed: 'recorded the signature', employee_signed: 'recorded the employee\'s signature', refused: 'recorded a refusal',
  declined_in_sign: 'declined in Nexus Sign', sign_canceled: 'canceled the signing', sign_expired: 'saw the signing link expire',
  follow_up: 'recorded the follow-up', closed: 'closed the case', voided: 'voided the case', evidence_added: 'added evidence',
  copy_attached: 'attached the signed scan',
};

function AddEvidence({ c, catalog, act, busy }) {
  const [open, setOpen] = useState(false);
  const [ev, setEv] = useState({ kind: 'observation', note: '', reference: '', witness: '' });
  if (!open) return <button type="button" className="link-btn" style={LINK} onClick={() => setOpen(true)}>Add Evidence</button>;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 190px) 1fr', gap: 8, marginTop: 10 }}>
      <select className="form-select" value={ev.kind} onChange={(e) => setEv({ ...ev, kind: e.target.value })} aria-label="Kind of evidence">
        {catalog.evidenceKinds.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
      </select>
      <input className="form-input" placeholder="What it shows" value={ev.note} onChange={(e) => setEv({ ...ev, note: e.target.value })} aria-label="What it shows" />
      <span />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input className="form-input" style={{ flex: 1, minWidth: 140 }} placeholder="Reference" value={ev.reference} onChange={(e) => setEv({ ...ev, reference: e.target.value })} aria-label="Reference" />
        <input className="form-input" style={{ flex: 1, minWidth: 140 }} placeholder="Witness" value={ev.witness} onChange={(e) => setEv({ ...ev, witness: e.target.value })} aria-label="Witness" />
        <Btn primary disabled={busy} onClick={async () => { if (await act('evidence', () => api.incidentAddEvidence(c.id, ev), 'Evidence added.')) { setOpen(false); setEv({ kind: 'observation', note: '', reference: '', witness: '' }); } }}>Add</Btn>
        <Btn onClick={() => setOpen(false)}>Cancel</Btn>
      </div>
    </div>
  );
}

// HR's copy (Neil, 12/07/2026): HR reads every case and keeps its own notes -
// never shown to the manager or the employee.
function HrNotes({ c, act, busy }) {
  const [notes, setNotes] = useState(c.hr.review.notes || '');
  const saved = c.hr.review.notes || '';
  return (
    <section aria-label="HR notes">
      <h3 style={H2}>HR Notes</h3>
      <div style={{ ...HINT, marginBottom: 6 }}>HR's copy. Only HR sees these notes; they are never on the notice.</div>
      {!!c.hr.priors.length && (
        <div style={{ ...BODY, marginBottom: 8 }}>
          Earlier in this category: {c.hr.priors.map((p) => `${day(p.date)} ${p.levelLabel || p.item}`).join(', ')}.
        </div>
      )}
      <textarea className="form-input" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} aria-label="HR notes" />
      <div style={{ marginTop: 8 }}>
        <Btn primary disabled={busy || notes === saved} onClick={() => act('note', () => api.incidentReview(c.id, { notes }), 'Note saved.')}>Save Note</Btn>
      </div>
    </section>
  );
}
