// Add / Edit Candidate (Neil, Oct 8 call).
//
// The order follows how HR actually fills it in: the hiring company first
// (it decides which roles and departments exist), then the role the person
// applies for - picked from the roles already made in Settings > Access, so
// the department fills itself in - or "Other", which asks for the title and
// the department. Source is a list (Referral, LinkedIn, Indeed...). The resume
// goes in here, as the first step, not later from the candidate card.
// The same form edits a candidate (Neil: the email "has no option to change").
import { useEffect, useRef, useState } from 'react';
import { X, Plus, Upload, FileText, CheckCircle } from 'lucide-react';
import { api } from '../api';
import { useUnsavedGuard } from '../lib/useUnsavedGuard';
import UnsavedChangesPrompt from './UnsavedChangesPrompt';
import { Spinner } from './AsyncState';
import { SchedulingFields, emptySchedule, scheduleBody, scheduleProblems, leadsFor } from './HiringSchedule';
import { useRole } from '../contexts/RoleContext';
import { DateField } from '../tasks/components';
import { dialog } from '../ui/dialog';
import PhoneField from './PhoneField';

const OTHER = '__other__';
const FL = { fontSize: 11, fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: 5, letterSpacing: '.04em', textTransform: 'uppercase' };
const hint = { fontSize: 12, color: 'var(--muted)', marginTop: 4 };
const RESUME_TYPES = '.pdf,.doc,.docx';
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const IV_PLANS = [
  { id: 'later', label: 'Not Booked Yet', hint: 'Set the date it should happen by - screening is due the business day before.' },
  { id: 'now', label: 'Schedule It Now', hint: 'Already screened? Book it with the invite in one go - they go straight to Interview.' },
  { id: 'booked', label: 'Already Scheduled', hint: 'It was booked outside Nexus - record when it is. No invite is sent.' },
  { id: 'happened', label: 'Already Happened', hint: 'Skip the interview and say how it went.' },
];

// Five business days out - when an interview usually happens (Oct 14). HR
// changes it; screening has to be done one business day before it.
function businessDaysFromNow(n) {
  const d = new Date();
  let left = n;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) left -= 1;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function initialForm(c) {
  const known = ['Referral', 'LinkedIn', 'Indeed', 'Company Website', 'Job Fair', 'Recruiter / Agency', 'Walk-In', 'Careers Page'];
  const src = c?.source || '';
  const otherSrc = src && !known.includes(src);
  return {
    first_name: c?.firstName || '', last_name: c?.lastName || '', email: c?.email || '', phone: c?.phone || '',
    company: c?.company || '', role_id: c ? (c.roleId || (c.roleTitle ? OTHER : '')) : '',
    role_title: c?.roleTitle || '', department: c?.department || '',
    expected_start: (c?.expectedStart || '').slice(0, 10),
    expected_interview_on: c ? (c.expectedInterviewOn || '') : businessDaysFromNow(5),
    source: otherSrc ? 'Other' : src, source_other: otherSrc ? src.replace(/^Other - /, '') : '',
    notes: c?.notes || '',
    opening_id: c?.openingId || '',
  };
}

