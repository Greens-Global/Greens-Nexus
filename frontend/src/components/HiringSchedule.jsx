// Interview scheduling - the ONE way an interview gets on the calendar
// (Neil, Oct 8: "I don't think this is a necessary step. I think it's getting
// confusing" - there used to be a date-only field on the card AND a second
// schedule inside the Interview Room).
//
//   SchedulingFields        - date, time, length, who it is with, questionnaire
//   ScheduleInterviewModal  - schedule / reschedule from the candidate
//   questionnaireFor        - the role's questionnaire, else General (same rule
//                             as the server's questionnaire_for)
//
// The Teams invite goes to the candidate and every interviewer; scheduling
// moves the candidate to Interview (or back from Offer for another round).
// Skip Interview (Neil, Oct 22: "it could be the interview has already
// happened") sits far left in the footer, quiet, so nobody clicks it by
// accident; it moves them straight to Decision with an optional reason.
import { useEffect, useState } from 'react';
import { X, Video, CalendarDays, MapPin } from 'lucide-react';
import { api } from '../api';
import { usePeopleDirectory } from '../lib/queries';
import { useRole } from '../contexts/RoleContext';
import { formatDateTime } from '../lib/datetime';
import PersonSearchSelect from './PersonSearchSelect';
import { Spinner } from './AsyncState';
import { DateField, TimeField, Modal } from '../tasks/components';
import { dialog } from '../ui/dialog';
import SheetHead from './hiring/SheetHead';

const FL = { fontSize: 11, fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: 5, letterSpacing: '.04em', textTransform: 'uppercase' };
const hint = { fontSize: 12, color: 'var(--muted)', marginTop: 4 };
const DURATIONS = [15, 30, 45, 60, 90, 120];

export function questionnaireFor(tpls, roleId) {
  return (roleId && (tpls || []).find(t => (t.roleIds || []).includes(roleId))) || (tpls || []).find(t => t.isGeneral) || null;
}

