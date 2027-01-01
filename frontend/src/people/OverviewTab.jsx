import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { formatDate, formatDateTime } from '../lib/datetime';
import { COUNTRIES, countryName } from '../lib/countries';
import { currencyOptions } from '../asset/lib/currency';
import { DateField, PersonSelect, localTodayISO } from '../tasks/components';
import { Spinner } from '../components/AsyncState';
import StateSelect from '../components/StateSelect';
import { EmployeeMoreDetails } from '../components/EmployeeCustomFields';
import PhoneField from '../components/PhoneField';
import { formatPhone } from '../lib/phone';
import OtherPhones from './OtherPhones';
import { useTabDraft } from './useTabDraft';
import { useRole } from '../contexts/RoleContext';
import { OvSection, Fact, QuietButton, TabSaveRow, ReadFacts, SecretValue } from './shared';
import { BOX, DATE_BOX, PICK_BOX, maskLast4, changedKeys, fullName, pickRows, isGone, LOCKED_LOOK } from './lib';
import { AlertTriangle, CheckCircle, Pencil, RefreshCw } from 'lucide-react';

const ACCOUNT_TYPES = [['internal', 'Internal (Microsoft 365 Staff)'], ['guest', 'Guest (Entra B2B Partner)'], ['external', 'External (No Microsoft 365 Login)']];
const GENDERS = ['Male', 'Female', 'Other', 'Prefer not to say'];
const RATE_TYPES = [['hourly', 'Hourly'], ['fixed_fee', 'Fixed Fee'], ['daily', 'Daily'], ['monthly', 'Monthly Retainer']];
const DATE_IN = { ...DATE_BOX, height: 34, padding: '0 10px', borderRadius: 8 };
const PICK_IN = { ...PICK_BOX, height: 34, padding: '0 10px', borderRadius: 8 };

// Overview is ONE page (Neil, 12/16/2026: "Overview and Job ... no need to
// bifurcate"; then "still disjointed ... make it better"). The facts about
// the person stand on the left - Job, Contact, Personal Details, the
// contractor engagement and More Details - each a title over one hairline,
// one quiet Edit at its end, and its facts a grid of label-over-value cells
// that turn into inputs in the same places. What is going on with them -
// probation, what Nexus has handed them, their role history - is the column
// on the right (`rail`). One draft for the page: the one Save row stands
// under the section being edited and saves whatever changed.
// Contact is kept in step with Microsoft 365 both ways (Neil, 10/07); More
// Details are HR's own fields with their own rules and save (Oct 27 2026).
// Status is the header's: Change Status (with its reason) moves it.
function seedOf(e) {
  const p0 = e.personal || {};
  return {
    first_name: e.firstName || '', last_name: e.lastName || '',
    work_email: e.workEmail || '', personal_email: e.personalEmail || '',
    employee_code: e.employeeCode || '', identity_type: e.identityType || 'internal', notes: e.notes || '',
    location: e.location || '', phone: e.phone || '', office_phone: e.officePhone || '', other_phones: e.otherPhones || [],
    street_address: e.streetAddress || '', city: e.city || '', state: e.state || '',
    postal_code: e.postalCode || '', country: e.country || '',
    job_title: e.jobTitle || '', designation: e.designation || '',
    company: e.company || '', department: e.department || '',
    employment_type: e.employmentType || 'full_time', start_date: e.startDate || '',
    manager_email: (e.managerEmail || '').toLowerCase(), backup_manager_email: (e.backupManagerEmail || '').toLowerCase(),
    contractor: { ...(e.contractor || {}) },
    division: e.division || '', external_company: e.externalCompany || '',
    // Everything else in the personal record (preferred name, a hire
    // packet's details) is kept as it was - the save replaces the whole record.
    // The national ID never comes whole (Neil, 12/29/2026): the record carries
    // its last four, and the box starts empty - empty means unchanged, a typed
    // one replaces it, and `nationalIdRemove` (the draft's own, never sent)
    // marks it to be taken off.
    personal: {
      ...p0,
      dob: p0.dob || '', gender: p0.gender || '', nationalId: '', nationalIdRemove: false,
      currentAddress: p0.currentAddress || '', permanentAddress: p0.permanentAddress || '',
      emergency: { name: '', relationship: '', phone: '', email: '', ...(p0.emergency || {}) },
    },
  };
}