// `emailOnly` (11/14/2026; from Offer on since 12/08/2026): once the offer is
// out only the email may change - the rest of the record is settled - and an
// offer letter already out follows the corrected address (the server reroutes it).
export default function CandidateFormModal({ candidate, emailOnly = false, onClose, onSaved, toastOk, toastErr }) {
  const editing = !!candidate;
  const onlyEmail = editing && emailOnly;
  const { myEmail } = useRole();
  // Neil: "schedule interview and upload resume should be a part of the initial add candidate".
  // 12/08/2026: "what happens if the interview is already scheduled or the
  // interview has already happened?" - later | now | booked | happened.
  const [ivPlan, setIvPlan] = useState('later');
  const scheduleNow = ivPlan === 'now' || ivPlan === 'booked';
  const [outcome, setOutcome] = useState('');      // happened: offer | decision
  const [howItWent, setHowItWent] = useState('');
  const [sched, setSched] = useState(() => emptySchedule(myEmail));
  const [tpls, setTpls] = useState([]);
  const [f, setF] = useState(() => initialForm(candidate));
  const start = useRef(JSON.stringify(initialForm(candidate)));
  const [entities, setEntities] = useState([]);
  const [opts, setOpts] = useState({ roles: [], departments: [], sources: [], openings: [] });
  const [optsBusy, setOptsBusy] = useState(false);
  const [resume, setResume] = useState(null);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));

  // Companies come server-filtered: a company-scoped admin only sees (and can
  // only pick) their own, and the backend refuses anything else anyway.
  useEffect(() => { api.getEntities().then(setEntities).catch(() => {}); }, []);
  useEffect(() => { if (scheduleNow && !tpls.length) api.ivTemplates().then(setTpls).catch(() => {}); }, [scheduleNow]);
  useEffect(() => {
    let live = true;
    setOptsBusy(true);
    api.hiringOptions(f.company)
      .then(o => { if (live) setOpts(o); })
      .catch(() => {})
      .finally(() => { if (live) setOptsBusy(false); });
    return () => { live = false; };
  }, [f.company]);

  const role = opts.roles.find(r => r.id === f.role_id);
  const isOther = f.role_id === OTHER;
  function pickRole(id) {
    const r = opts.roles.find(x => x.id === id);
    setF(p => ({ ...p, role_id: id, role_title: r ? r.name : (id === OTHER ? '' : p.role_title),
                 department: r ? (r.department || p.department) : p.department }));
  }
  function pickCompany(id) {
    // A role belongs to a company - changing the company clears a role from the old one.
    setF(p => ({ ...p, company: id, role_id: p.role_id === OTHER ? OTHER : '', department: p.role_id === OTHER ? p.department : '', opening_id: '' }));
  }
  // Applying for a job opening (Oct 27 2026): its role comes with it.
  function pickOpening(id) {
    const o = (opts.openings || []).find(x => x.id === id);
    setF(p => {
      if (!o) return { ...p, opening_id: '' };
      const r = opts.roles.find(x => x.id === o.roleId);
      return { ...p, opening_id: id, role_id: r ? r.id : (o.roleId ? p.role_id : OTHER), role_title: r ? r.name : o.title,
               department: r?.department || o.department || p.department };
    });
  }
  function takeFile(file) {
    if (!file) return;
    if (!/\.(pdf|docx?)$/i.test(file.name)) { toastErr('Resumes can be PDF or Word files.'); return; }
    if (file.size > 15 * 1024 * 1024) { toastErr('That file is over 15 MB.'); return; }
    setResume(file);
  }

  const email = f.email.trim();
  const problems = onlyEmail ? [!email && 'Email', email && !EMAIL_RE.test(email) && 'A valid email'].filter(Boolean) : [
    !f.first_name.trim() && 'First name',
    // Neil, Oct 14: last name, email and phone are mandatory on a new candidate.
    !editing && !f.last_name.trim() && 'Last name',
    !editing && !email && 'Email',
    !editing && !f.phone.trim() && 'Phone',
    !editing && ivPlan === 'later' && !f.expected_interview_on && 'Expected interview date',
    !editing && ivPlan === 'happened' && !outcome && 'How the interview went',
    !f.company && 'Hiring company',
    !f.role_id && 'Role applying for',
    isOther && !f.role_title.trim() && 'Role title',
    isOther && !f.department && 'Department',
    email && !EMAIL_RE.test(email) && 'A valid email',
    f.source === 'Other' && !f.source_other.trim() && 'Where they came from',
    scheduleNow && !email && 'Email (the interview invite goes there)',
    ...(scheduleNow ? scheduleProblems(sched).map(p => `Interview ${p.toLowerCase()}`) : []),
  ].filter(Boolean);
  const dirty = JSON.stringify(f) !== start.current || !!resume || ivPlan !== 'later';

  async function save(allowDuplicate = false) {
    if (problems.length || busy) return;
    setBusy(true);
    if (onlyEmail) {
      try {
        const saved = await api.updateCandidate(candidate.id, { email });
        onSaved(saved);
        onClose();
      } catch (err) { toastErr(err?.message || 'Could not change the email.'); setBusy(false); }
      return;
    }
    const body = {
      first_name: f.first_name.trim(), last_name: f.last_name.trim(), email, phone: f.phone.trim(),
      company: f.company, role_id: isOther ? '' : f.role_id,
      role_title: isOther ? f.role_title.trim() : (role?.name || f.role_title),
      department: isOther ? f.department : (role?.department || f.department),
      expected_start: f.expected_start,
      expected_interview_on: f.expected_interview_on,
      source: f.source === 'Other' ? `Other - ${f.source_other.trim()}` : f.source,
      ...(editing ? {} : { notes: f.notes }),
      opening_id: f.opening_id || '',
      ...(editing ? {} : { allow_duplicate: !!allowDuplicate }),
    };
    try {
      let saved;
      try {
        saved = editing ? await api.updateCandidate(candidate.id, body) : await api.createCandidate(body);
      } catch (err) {
        // The same email is already on the board (11/14/2026): say who and
        // where, and add them only if HR says so.
        if (!editing && err?.status === 409 && err?.detail?.code === 'duplicate_candidate') {
          setBusy(false);
          const ok = await dialog.confirm(err.detail.message, { title: 'Already In Hiring', confirmText: 'Add Anyway', cancelText: 'Go Back' });
          if (ok) save(true);
          return;
        }
        throw err;
      }
      if (resume) {
        const form = new FormData(); form.append('file', resume);
        try { saved = { ...saved, ...(await api.candidateResumeUpload(saved.id, form)) }; }     // keeps roleCreated, canSkip
        catch (e) { toastErr(`Saved, but the resume did not upload: ${e?.message || 'try again from the candidate'}`); }
      }
      if (!editing && scheduleNow) {
        // Scheduling at intake means they were screened on the spot - the
        // server moves them straight to Interview, with the invite unless it
        // was booked already.
        const booked = ivPlan === 'booked';
        try {
          const iv = await api.ivSchedule(saved.id, scheduleBody(sched, '', !booked));
          const invite = sched.mode === 'in_person' ? 'invite with the address' : 'Teams invite';
          if (booked) toastOk?.('Interview recorded - no invite sent.');
          else if (iv.inviteSent) toastOk?.(`Interview scheduled - ${invite} sent.`);
          else toastErr(`Interview saved, but the ${invite} did not go out: ${iv.graphError || 'unknown error'}`);
          saved = { ...saved, stage: 'interview' };
        } catch (e) { toastErr(`Added, but the interview was not ${booked ? 'recorded' : 'scheduled'}: ${e?.message || 'schedule it from the candidate'}`); }
      }
      let next = null;
      if (!editing && ivPlan === 'happened') {
        // The interview is behind them: Decision, with how it went on the
        // timeline; "Make an Offer" then opens the offer straight away.
        const note = `The interview already happened${howItWent.trim() ? ` - ${howItWent.trim()}` : ''}`;
        try {
          saved = { ...saved, ...(await api.updateCandidate(saved.id, { stage: 'decision', skip_interview: true, stage_note: note })) };
          if (outcome === 'offer') next = { makeOffer: true };
        } catch (e) { toastErr(`Added, but not moved past the interview: ${e?.message || 'use Skip Interview on the candidate'}`); }
      }
      onSaved(saved, next);
      onClose();
    } catch (err) { toastErr(err?.message || 'Could not save the candidate.'); setBusy(false); }
  }
  const guard = useUnsavedGuard(dirty, onClose, problems.length ? undefined : save);

  const input = (label, key, props = {}) => (
    <div><label style={FL} htmlFor={`cf-${key}`}>{label}</label>
      <input id={`cf-${key}`} className="form-input" style={{ width: '100%' }} value={f[key]} onChange={e => set(key, e.target.value)} {...props} /></div>
  );
  // A date box that reads MM/DD/YYYY whatever the computer's region (Neil, Oct 19).
  const dateInput = (label, key) => (
    <div><label style={FL}>{label}</label>
      <div className="form-input" style={{ width: '100%', display: 'flex', alignItems: 'center' }}>
        <DateField value={f[key]} onChange={x => set(key, x || '')} placeholder="MM/DD/YYYY" title={label.replace(' *', '')} style={{ width: '100%' }} />
      </div></div>
  );
  const companyName = entities.find(e => e.id === f.company)?.name;

  return (
    <div className="modal-overlay" style={{ zIndex: 4100 }}
      onClick={e => e.target === e.currentTarget && guard.requestClose()}>
      {/* A sheet from the right (style.css "Sheets"), the bottom sheet on a phone (11/14/2026). */}
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', fontFamily: 'Inter,sans-serif' }}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, flex: 1 }}>{onlyEmail ? 'Edit Email' : editing ? 'Edit Candidate' : 'Add Candidate'}</h3>
          <button data-nx-asks="" onClick={guard.requestClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ overflowY: 'auto', flex: 1, padding: '18px 24px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 14 }}>
          {onlyEmail ? (
            <div style={{ gridColumn: '1 / -1' }}>
              {input('Personal Email *', 'email', { type: 'email', autoFocus: true, placeholder: 'Where the interview invites and the offer go' })}
              <div style={hint}>Only the email can change once the offer is out. An offer letter or hiring packet already out goes to the new address, and the old link stops working.</div>
            </div>
          ) : (<>
          {input('First Name *', 'first_name', { autoFocus: !editing })}
          {input(editing ? 'Last Name' : 'Last Name *', 'last_name')}
          {input(editing ? 'Personal Email' : 'Personal Email *', 'email', { type: 'email', placeholder: 'Where interview invites and the offer go' })}
          <div><label style={FL} htmlFor="cf-phone">{editing ? 'Phone' : 'Phone *'}</label>
            <PhoneField id="cf-phone" value={f.phone} onChange={v => set('phone', v)} /></div>

          <div><label style={FL}>Hiring Company *</label>
            <select className="form-input" style={{ width: '100%' }} value={f.company} onChange={e => pickCompany(e.target.value)}>
              <option value="">- pick a company -</option>
              {entities.map(en => <option key={en.id} value={en.id}>{en.name}</option>)}
            </select></div>
          {(opts.openings || []).length > 0 && (
            <div><label style={FL} htmlFor="cf-opening">Job Opening</label>
              <select id="cf-opening" className="form-input" style={{ width: '100%' }} value={f.opening_id} onChange={e => pickOpening(e.target.value)}>
                <option value="">- not for a posted opening -</option>
                {opts.openings.map(o => <option key={o.id} value={o.id}>{o.title}{o.status !== 'open' ? ` (${o.status === 'draft' ? 'Draft' : 'Paused'})` : ''}</option>)}
              </select></div>
          )}
          <div><label style={FL}>Role Applying For *</label>
            <select className="form-input" style={{ width: '100%' }} value={f.role_id} onChange={e => pickRole(e.target.value)} disabled={!f.company}>
              <option value="">{f.company ? (optsBusy ? 'Loading roles...' : '- pick a role -') : 'Pick the company first'}</option>
              {/* The company's own roles first, the shared ones under their own
                  heading (Neil, Oct 12) - one flat list hid which was which. */}
              <optgroup label={`${companyName || 'Company'} Roles`}>
                {opts.roles.filter(r => r.companyId).map(r => <option key={r.id} value={r.id}>{r.name}{r.department ? ` - ${r.department}` : ''}</option>)}
              </optgroup>
              <optgroup label="Shared Roles">
                {opts.roles.filter(r => !r.companyId).map(r => <option key={r.id} value={r.id}>{r.name}{r.department ? ` - ${r.department}` : ''}</option>)}
              </optgroup>
              <option value={OTHER}>Other (not a role yet)</option>
            </select>
            {f.company && !optsBusy && opts.roles.length === 0 && <div style={hint}>{companyName || 'This company'} has no roles yet - pick Other, or add roles in Settings &gt; People &amp; Access.</div>}
          </div>

          {isOther ? (
            <>
              <div>
                {input('Role Title *', 'role_title', { placeholder: 'e.g. Leasing Coordinator' })}
                {!editing && <div style={hint}>Saving makes this a role of {companyName || 'the company'} (no access until an administrator sets it) and flags Packets so it gets a hiring packet.</div>}
              </div>
              <div><label style={FL}>Department *</label>
                <select className="form-input" style={{ width: '100%' }} value={f.department} onChange={e => set('department', e.target.value)}>
                  <option value="">- pick a department -</option>
                  {opts.departments.map(d => <option key={d} value={d}>{d}</option>)}
                </select>
                <div style={hint}>Not a role in Settings yet - an administrator can add it there before they're hired.</div>
              </div>
            </>
          ) : (
            <div><label style={FL}>Department</label>
              <div className="form-input" style={{ width: '100%', background: 'var(--mist)', color: role?.department ? 'var(--ink)' : 'var(--muted)', display: 'flex', alignItems: 'center' }}>
                {role ? (role.department || 'The role has no department set') : 'Set by the role'}
              </div></div>
          )}
          {dateInput('Expected Start', 'expected_start')}
          {(editing || ivPlan === 'later') && (
            <div>
              {dateInput(editing ? 'Expected Interview Date' : 'Expected Interview Date *', 'expected_interview_on')}
              <div style={hint}>When the interview should happen - screening is due one business day before it.</div>
            </div>
          )}

          <div><label style={FL}>Source</label>
            <select className="form-input" style={{ width: '100%' }} value={f.source} onChange={e => set('source', e.target.value)}>
              <option value="">- where did they come from -</option>
              {(opts.sources.length ? opts.sources : ['Referral', 'LinkedIn', 'Indeed', 'Other']).map(s => <option key={s} value={s}>{s}</option>)}
            </select></div>
          {f.source === 'Other' && input('Came From *', 'source_other', { placeholder: 'e.g. Glassdoor' })}

          <div style={{ gridColumn: '1 / -1' }}><label style={FL}>Resume</label>
            <div onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
              onDrop={e => { e.preventDefault(); setDrag(false); takeFile(e.dataTransfer.files?.[0]); }}
              onClick={() => fileRef.current?.click()}
              style={{ border: `1.5px dashed ${drag ? 'var(--pine)' : 'var(--line)'}`, borderRadius: 12, padding: '14px 16px', cursor: 'pointer',
                display: 'flex', alignItems: 'center', gap: 10, background: drag ? 'hsla(var(--color-green),0.05)' : 'transparent' }}>
              {resume ? <CheckCircle size={18} style={{ color: 'hsl(var(--color-green))' }} /> : editing && candidate.resumeUrl ? <FileText size={18} style={{ color: 'var(--muted)' }} /> : <Upload size={18} style={{ color: 'var(--muted)' }} />}
              <span style={{ fontSize: 13, flex: 1 }}>
                {resume ? resume.name : editing && candidate.resumeUrl ? 'A resume is on file - drop a new one to replace it' : 'Drop the resume here, or click to choose (PDF or Word)'}
              </span>
              {resume && <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '3px 10px' }} onClick={e => { e.stopPropagation(); setResume(null); }}>Remove</button>}
            </div>
            <input ref={fileRef} type="file" accept={RESUME_TYPES} style={{ display: 'none' }} onChange={e => { takeFile(e.target.files?.[0]); e.target.value = ''; }} />
          </div>

          {/* Their first note. Later ones go on the card's timeline, each with who wrote it and when. */}
          {!editing && (
            <div style={{ gridColumn: '1 / -1' }}><label style={FL}>Notes</label>
              <textarea className="form-input" rows={2} style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }} value={f.notes} onChange={e => set('notes', e.target.value)} /></div>
          )}
          {!editing && (
            <div style={{ gridColumn: '1 / -1', borderTop: '1px solid var(--line)', paddingTop: 14 }}>
              <label style={FL}>Interview</label>
              <div role="radiogroup" aria-label="Interview" style={{ display: 'grid', gap: 8 }}>
                {IV_PLANS.map(p => (
                  <label key={p.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
                    <input type="radio" name="iv-plan" checked={ivPlan === p.id} onChange={() => setIvPlan(p.id)} style={{ accentColor: 'var(--pine)', marginTop: 3 }} />
                    <span><span style={{ fontSize: 13, fontWeight: 600 }}>{p.label}</span>
                      <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>{p.hint}</span></span>
                  </label>
                ))}
              </div>
              {scheduleNow && <div style={{ marginTop: 12 }}><SchedulingFields value={sched} onChange={setSched} roleId={f.role_id === OTHER ? '' : f.role_id} tpls={tpls}
                department={f.department} leads={leadsFor(opts.departmentLeads, f.department)} addresses={opts.addresses || []} booked={ivPlan === 'booked'} /></div>}
              {ivPlan === 'happened' && (
                <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
                  <div><label style={FL}>Outcome *</label>
                    <div role="radiogroup" aria-label="Outcome" style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                      {[['offer', 'Make an Offer'], ['decision', 'Needs the Final Call']].map(([id, label]) => (
                        <label key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                          <input type="radio" name="iv-outcome" checked={outcome === id} onChange={() => setOutcome(id)} style={{ accentColor: 'var(--pine)' }} /> {label}
                        </label>
                      ))}
                    </div>
                    <div style={hint}>{outcome === 'offer' ? 'They are added at Decision and the offer opens next.'
                      : outcome === 'decision' ? "They are added at Decision - the department head makes the final call." : 'What came of the interview.'}</div>
                  </div>
                  <div><label style={FL} htmlFor="cf-how">How It Went</label>
                    <textarea id="cf-how" className="form-input" rows={2} placeholder="Optional - kept on the candidate's timeline"
                      style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }} value={howItWent} onChange={e => setHowItWent(e.target.value)} /></div>
                </div>
              )}
            </div>
          )}
          </>)}
        </div>
        <div style={{ padding: '14px 24px', borderTop: '1px solid var(--line)', display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'flex-end', flexShrink: 0, flexWrap: 'wrap' }}>
          {problems.length > 0 && dirty && <span style={{ fontSize: 12, color: 'var(--muted)', marginRight: 'auto' }}>Still needed: {problems.join(', ')}</span>}
          <button className="secondary-btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="primary-btn" onClick={() => save()} disabled={!!problems.length || busy || (editing && !dirty)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {busy ? <Spinner size={14} /> : editing ? <CheckCircle size={14} /> : <Plus size={14} />} {onlyEmail ? 'Save Email' : editing ? 'Save Changes' : 'Add Candidate'}
          </button>
        </div>
      </div>
      {guard.confirming && (
        <UnsavedChangesPrompt onKeepEditing={guard.keepEditing} onDiscard={onClose} onSave={problems.length ? undefined : guard.saveAndClose} saving={busy} />
      )}
    </div>
  );
}