const pad = n => String(n).padStart(2, '0');
function nextHour() {
  const d = new Date(); d.setMinutes(0, 0, 0); d.setHours(d.getHours() + 1);
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:00` };
}
export function emptySchedule(myEmail, from) {
  if (from?.at) {
    const d = new Date(from.at);
    return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
             duration: from.durationMin || 45, interviewers: from.interviewerEmails?.length ? from.interviewerEmails : [myEmail].filter(Boolean),
             templateId: from.templateId || '', mode: from.mode || 'virtual', location: from.location || '' };
  }
  return { ...nextHour(), duration: 45, interviewers: [myEmail].filter(Boolean), templateId: '', mode: 'virtual', location: '' };
}
// `sendInvite` false = it was booked outside Nexus already: only recorded (12/08/2026).
export function scheduleBody(v, replaceId = '', sendInvite = true) {
  const inPerson = v.mode === 'in_person';
  return { at: new Date(`${v.date}T${v.time}`).toISOString(), duration_min: Number(v.duration) || 45,
           interviewer_emails: v.interviewers, template_id: v.templateId || '', replace_interview_id: replaceId,
           mode: inPerson ? 'in_person' : 'virtual', location: inPerson ? (v.location || '').trim() : '', send_invite: sendInvite };
}
export function scheduleProblems(v) {
  return [!v.date && 'Date', !v.time && 'Time', !(v.interviewers || []).length && 'Who it is with',
    v.mode === 'in_person' && !(v.location || '').trim() && 'Address'].filter(Boolean);
}

const ANOTHER = '__another__';
// Virtual (Teams) or In Person at an address (12/08/2026): the company's
// address and its work sites to pick from, or another one typed.
function WhereFields({ v, set, addresses }) {
  const known = addresses.some(a => a.address === v.location);
  const [typing, setTyping] = useState(() => !!v.location && !known);
  const showBox = v.mode === 'in_person' && (typing || !addresses.length);
  const radio = (mode, label) => (
    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
      <input type="radio" name="iv-mode" checked={(v.mode || 'virtual') === mode} onChange={() => set('mode', mode)} style={{ accentColor: 'var(--pine)' }} />
      {mode === 'virtual' ? <Video size={14} /> : <MapPin size={14} />} {label}
    </label>
  );
  return (
    <div style={{ gridColumn: '1 / -1' }}><label style={FL}>Where *</label>
      <div role="radiogroup" aria-label="Where" style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
        {radio('virtual', 'Virtual (Teams)')}
        {radio('in_person', 'In Person')}
      </div>
      {v.mode === 'in_person' && (
        <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
          {addresses.length > 0 && (
            <select className="form-input" aria-label="Interview address" style={{ width: '100%' }}
              value={typing ? ANOTHER : (known ? v.location : '')}
              onChange={e => { const x = e.target.value; setTyping(x === ANOTHER); set('location', x === ANOTHER ? '' : x); }}>
              <option value="">- pick an address -</option>
              {addresses.map(a => <option key={a.address} value={a.address}>{a.label ? `${a.label} - ` : ''}{a.address}</option>)}
              <option value={ANOTHER}>Another Address...</option>
            </select>
          )}
          {showBox && <input className="form-input" aria-label="Address" placeholder="Street, city, state, ZIP" style={{ width: '100%' }}
            value={v.location || ''} onChange={e => set('location', e.target.value)} />}
        </div>
      )}
    </div>
  );
}

// The role's department first, its lead(s) at the top, each with their job
// title (Neil, Oct 19: "it should prioritize the department ... and should
// show their role next to their name so it can be selected quickly").
// Department names are matched however they are capitalized.
export const leadsFor = (map, dept) => Object.entries(map || {})
  .find(([k]) => k.trim().toLowerCase() === (dept || '').trim().toLowerCase())?.[1] || [];

export function interviewerGroups(people, department, leads = []) {
  const dept = (department || '').trim().toLowerCase();
  if (!dept) return [{ label: 'Nexus People', people }];
  const lead = e => { const i = leads.indexOf((e || '').toLowerCase()); return i < 0 ? leads.length : i; };
  const mine = people.filter(p => (p.department || '').trim().toLowerCase() === dept || lead(p.email) < leads.length)
    .sort((a, b) => lead(a.email) - lead(b.email));
  return [{ label: `${department} Team`, people: mine }, { label: 'Everyone Else', people: people.filter(p => !mine.includes(p)) }];
}

export function SchedulingFields({ value: v, onChange, roleId, tpls, department = '', leads = [], addresses = [], booked = false }) {
  const { data: people = [] } = usePeopleDirectory();
  const set = (k, x) => onChange({ ...v, [k]: x });
  const name = e => people.find(p => p.email === e)?.name || e;
  const free = people.filter(p => !(v.interviewers || []).includes(p.email));
  const auto = questionnaireFor(tpls, roleId);
  const pickedTpl = v.templateId && v.templateId !== 'none' ? (tpls || []).find(t => t.id === v.templateId) : null;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
      <div><label style={FL}>Date *</label>
        <div className="form-input" style={{ width: '100%', display: 'flex', alignItems: 'center' }}>
          <DateField value={v.date} onChange={x => set('date', x || '')} placeholder="MM/DD/YYYY" title="Interview date" style={{ width: '100%' }} />
        </div></div>
      <div><label style={FL}>Time *</label>
        <TimeField value={v.time} onChange={x => set('time', x)} ariaLabel="Interview time" style={{ width: '100%' }} /></div>
      <div><label style={FL}>Length</label>
        <select className="form-input" style={{ width: '100%' }} value={v.duration} onChange={e => set('duration', Number(e.target.value))}>
          {DURATIONS.map(m => <option key={m} value={m}>{m} minutes</option>)}
        </select></div>
      <div style={{ gridColumn: '1 / -1' }}><label style={FL}>With *</label>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
          {(v.interviewers || []).map(e => (
            <span key={e} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 6px 3px 10px', borderRadius: 999, background: 'var(--mist)', border: '1px solid var(--line)', fontSize: 12 }}>
              {name(e)}
              <button type="button" aria-label={`Remove ${name(e)}`} onClick={() => set('interviewers', v.interviewers.filter(x => x !== e))}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}><X size={12} /></button>
            </span>
          ))}
        </div>
        <PersonSearchSelect placeholder="+ add an interviewer - type a name"
          groups={interviewerGroups(free, department, leads)}
          onPick={e => e && set('interviewers', [...(v.interviewers || []), e])} />
        <div style={hint}>{booked ? 'Nobody gets an invite - it was booked already.'
          : v.mode === 'in_person' ? 'Everyone here gets the invite with the address, with the candidate.'
            : 'Everyone here gets the Teams invite with the candidate.'}</div>
      </div>
      <WhereFields v={v} set={set} addresses={addresses} />
      <div style={{ gridColumn: '1 / -1' }}><label style={FL}>Questionnaire</label>
        <select className="form-input" style={{ width: '100%' }} value={v.templateId} onChange={e => set('templateId', e.target.value)}>
          <option value="">{auto ? `${auto.name} (${(auto.roleIds || []).includes(roleId) ? 'for this role' : 'General'})` : 'None set up for this role'}</option>
          {(tpls || []).filter(t => t.id !== auto?.id).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          <option value="none">No questionnaire</option>
        </select>
        <div style={hint}>{pickedTpl ? 'Using a different questionnaire for this round.' : auto ? 'Picked from the role automatically.' : 'Link a questionnaire to this role (or mark one General) under Questionnaires.'}</div>
      </div>
    </div>
  );
}

export function ScheduleInterviewModal({ candidate: c, replace, onClose, onScheduled, toastOk, toastErr }) {
  const { myEmail } = useRole();
  const [tpls, setTpls] = useState([]);
  const [v, setV] = useState(() => emptySchedule(myEmail, replace));
  const [start] = useState(() => JSON.stringify(emptySchedule(myEmail, replace)));
  const [busy, setBusy] = useState(false);
  const [leads, setLeads] = useState([]);
  const [addresses, setAddresses] = useState([]);
  useEffect(() => { api.ivTemplates().then(setTpls).catch(() => {}); }, []);
  useEffect(() => {
    api.hiringOptions(c.company || '').then(o => {
      setLeads(leadsFor(o?.departmentLeads, c.department));
      setAddresses(o?.addresses || []);
    }).catch(() => {});
  }, [c.company, c.department]);
  const inPerson = v.mode === 'in_person';
  const problems = scheduleProblems(v);
  const name = [c.firstName, c.lastName].filter(Boolean).join(' ');
  const canSkip = !replace && ['applied', 'screening'].includes(c.stage);
  // A stray click outside never loses a filled-in schedule (11/14/2026).
  const dirty = JSON.stringify(v) !== start;

  async function skip() {
    if (busy) return;
    const why = await dialog.prompt(`Skip the interview and move ${name} to Decision? Add a note for why, for example "the interview already happened" (optional).`,
      { title: 'Skip Interview', confirmText: 'Skip Interview', placeholder: 'Why it is skipped (optional)', multiline: true });
    if (why === null) return;
    setBusy(true);
    try {
      await api.updateCandidate(c.id, { stage: 'decision', skip_interview: true, stage_note: why.trim() });
      toastOk?.(`${name} moved to Decision - interview skipped.`);
      onScheduled?.(null);
    } catch (e) { toastErr?.(e?.message || 'Could not skip the interview.'); setBusy(false); }
  }

  async function go() {
    if (problems.length || busy) return;
    setBusy(true);
    try {
      const iv = await api.ivSchedule(c.id, scheduleBody(v, replace?.id || ''));
      const invite = inPerson ? 'invite with the address' : 'Teams invite';
      if (iv.inviteSent) toastOk?.(`${replace ? 'Rescheduled' : 'Scheduled'} - ${invite} sent to ${name} and the interviewers.`);
      else toastErr?.(`${replace ? 'Rescheduled' : 'Scheduled'}, but the ${invite} did not go out: ${iv.graphError || 'unknown error'}`);
      onScheduled?.(iv);
    } catch (e) { toastErr?.(e?.message || 'Could not schedule the interview.'); setBusy(false); }
  }
  // A sheet from the right over the candidate card (11/14/2026); a stray
  // click outside asks before what was picked is lost.
  return (
    <Modal onClose={onClose} zIndex={4100} isDirty={dirty && !busy} saveText={null}
      confirmText="The interview has not been scheduled yet. Closing now will discard what you picked."
      header={(titleId, requestClose) => (
        <SheetHead titleId={titleId} onClose={requestClose} title={`${replace ? 'Reschedule Interview' : 'Schedule Interview'} - ${name}`}
          sub={replace ? <>Moving the round on {formatDateTime(replace.at)}. The old invite is withdrawn.</>
            : ['decision', 'offer'].includes(c.stage) ? 'Another round - this moves them back to Interview.'
              : `${inPerson ? 'An invite with the address' : 'A Teams invite'} to ${c.email || 'their email'} and everyone interviewing.`} />
      )}
      bodyStyle={{ display: 'block', padding: '16px clamp(16px, 4vw, 22px)' }}
      footer={(exit) => (<>
        {canSkip && (
          <button type="button" onClick={skip} disabled={busy} title="The interview already happened, or is not needed - move them to Decision"
            style={{ marginRight: 'auto', background: 'none', border: 'none', padding: '6px 0', cursor: 'pointer', fontSize: 13, color: 'var(--muted)', textDecoration: 'underline', fontFamily: 'inherit' }}>
            Skip Interview
          </button>
        )}
        {problems.length > 0 && <span style={{ fontSize: 12, color: 'var(--muted)', marginRight: canSkip ? 0 : 'auto' }}>Still needed: {problems.join(', ')}</span>}
        <button className="secondary-btn" onClick={exit} disabled={busy}>Cancel</button>
        <button className="primary-btn" onClick={go} disabled={busy || !!problems.length || !c.email} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {busy ? <Spinner size={14} /> : replace ? <CalendarDays size={14} /> : inPerson ? <MapPin size={14} /> : <Video size={14} />} {replace ? 'Reschedule' : 'Schedule And Send Invite'}
        </button>
      </>)}>
      {!c.email && <div style={{ fontSize: 13, color: 'var(--warn-fg)', marginBottom: 12 }}>Add the candidate's email first (Edit) - the invite goes there.</div>}
      <SchedulingFields value={v} onChange={setV} roleId={c.roleId} tpls={tpls} department={c.department} leads={leads} addresses={addresses} />
    </Modal>
  );
}