const NOTES = {
  job: 'Saves the job details. Status changes through Change Status.',
  contact: 'Saves the name and contact details - they go to Microsoft 365 too, except Other Numbers.',
  personal: 'Saves the personal details.',
  contract: 'Saves the contractor engagement.',
};

export default function OverviewTab({
  e, employees = [], companyName = '', viewerEmail = '', canEdit = false, canSync = false,
  readOnlyCustom = true, empTypes = [], onSaved, toastOk, toastErr, rail = null,
  // A contractor's rate is pay: only the Pay & Benefits grant sees or sets it
  // (the server leaves it out for anyone else - People review, 11/11/2026).
  canSeePay = false,
  // The person's own page (proposal, 12/27/2026): what is not on file is ONE
  // line under a section's facts, never a cell of "Not set" each.
  compact = false,
  // A manager's team view (Neil, 12/29/2026): the server sends them a trimmed
  // person - no personal email, no notes, and of the personal record only the
  // emergency contact. What is withheld is left out, never said to be missing.
  teamView = false,
}) {
  const saved = useMemo(() => seedOf(e), [e]);
  const t = useTabDraft(saved, {
    label: 'Overview',
    onSave: async (draft) => {
      if (!draft.first_name.trim()) { toastErr('A first name is needed.'); return false; }
      const body = changedKeys(saved, draft);
      // Only the emergency fields that changed (People pass, 11/16/2026): the
      // server merges them into the stored contact, so a phone the person
      // updated in My HR while this record was open is not written back.
      if (body.personal?.emergency) {
        body.personal = { ...body.personal, emergency: changedKeys(saved.personal.emergency, draft.personal.emergency) };
      }
      // The national ID goes only when a new one was typed (it replaces the
      // one on file) or Remove was pressed ("" takes it off); the last four
      // and the draft's own mark are never sent.
      if (body.personal) {
        const personal = { ...body.personal };
        delete personal.nationalIdLast4; delete personal.nationalIdRemove;
        if (draft.personal.nationalIdRemove) personal.nationalId = '';
        else if (!String(personal.nationalId || '').trim()) delete personal.nationalId;
        if (Object.keys(personal).length) body.personal = personal; else delete body.personal;
      }
      if (!Object.keys(body).length) return true;
      try {
        const out = await api.updateEmployee(e.id, body);
        onSaved?.(out);
        return true;
      } catch (err) { toastErr(err?.message || 'Could not save.'); return false; }
    },
  });
  // Which section is being edited in place: 'job' | 'contact' | 'personal' | 'contract'.
  const [sec, setSec] = useState(null);
  useEffect(() => { if (!t.editing) setSec(null); }, [t.editing]);
  const edit = (which) => { setSec(which); t.startEdit(); };
  const d = t.draft || saved;
  const set = (k) => (ev) => t.patch({ [k]: ev.target.value });
  const setP = (k, v) => t.patch({ personal: { ...d.personal, [k]: v } });
  const setEm = (k, v) => t.patch({ personal: { ...d.personal, emergency: { ...d.personal.emergency, [k]: v } } });
  const setC = (k, v) => t.patch({ contractor: { ...(d.contractor || {}), [k]: v } });
  const editing = (which) => t.editing && sec === which;
  const editBtn = (which) => canEdit && !t.editing && <QuietButton icon={Pencil} onClick={() => edit(which)}>Edit</QuietButton>;
  const saveRow = (which) => editing(which) && (
    <TabSaveRow t={t} saveDisabled={!d.first_name.trim()} note={NOTES[which]} />
  );

  // An input in a fact cell: the label above it, where the value was.
  const box = (label, key, props = {}, span, note) => (
    <Fact label={label} htmlFor={`ov-${key}`} span={span} note={note}>
      <input id={`ov-${key}`} className="form-input" style={BOX} value={d[key]} onChange={set(key)} {...props} />
    </Fact>
  );
  // A phone is the one phone box (Neil, 12/29/2026): its country code and the
  // number, grouped as it is typed. A number with no code of its own starts at
  // the person's country - their own, else their company's - and opening the
  // box changes nothing until someone types.
  const phoneCountry = (t.editing && d.country) || e.workCountry || e.country || '';
  const phoneBox = (label, id, value, onChange) => (
    <Fact label={label} htmlFor={id}>
      <PhoneField id={id} value={value} onChange={onChange} fieldStyle={BOX} defaultCountry={phoneCountry} ariaLabel={label} compact />
    </Fact>
  );
  const emBox = (label, key, props = {}) => (
    <Fact label={label} htmlFor={`ov-em-${key}`}>
      <input id={`ov-em-${key}`} className="form-input" style={BOX} value={d.personal.emergency[key]} onChange={ev => setEm(key, ev.target.value)} {...props} />
    </Fact>
  );
  const cBox = (label, key, props = {}, span, note) => (
    <Fact label={label} htmlFor={`ov-c-${key}`} span={span} note={note}>
      <input id={`ov-c-${key}`} className="form-input" style={BOX} value={(d.contractor || {})[key] ?? ''} onChange={ev => setC(key, ev.target.value)} {...props} />
    </Fact>
  );

  // Companies and their departments - read only while the Job is edited.
  const [entities, setEntities] = useState([]);
  const [deptsOf, setDeptsOf] = useState({ company: '', list: [] });
  const depts = deptsOf.company === d.company ? deptsOf.list : [];
  const jobEditing = editing('job');
  useEffect(() => {
    if (!jobEditing) return undefined;
    let live = true;
    api.getEntities().then(r => { if (live) setEntities(Array.isArray(r) ? r : []); }).catch(() => {});
    return () => { live = false; };
  }, [jobEditing]);
  useEffect(() => {
    if (!jobEditing || !d.company) return undefined;
    let live = true;
    const company = d.company;
    api.getCompanyDepartments(company).then(list => { if (live) setDeptsOf({ company, list: (list || []).map(x => x.name) }); }).catch(() => {});
    return () => { live = false; };
  }, [jobEditing, d.company]);

  const me = (viewerEmail || '').toLowerCase();
  // Account Type (Neil, 12/29/2026): an Administrator's to change, a Super
  // Administrator's when the person is an Administrator or above (`tier`,
  // auth.tier_of), and nobody's on their own record. The server answers 403
  // otherwise, so the box is read only with the reason under it.
  const { myLevel = 0, myEmail = '' } = useRole() || {};
  const self = !!e.workEmail && [me, String(myEmail || '').toLowerCase()].includes(e.workEmail.toLowerCase());
  const accountTypeWhy = self ? "You can't change your own Account Type."
    : myLevel < 4 ? 'Only an Administrator changes Account Type.'
      : ['admin', 'super'].includes(e.tier) && myLevel < 5 ? "Only a Super Administrator changes an Administrator's Account Type."
        : '';
  // Work Email (People review, 01/01/2027): their tier and groups go with the
  // address, so it follows the server's rule for status - never your own, an
  // Administrator's or someone's above your tier.
  const theirLevel = { super: 5, admin: 4, manager: 3 }[e.tier] || 0;
  const workEmailWhy = !e.workEmail ? ''
    : self ? "You can't change your own work email - ask another administrator."
      : myLevel < 5 && (theirLevel >= 4 || theirLevel > myLevel) ? 'Only a Super Administrator changes the work email of someone above your tier or an Administrator.'
        : '';
  const typeLabel = Object.fromEntries(empTypes);
  // Anyone with a work email can be the reporting line (yourself excluded);
  // external leads too (Neil, Oct 12).
  // Nobody who left or is inactive is offered (People review, 12/29/2026);
  // the one already on the record stays in its own list, so the box still
  // names them.
  const [managers, backups] = useMemo(() => {
    const others = employees.filter(x => x.workEmail && x.id !== e.id);
    const offer = (current) => pickRows(others.filter(x => !isGone(x) || x.workEmail.toLowerCase() === (current || '').toLowerCase()));
    return [offer(e.managerEmail), offer(e.backupManagerEmail)];
  }, [employees, e.id, e.managerEmail, e.backupManagerEmail]);
  const nameFor = (em) => {
    const low = (em || '').toLowerCase();
    if (!low) return '';
    if (low === me) return 'You';
    const p = employees.find(x => (x.workEmail || '').toLowerCase() === low);
    return p ? fullName(p) : em;
  };
  const meEmail = (e.workEmail || '').toLowerCase();
  // Left people are not direct reports (the server's hr_life_events.direct_reports rule).
  const reports = meEmail ? employees.filter(r => r.status !== 'offboarded' && (r.managerEmail || '').toLowerCase() === meEmail) : [];
  const isContractor = (t.editing ? d.employment_type : e.employmentType) === 'contractor';
  const isExternal = ['external', 'guest'].includes(e.identityType || 'internal');
  const c = e.contractor || {};
  // Backup Manager (Neil, Oct 13): the one set on the profile, else the
  // default the server worked out for the People list.
  const bk = (e.backupManagerEmail || e.backupManager || '').toLowerCase();
  const bkWhy = e.backupManagerEmail ? '' : e.backupManagerSource === 'hr' ? "Default - the HR contact" : "Default - manager's manager";

  const offices = useMemo(() => [...new Set(employees.map(x => (x.location || '').trim()).filter(Boolean))].sort(), [employees]);
  const address = [
    e.streetAddress, [e.city, [e.state, e.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', '),
    e.country ? countryName(e.country) : '',
  ].filter(Boolean).join(', ');
  const p = e.personal || {};
  // The country a number with no code of its own is read in: theirs, else their company's.
  const readCountry = e.workCountry || e.country || '';
  const idLast4 = p.nationalIdLast4 || '';
  const em = p.emergency || {};
  const emergencyFact = { label: 'Emergency Contact', span: 'all', value: em.name ? [`${em.name}${em.relationship ? ` (${em.relationship})` : ''}`, formatPhone(em.phone, readCountry), em.email].filter(Boolean).join(' - ') : '' };

  return (
    <div className="pr-ov-wrap">
      <div className={rail ? 'pr-ov has-rail' : 'pr-ov'}>
        <div className="pr-ov-main">
          <OvSection title="Job" aside={editBtn('job')}>
            {jobEditing ? (
              <div className="pr-facts is-edit">
                {box('Job Title', 'job_title', { autoFocus: true })}
                {/* Company first: departments come from the chosen company, and changing it clears the department. */}
                <Fact label="Company" htmlFor="ov-company">
                  <select id="ov-company" className="form-input" style={BOX} value={d.company} onChange={ev => t.patch({ company: ev.target.value, department: '' })}>
                    <option value="">- Not Set -</option>
                    {d.company && !entities.some(en => en.id === d.company) && <option value={d.company}>{companyName || 'Current company'}</option>}
                    {entities.map(en => <option key={en.id} value={en.id}>{en.name}</option>)}
                  </select>
                </Fact>
                <Fact label="Department" htmlFor="ov-department">
                  <select id="ov-department" className="form-input" style={BOX} value={d.department} disabled={!d.company} onChange={set('department')}>
                    {!d.company ? <option value="">- Pick a Company First -</option> : (
                      <>
                        <option value="">{depts.length ? '- Select -' : '- None Yet -'}</option>
                        {d.department && !depts.includes(d.department) && <option value={d.department}>{d.department} (current)</option>}
                        {depts.map(x => <option key={x}>{x}</option>)}
                      </>
                    )}
                  </select>
                </Fact>
                <Fact label="Employment Type" htmlFor="ov-employment_type">
                  <select id="ov-employment_type" className="form-input" style={BOX} value={d.employment_type} onChange={set('employment_type')}>
                    {empTypes.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </Fact>
                <Fact label="Start Date">
                  <DateField value={d.start_date} onChange={v => t.patch({ start_date: v || '' })} title="Start Date" placeholder="Pick a date" style={DATE_IN} />
                </Fact>
                {/* Editable so Nexus codes can line up with the QuickBooks employee codes payroll already uses (Charmi, Aug 21). */}
                {box('Employee Code', 'employee_code', { placeholder: 'e.g. GG-001' })}
                <Fact label="Reports To" span={2}>
                  <PersonSelect value={d.manager_email || null} onChange={v => t.patch({ manager_email: v || '' })}
                    people={managers} placeholder="No reporting line" noneLabel="No Reporting Line" ariaLabel="Reports To" style={PICK_IN} />
                </Fact>
                {box('Designation', 'designation')}
                {/* Backup Manager (Neil, Oct 13): covers this person when their manager is out, with the same rights over them. Blank = the default. */}
                <Fact label="Backup Manager" span={2} note="Has the same rights over this person as their manager - time sheets, punches, time off and approvals.">
                  <PersonSelect value={d.backup_manager_email || null} onChange={v => t.patch({ backup_manager_email: v || '' })}
                    people={backups.filter(m => m.email !== d.manager_email)}
                    placeholder="Default - their manager's manager" noneLabel="Use the Default"
                    ariaLabel="Backup Manager" style={PICK_IN} />
                </Fact>
                {/* Division lead: the Organizational Chart colors everyone under them (moved here from the chart's panel, 11/03/2026). */}
                <Fact label="Division Lead Of" htmlFor="ov-division" note="Blank unless they lead one.">
                  <input id="ov-division" className="form-input" style={BOX} value={d.division} placeholder="e.g. Operations" onChange={set('division')} />
                </Fact>
                <Fact label="Account Type" htmlFor="ov-identity_type" span={2} note={accountTypeWhy || 'External and guest people can be kept to specific companies on the Access tab.'}>
                  <select id="ov-identity_type" className="form-input" style={BOX} value={d.identity_type} disabled={!!accountTypeWhy} onChange={set('identity_type')}>
                    {ACCOUNT_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </Fact>
                {isExternal && box('External Company', 'external_company', { placeholder: 'The company they work for' })}
                <Fact label="Notes" htmlFor="ov-notes" span="all">
                  <textarea id="ov-notes" className="form-input" rows={2} style={{ ...BOX, resize: 'vertical', fontFamily: 'inherit' }} value={d.notes} onChange={set('notes')} />
                </Fact>
              </div>
            ) : (
              <ReadFacts compact={compact} items={[
                { label: 'Job Title', value: e.jobTitle },
                { label: 'Company', value: companyName },
                { label: 'Department', value: e.department },
                { label: 'Employment Type', value: typeLabel[e.employmentType] || e.employmentType },
                { label: 'Start Date', value: formatDate(e.startDate) },
                { label: 'Employee Code', value: e.employeeCode },
                { label: 'Reports To', value: nameFor(e.managerEmail) },
                { label: 'Backup Manager', value: nameFor(bk), note: bk ? bkWhy : '' },
                (!compact || reports.length > 0) && { label: 'Direct Reports', value: reports.length ? reports.map(fullName).join(', ') : '', node: reports.length ? undefined : <span style={{ color: 'var(--muted)' }}>None</span>, span: compact && reports.length > 3 ? 'all' : undefined },
                e.designation && { label: 'Designation', value: e.designation },
                e.division && { label: 'Division Lead Of', value: e.division },
                isExternal && { label: 'Account Type', value: ACCOUNT_TYPES.find(([v]) => v === e.identityType)?.[1] },
                isExternal && { label: 'External Company', value: e.externalCompany },
                e.notes && { label: 'Notes', value: e.notes, span: 'all' },
              ]} />
            )}
            {saveRow('job')}
          </OvSection>

          <OvSection title="Contact" aside={(
            <>
              <M365Line e={e} canSync={canSync && !t.editing} onSynced={onSaved} toastOk={toastOk} toastErr={toastErr} />
              {editBtn('contact')}
            </>
          )}>
            {editing('contact') ? (
              <div className="pr-facts is-edit">
                {box('First Name', 'first_name', { autoFocus: true })}
                {box('Last Name', 'last_name')}
                <Fact label="Office" htmlFor="ov-location">
                  <input id="ov-location" className="form-input" style={BOX} value={d.location} onChange={set('location')} placeholder="e.g. San Clemente" list="ov-office-options" />
                  <datalist id="ov-office-options">{offices.map(o => <option key={o} value={o} />)}</datalist>
                </Fact>
                {box('Work Email', 'work_email', { type: 'email', placeholder: 'empty until provisioned', disabled: !!workEmailWhy, style: workEmailWhy ? { ...BOX, ...LOCKED_LOOK } : BOX }, 2, workEmailWhy)}
                {phoneBox('Mobile Phone', 'ov-phone', d.phone, v => t.patch({ phone: v }))}
                {box('Personal Email', 'personal_email', { type: 'email' }, 2)}
                {phoneBox('Work Phone', 'ov-office_phone', d.office_phone, v => t.patch({ office_phone: v }))}
                <Fact label="Other Numbers" span="all">
                  <OtherPhones value={d.other_phones} onChange={v => t.patch({ other_phones: v })} defaultCountry={phoneCountry} />
                </Fact>
                {box('Street Address', 'street_address', { placeholder: 'Work address - shown in Outlook and Teams' }, 2)}
                {box('City', 'city')}
                {/* Country stands before State (12/02/2026): the states listed are
                    the picked country's, and a new country starts with no state. */}
                <Fact label="Country or Region" htmlFor="ov-country" note="Where this person actually is - also their email signature's phone country code.">
                  <select id="ov-country" className="form-input" style={BOX} value={d.country} onChange={ev => t.patch({ country: ev.target.value, state: '' })}>
                    <option value="">-</option>
                    {COUNTRIES.map(x => <option key={x.code} value={x.code}>{x.name} ({x.code})</option>)}
                  </select>
                </Fact>
                <Fact label="State or Province" htmlFor="ov-state">
                  <StateSelect id="ov-state" style={BOX} country={d.country} value={d.state} onChange={v => t.patch({ state: v })} />
                </Fact>
                {box('ZIP or Postal Code', 'postal_code')}
              </div>
            ) : (
              <ReadFacts compact={compact} items={[
                { label: 'Work Email', value: e.workEmail, span: 2 },
                /* Every number reads the one way (lib/phone.js); what is stored is not touched. */
                { label: 'Mobile Phone', value: formatPhone(e.phone, readCountry) },
                !teamView && { label: 'Personal Email', value: e.personalEmail, span: 2 },
                { label: 'Work Phone', value: formatPhone(e.officePhone, readCountry) },
                ...(e.otherPhones || []).map(x => {
                  const shown = formatPhone(x.number, readCountry);
                  return { label: x.kind, note: x.hrOnly ? 'HR only' : '', node: <a href={`tel:${shown.replace(/[^+\d]/g, '')}`} className="pr-link">{shown}</a> };
                }),
                { label: 'Office', value: e.location },
                { label: 'Work Address', value: address, span: 2 },
              ]} />
            )}
            {saveRow('contact')}
          </OvSection>

          <OvSection title="Personal Details" aside={editBtn('personal')}>
            {editing('personal') ? (
              <div className="pr-facts is-edit">
                <Fact label="Date of Birth">
                  <DateField value={d.personal.dob} onChange={v => setP('dob', v || '')} title="Date of Birth" placeholder="Pick a date" max={localTodayISO()} birth style={DATE_IN} />
                </Fact>
                <Fact label="Gender" htmlFor="ov-p-gender">
                  <select id="ov-p-gender" className="form-input" style={BOX} value={d.personal.gender} onChange={ev => setP('gender', ev.target.value)}>
                    <option value="">-</option>
                    {GENDERS.map(g => <option key={g}>{g}</option>)}
                  </select>
                </Fact>
                {/* Starts empty: empty keeps the one on file, a typed one replaces it, Remove takes it off (Neil, 12/29/2026). */}
                <Fact label="National ID / SSN / Aadhaar" htmlFor="ov-p-nationalId">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input id="ov-p-nationalId" className="form-input" style={{ ...BOX, flex: 1, minWidth: 0 }} autoComplete="off"
                      value={d.personal.nationalIdRemove ? '' : d.personal.nationalId} disabled={!!d.personal.nationalIdRemove}
                      onChange={ev => setP('nationalId', ev.target.value)}
                      placeholder={d.personal.nationalIdRemove ? 'Will be removed on save'
                        : idLast4 ? `Ending ${idLast4} - type to replace` : 'stored securely, shown masked'} />
                    {idLast4 && (
                      <button type="button" className="pr-quiet" aria-label={d.personal.nationalIdRemove ? 'Undo Remove National ID' : 'Remove National ID'}
                        onClick={() => t.patch({ personal: { ...d.personal, nationalId: '', nationalIdRemove: !d.personal.nationalIdRemove } })}>
                        {d.personal.nationalIdRemove ? 'Undo' : 'Remove'}
                      </button>
                    )}
                  </div>
                </Fact>
                {emBox('Emergency Contact Name', 'name')}
                {emBox('Relationship', 'relationship', { placeholder: 'e.g. spouse' })}
                {phoneBox('Emergency Phone', 'ov-em-phone', d.personal.emergency.phone, v => setEm('phone', v))}
                {emBox('Emergency Email', 'email', { type: 'email' })}
                <Fact label="Current Address" htmlFor="ov-p-currentAddress" span="all">
                  <textarea id="ov-p-currentAddress" className="form-input" rows={2} style={{ ...BOX, resize: 'vertical', fontFamily: 'inherit' }} value={d.personal.currentAddress} onChange={ev => setP('currentAddress', ev.target.value)} />
                </Fact>
                <Fact label="Permanent Address" htmlFor="ov-p-permanentAddress" span="all">
                  <textarea id="ov-p-permanentAddress" className="form-input" rows={2} style={{ ...BOX, resize: 'vertical', fontFamily: 'inherit' }} value={d.personal.permanentAddress} onChange={ev => setP('permanentAddress', ev.target.value)} />
                </Fact>
              </div>
            ) : (
              <ReadFacts compact={compact} items={teamView ? [emergencyFact] : [
                { label: 'Date of Birth', value: formatDate(p.dob) },
                { label: 'Gender', value: p.gender },
                /* The last four, with Show beside it: the whole number comes only on a press, and each press is recorded (Neil, 12/29/2026). */
                { label: 'National ID', value: maskLast4(idLast4), node: idLast4 ? (
                  <SecretValue key={`${e.id}-${idLast4}`} last4={idLast4} name="National ID" toastErr={toastErr}
                    reveal={() => api.revealPersonSecret(e.id, { what: 'nationalId' })} />
                ) : undefined },
                /* The whole personal record reads on the main screen, addresses included (Neil, Oct 12). */
                emergencyFact,
                { label: 'Current Address', value: p.currentAddress, span: 2 },
                { label: 'Permanent Address', value: p.permanentAddress },
              ]} />
            )}
            {saveRow('personal')}
          </OvSection>

          {isContractor && (
            <OvSection title="Contractor Engagement" aside={editBtn('contract')}>
              {editing('contract') ? (
                <div className="pr-facts is-edit">
                  {cBox('Scope / Role', 'scope', { placeholder: 'what they are engaged to do' }, 'all')}
                  <Fact label="Contract Start">
                    <DateField value={d.contractor?.contract_start || ''} onChange={v => setC('contract_start', v || '')} title="Contract Start" placeholder="Pick a date" style={DATE_IN} />
                  </Fact>
                  <Fact label="Contract End">
                    <DateField value={d.contractor?.contract_end || ''} onChange={v => setC('contract_end', v || '')} title="Contract End" placeholder="Pick a date" style={DATE_IN} />
                  </Fact>
                  {cBox('SOW Reference', 'sow_ref', { placeholder: 'SOW doc # / link' })}
                  {cBox('Billing Client', 'billing_client', { placeholder: 'client name, for reference' }, undefined, "Invoices bill to the person's own company as set on their profile.")}
                  {cBox('Engagement Area', 'engagement_area', { placeholder: 'e.g. Escondido dev / remote' })}
                  {canSeePay && cBox('Rate', 'rate', { placeholder: 'e.g. 85' })}
                  {canSeePay && (
                    <Fact label="Rate Type" htmlFor="ov-c-rate_type">
                      <select id="ov-c-rate_type" className="form-input" style={BOX} value={d.contractor?.rate_type || 'hourly'} onChange={ev => setC('rate_type', ev.target.value)}>
                        {RATE_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    </Fact>
                  )}
                  {canSeePay && (
                    <Fact label="Currency" htmlFor="ov-c-currency">
                      <select id="ov-c-currency" className="form-input" style={BOX} value={d.contractor?.currency || 'USD'} onChange={ev => setC('currency', ev.target.value)}>
                        {currencyOptions().map(o => <option key={o.code} value={o.code}>{o.label}</option>)}
                      </select>
                    </Fact>
                  )}
                  {cBox('Next Invoice Number', 'invoice_next_number', { type: 'number', min: 1, step: 1, placeholder: 'e.g. 1' }, undefined,
                    'Set once - the first invoice Nexus sends uses this number, then it counts up.')}
                  {cBox('Invoice Description', 'invoice_description', { placeholder: 'e.g. IT Development' }, 2,
                    'The service line on the invoice. Blank = the scope above.')}
                </div>
              ) : (
                <div className="pr-facts">
                  <Fact label="Scope / Role" value={c.scope} span="all" />
                  <Fact label="Contract Start" value={formatDate(c.contract_start)} />
                  <Fact label="Contract End" value={formatDate(c.contract_end)} />
                  <Fact label="SOW Reference" value={c.sow_ref} />
                  <Fact label="Billing Client" value={c.billing_client} />
                  <Fact label="Engagement Area" value={c.engagement_area} />
                  {canSeePay && <Fact label="Rate" value={[c.rate, c.currency, RATE_TYPES.find(([v]) => v === c.rate_type)?.[1]].filter(Boolean).join(' ')} />}
                  <Fact label="Next Invoice Number" value={c.invoice_next_number ? String(c.invoice_next_number) : ''} />
                  <Fact label="Invoice Description" value={c.invoice_description} span={2} />
                </div>
              )}
              {saveRow('contract')}
            </OvSection>
          )}

          <EmployeeMoreDetails employee={e} readOnly={readOnlyCustom} toastOk={toastOk} toastErr={toastErr} facts hideEmpty={compact} />
        </div>
        {rail && <aside className="pr-ov-rail" aria-label="Probation, holdings and role history">{rail}</aside>}
      </div>
    </div>
  );
}

// Contact is Microsoft 365's - kept in step both ways (Neil, 10/07,
// m365_profile_sync.py): edits here go to Microsoft 365 on save, edits made
// there come back within 15 minutes, or now with Sync Now. One quiet line.
function M365Line({ e, canSync, onSynced, toastOk, toastErr }) {
  const [busy, setBusy] = useState(false);
  if (!e.m365Id) return null;
  const sync = e.m365Sync || {};
  async function syncNow() {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await api.syncEmployeeM365(e.id);
      onSynced?.(updated);
      const r = updated?.m365Result || {};
      const label = (k) => ({ phone: 'mobile phone', office_phone: 'work phone', location: 'office', street_address: 'street address',
        city: 'city', state: 'state', postal_code: 'ZIP', country: 'country', job_title: 'job title', department: 'department' }[k] || k);
      if (r.error) toastErr(`Microsoft 365 did not take the change: ${r.error}`);
      else if (r.pulled?.length || r.pushed?.length) {
        toastOk([r.pulled?.length ? `Updated from Microsoft 365: ${r.pulled.map(label).join(', ')}.` : '',
          r.pushed?.length ? `Sent to Microsoft 365: ${r.pushed.length} field${r.pushed.length === 1 ? '' : 's'}.` : ''].filter(Boolean).join(' '));
      } else if (r.waiting?.length && !r.writesEnabled) toastOk('Up to date from Microsoft 365. This environment does not write to Microsoft 365 - production does.');
      else toastOk('Already in step with Microsoft 365.');
    } catch (err) { toastErr(err?.message || 'Could not reach Microsoft 365.'); }
    setBusy(false);
  }
  return (
    <>
      <span className="pr-ov-meta" title={sync.error ? `Last attempt failed: ${sync.error}` : 'Kept in step with Microsoft 365 both ways'}
        style={sync.error ? { color: 'var(--dk-amber-ink, #b45309)' } : undefined}>
        {sync.error ? <AlertTriangle size={12} /> : <CheckCircle size={12} style={{ color: 'hsl(var(--color-green))' }} />}
        {sync.error ? 'Microsoft 365 sync needs attention' : sync.at ? `Synced with Microsoft 365 ${formatDateTime(sync.at)}` : 'Synced with Microsoft 365'}
      </span>
      {canSync && (
        <QuietButton onClick={syncNow} disabled={busy} title="Bring this person's details in step with Microsoft 365 now"
          icon={busy ? undefined : RefreshCw}>
          {busy && <Spinner size={12} />}Sync Now
        </QuietButton>
      )}
    </>
  );
}
