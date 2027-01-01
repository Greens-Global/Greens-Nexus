// Settings > Companies: a company's own page and its departments.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { Plus, X, ChevronLeft, Pencil, CheckCircle, Building2, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { dialog } from '../../ui/dialog';
import { HOLD_MAJOR_MS } from '../../ui/HoldButton';
import { usePeopleDirectory, usePeopleDirectoryWithExternal } from '../../lib/queries';
import { useQueryClient } from '@tanstack/react-query';
import { qk } from '../../lib/queryClient';
import { SkeletonBlocks, ErrorBanner, Spinner, LoadingState } from '../AsyncState';
import { useRole } from '../../contexts/RoleContext';
import { Switch } from './SettingsUI';
import DepartmentTeamSheet, { DepartmentTeamLine } from './DepartmentTeam';
import ModuleTabs from '../ModuleTabs';
import PhoneField from '../PhoneField';
import { useUnsavedGuard } from '../../lib/useUnsavedGuard';
import UnsavedChangesPrompt from '../UnsavedChangesPrompt';
import { COUNTRIES } from '../../lib/countries';
import PersonSearchSelect from '../PersonSearchSelect';
import { PersonSelect, Avatar as EmailAvatar } from '../../tasks/components';
import { US_STATE_NAMES } from '../../lib/usStates';
import { ChecklistSettings } from '../HrChecklists';
import { PICK_BOX } from '../../people/lib';
import { AVATAR_HUES, FL } from '../../people/recordBits';
import { CompanyWorkSitesTab } from './WorkSites';
// Workforce Analytics Policy tab (Sep 19) - lazy so TimeTrackingAdmin's chunk
// only loads once an admin actually opens a company's policy tab.
const MonitoringPolicy = lazy(() => import('../TimeTrackingAdmin').then(m => ({ default: m.MonitoringPolicy })));
// A company's Roles tab (Company Settings) - lazy for the same reason.
const CompanyRoles = lazy(() => import('../../views/CompanyRoles'));
// A company's Holiday Calendar (holiday policies, Oct 29 2026) - its own chunk.
const CompanyHolidayCalendar = lazy(() => import('../../holidays/CompanyHolidayCalendar'));
// Directory rows ({ email, name }) for the same picker.
const dirPickRows = (list) => list.filter(p => p.email).map(p => ({ email: p.email.toLowerCase(), name: p.name || p.email, external: !!p.external }));

// Same photo-or-initials pattern as Avatar, for a company row instead of a
// person - initials come from the company name's first letters (e.g. "Greens
// Global" -> "GG") rather than first/last name.
const companyInitials = name => (name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const hueForString = s => AVATAR_HUES[(s || '').split('').reduce((n, c) => n + c.charCodeAt(0), 0) % AVATAR_HUES.length];
function CompanyLogo({ name, logoUrl, size = 36 }) {
  return logoUrl
    ? <img src={logoUrl} alt="" style={{ width: size, height: size, borderRadius: size * 0.28, objectFit: 'contain', background: '#fff', border: '1px solid var(--line)', flexShrink: 0 }} />
    : (
      <div style={{ width: size, height: size, borderRadius: size * 0.28, background: `hsla(${hueForString(name)},0.13)`, color: `hsl(${hueForString(name)})`, fontSize: size * 0.34, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        {companyInitials(name)}
      </div>
    );
}

// The People > Leave tab (the Phase 6 leave tracker) is retired (Neil, Oct
// 27 2026): leave is requested, approved and balanced in Time Off. Its rows
// stay readable in People > Time > Time Off > Leave History (Before Time Off)
// - components/LeaveHistory.jsx - and old 'hr-leave' links land on Time Off.

// ── Main view ─────────────────────────────────────────────────────────────────
// ── Companies / legal entities manager (HR Section A) ────────────────────────
// Manage one company's department list (Neil: departments live within a company,
// custom per company - not a Nexus-wide hardcoded list).
export function CompanyDepartments({ entity, toastOk, toastErr }) {
  const [depts, setDepts] = useState(null);
  const [name, setName] = useState('');
  const [head, setHead] = useState('');          // department head for the one being added
  const [busy, setBusy] = useState(false);
  const [editId, setEditId] = useState(null);   // department being renamed
  const [editName, setEditName] = useState('');
  const cancelRef = useRef(false);   // set on Escape so the ensuing onBlur doesn't SAVE
  const [loadErr, setLoadErr] = useState(false);
  const [teamOf, setTeamOf] = useState(null);   // department whose Microsoft team sheet is open
  const { myLevel = 0, can } = useRole() || {};
  const canDelete = !!can?.('owner');           // the server's rule: a Super Administrator
  const qc = useQueryClient();
  // A dept add/rename/remove changes the choices in every people/department picker
  // and the directory's department labels - refresh the shared caches so they don't
  // show a stale name until the next reload.
  const refreshDirectory = () => qc.invalidateQueries({ queryKey: qk.peopleDirectory });
  const load = () => { setLoadErr(false); return api.getCompanyDepartments(entity.id).then(setDepts).catch(() => setLoadErr(true)); };
  useEffect(() => { setDepts(null); load(); }, [entity.id]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The department head (Oct 15 2026) is THE head everywhere - tickets, hiring,
  // equipment, the directory. Anyone in Nexus People, not only this company: a
  // shared function (IT, Finance) often serves several entities.
  const { data: people = [] } = usePeopleDirectory();
  const nameOf = (email) => people.find(p => (p.email || '').toLowerCase() === (email || '').toLowerCase())?.name || email;
  async function add() {
    const n = name.trim();
    if (!n || busy) return; setBusy(true);
    try { const list = await api.addCompanyDepartment(entity.id, n, head); setDepts(list); setName(''); setHead(''); refreshDirectory(); }
    catch (e) { toastErr(e?.message || 'Could not add department.'); }
    setBusy(false);
  }
  // Head AND backup (Neil, Oct 22: "there's usually a number one and a number
  // two"). HR / IT / Accounting checklist steps go to both.
  async function setDeptPerson(d, field, email) {
    const what = field === 'lead_email' ? 'head' : 'backup';
    try {
      setDepts(await api.updateCompanyDepartment(entity.id, d.id, { [field]: email }));
      toastOk?.(email ? `${nameOf(email)} is now the ${what} of ${d.name}.` : `${d.name} has no ${what} now.`);
    } catch (e) { toastErr(e?.message || `Could not set the ${what}.`); }
  }
  // Weather Calls (Neil, 10/29/2026): rain advisories and weather calls apply
  // only to the people of departments with this on - Construction by default.
  async function setWeather(d, on) {
    setDepts((list) => list.map((x) => (x.id === d.id ? { ...x, weather: on } : x)));
    try {
      setDepts(await api.updateCompanyDepartment(entity.id, d.id, { weather: on }));
      toastOk?.(on ? `Weather calls now apply to ${d.name}.` : `Weather calls no longer apply to ${d.name}.`);
    } catch (e) {
      setDepts((list) => list.map((x) => (x.id === d.id ? { ...x, weather: !on } : x)));
      toastErr(e?.message || 'Could not change Weather Calls.');
    }
  }
  async function saveTeam(team) {
    try {
      setDepts(await api.updateCompanyDepartment(entity.id, teamOf.id, { team }));
      toastOk?.(team.id ? `New people in ${teamOf.name} now join its Microsoft team.` : `${teamOf.name} has no Microsoft team now.`);
      setTeamOf(null);
    } catch (e) { toastErr(e?.message || 'Could not save the Microsoft team.'); }
  }
  const headPicker = (value, onPick, onClear, label) => value ? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, fontSize: 13 }}>
      <EmailAvatar email={value} name={nameOf(value)} size={22} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={value}>{nameOf(value)}</span>
      <button onClick={onClear} title={`Clear ${label}`} aria-label={`Clear ${label}`}
        style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'grid', placeItems: 'center', width: 20, height: 20, borderRadius: '50%', padding: 0, flexShrink: 0 }}>
        <X size={12} />
      </button>
    </span>
  ) : <PersonSearchSelect placeholder={label.startsWith('backup') ? 'Backup (optional)' : 'Department head (optional)'} groups={[{ label: 'Nexus People', people }]} onPick={onPick} />;
  // A department cannot be brought back and everyone in it loses it, so its
  // Delete is a held dialog like Delete Company (Hold to confirm; People
  // review, 12/29/2026): the dialog waits for the call and keeps the reason
  // when it is refused.
  async function remove(d) {
    await dialog.confirm(
      `Delete the "${d.name}" department? Anyone currently assigned to it will be left with no department - you can reassign them on their profile.`,
      { title: 'Delete Department', confirmText: 'Delete', doneText: 'Deleted', hold: true, holdMs: HOLD_MAJOR_MS,
        onConfirm: async () => {
          let list;
          try { list = await api.deleteCompanyDepartment(entity.id, d.id); }
          catch (e) { throw new Error(e?.message || 'Could not remove department.', { cause: e }); }
          setDepts(list); refreshDirectory();
        } });
  }
  async function rename(d) {
    const n = editName.trim();
    setEditId(null);
    if (!n || n === d.name) return;
    try {
      const list = await api.updateCompanyDepartment(entity.id, d.id, { name: n });
      setDepts(list);
      refreshDirectory();
      toastOk?.(`Renamed “${d.name}” to “${n}” - people already in it follow the new name.`);
    } catch (e) { toastErr(e?.message || 'Could not rename department.'); }
  }
  return (
    <div style={{ overflowY: 'auto', flex: 1, padding: '16px 22px' }}>
      <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 14px' }}>
        Departments for <strong>{entity.name}</strong>. These are the only choices when picking a department for someone in this company.
        The department head is the one head Nexus uses everywhere: ticket escalations, hiring screening, equipment reminders and the Directory.
        The head gets the HR, IT and Accounting steps of every checklist, and the backup takes over when the head is no longer active. HR&apos;s head hears about any step 3 days late, and HR&apos;s backup about the head&apos;s own.
        Weather Calls: rain advisories and weather calls apply only to the people of departments with it on - on for Construction by default.
      </p>
      <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
        <input className="form-input" style={{ flex: '1 1 180px' }} placeholder="e.g. Estimating" value={name}
          onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()} maxLength={40} />
        <div style={{ flex: '1 1 200px', minWidth: 0 }}>{headPicker(head, setHead, () => setHead(''), 'department head')}</div>
        <button className="primary-btn" onClick={add} disabled={!name.trim() || busy} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, opacity: (!name.trim() || busy) ? 0.6 : 1 }}>
          <Plus size={14} /> Add
        </button>
      </div>
      {loadErr ? <ErrorBanner message="Couldn't load departments right now." onRetry={load} />
        : depts === null ? <LoadingState compact />
        : depts.length === 0 ? <div style={{ color: 'var(--muted)', fontSize: 13, padding: '10px 0' }}>No departments yet - add the first one above.</div>
        : (
          <div style={{ border: '1px solid var(--line)', borderRadius: 10, overflow: 'hidden' }}>
            {depts.map(d => (
              <div key={d.id} style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 12px', padding: '10px 12px', alignItems: 'center', borderBottom: '1px solid var(--line)' }}>
                <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                {editId === d.id ? (
                  <input className="form-input" autoFocus value={editName} maxLength={40}
                    onChange={e => setEditName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur(); } if (e.key === 'Escape') { cancelRef.current = true; setEditId(null); } }}
                    onBlur={() => { if (cancelRef.current) { cancelRef.current = false; return; } rename(d); }}
                    style={{ fontSize: 13, padding: '4px 8px' }} />
                ) : (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }}>
                    <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
                    <button onClick={() => { setEditId(d.id); setEditName(d.name); }} title={`Rename ${d.name}`} aria-label={`Rename ${d.name}`}
                      style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'grid', placeItems: 'center', width: 22, height: 22, borderRadius: '50%', padding: 0, flexShrink: 0 }}
                      onMouseOver={e => { e.currentTarget.style.background = 'var(--paper)'; e.currentTarget.style.color = 'var(--ink)'; }}
                      onMouseOut={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = 'var(--muted)'; }}>
                      <Pencil size={12} />
                    </button>
                  </span>
                )}
                </div>
                {[['lead_email', 'Head', d.leadEmail, `head of ${d.name}`], ['backup_email', 'Backup', d.backupEmail, `backup for ${d.name}`]].map(([field, cap, value, label]) => (
                  <div key={field} style={{ flex: '1 1 170px', minWidth: 0, display: 'grid', gap: 2 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 0.3 }}>{cap}</span>
                    {headPicker(value, (email) => setDeptPerson(d, field, email), () => setDeptPerson(d, field, ''), label)}
                  </div>
                ))}
                <label data-dept-weather={d.id} title="Rain advisories and weather calls apply to this department's people. On for Construction by default."
                  style={{ flex: '0 1 auto', display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 0.3 }}>Weather Calls</span>
                  <Switch checked={!!d.weather} onChange={(on) => setWeather(d, on)} label={`Weather Calls for ${d.name}`} />
                </label>
                {canDelete && <button onClick={() => remove(d)} title={`Remove ${d.name}`} aria-label={`Remove ${d.name}`}
                  style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'grid', placeItems: 'center', width: 24, height: 24, borderRadius: '50%', padding: 0 }}
                  onMouseOver={e => { e.currentTarget.style.background = 'hsla(var(--color-red),0.14)'; e.currentTarget.style.color = 'hsl(var(--color-red))'; }}
                  onMouseOut={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = 'var(--muted)'; }}>
                  <X size={13} />
                </button>}
                <DepartmentTeamLine dept={d} mayChange={myLevel >= 4} onOpen={setTeamOf} />
              </div>
            ))}
          </div>
        )}
      {teamOf && <DepartmentTeamSheet entity={entity} dept={teamOf} onClose={() => setTeamOf(null)} onSave={saveTeam} />}
    </div>
  );
}

// Tabs inside a company's full-screen editor - Overview is the form that used
// to be the whole modal; Departments/Work Sites/Holidays used to be separate
// entry points (a second modal, or nothing yet) and are now sub-tabs of the
// same "manage this company" screen, since a company has too much on it for
// a popup (Pranshu, Sep 18).
const COMPANY_TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'monitoring', label: 'Workforce Analytics Policy' },
  { key: 'departments', label: 'Departments' },
  { key: 'sites', label: 'Locations' },
  { key: 'holidays', label: 'Holiday Calendar' },
  // Checklist set-up lives with the company (Neil, Oct 19: "it should
  // absolutely be under company because every company operates very differently").
  { key: 'checklists', label: 'Checklists' },
];
const COMPANY_ROLES_TAB = { key: 'roles', label: 'Roles' };

// Settings merged into one tab (Neil, Oct 23 2026): `entityId` opens the page
// on that company (the shell's scope picker chose it, so no Back button and
// no title of its own), `tabs` limits it to the tabs the shell's subject
// asked for (Profile / Departments / Holiday Calendar under Companies, the
// sites under Locations, Roles under People & Access...), `onOpen` is what
// the list's Edit does instead of opening in place, and `onDirtyChange`
// tells the shell the Overview form has unsaved edits.
// `sites` is null while they load; `sitesFailed` says the read failed.
export function CompanySetupPage({ entities, employees = [], sites = [], sitesFailed = false, onChangedEntities, onChangedSites, toastOk, toastErr,
  entityId = '', tabs = null, onOpen, onDirtyChange }) {
  // linkedin_url is deliberately NOT in this form state (Sep 18: removed from
  // the UI) - omitting the key means an update PATCH never sends it, so
  // Pydantic's exclude_unset leaves whatever a company already has in the DB
  // untouched (still rendered in signatures); this form just stops offering
  // a way to view/set it.
  const blank = { name: '', legal_name: '', country: '', region: '', tax_id: '', physical_address: '', mailing_address: '', signatory: '', signatory_email: '', notes: '', domains: '', work_email_domain: '', manager_emails: [], hr_contact_email: '', it_contact_email: '', invoice_recipients: '', logo_url: '', website: '', main_phone: '', main_phone_type: 'phone', facebook_url: '', twitter_url: '', instagram_url: '' };
  const [mode, setMode] = useState(null);   // null = list · 'new' · <id> editing
  const [tab, setTab] = useState('overview');
  const { can, hrScope, canAccessModule } = useRole();
  // The HR Contact and the Authorized Signatory make a person HR for the
  // company / its signer: only an Administrator or a Full People grant sets
  // them (the server refuses anyone else - People review, 11/11/2026).
  const setsHrRoles = canAccessModule('hr', 'administrator', 'full');
  // Company-wide People access (hr_scope null). A caller limited to some
  // companies (or to a manager's own team) edits their companies' profiles
  // but never adds or deletes a company, sets the group manager or changes
  // email domains - the server refuses those (_require_unrestricted).
  const companyWide = !Array.isArray(hrScope);
  const allTabs = can('administrator') ? [...COMPANY_TABS, COMPANY_ROLES_TAB] : COMPANY_TABS;
  const companyTabs = tabs ? allTabs.filter(t => tabs.includes(t.key)) : allTabs;
  const firstTab = companyTabs[0]?.key || 'overview';
  const [f, setF] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [logoBusy, setLogoBusy] = useState(false);
  // People directory for the manager pickers + the group manager (one person
  // above all companies; stored server-side as a singleton setting).
  const { data: people = [] } = usePeopleDirectory();
  const [groupMgr, setGroupMgr] = useState('');
  const [groupMgrBusy, setGroupMgrBusy] = useState(false);
  useEffect(() => {
    if (!companyWide) return;
    api.getGroupManager().then(r => setGroupMgr(r?.email || '')).catch(() => {});
  }, [companyWide]);
  // Company Manager(s) may also be external users (Sep 29) - offered in their
  // own group of the picker. HR Contact and the group manager stay Nexus People.
  const { data: withExternal = [] } = usePeopleDirectoryWithExternal();
  const externals = withExternal.filter(p => p.external);
  const personName = email => [...people, ...externals].find(p => (p.email || '').toLowerCase() === (email || '').toLowerCase())?.name || '';
  const isExternal = email => externals.some(p => (p.email || '').toLowerCase() === (email || '').toLowerCase());
  async function saveGroupMgr(email) {
    const before = groupMgr;
    setGroupMgr(email); setGroupMgrBusy(true);
    try { await api.setGroupManager(email); toastOk(email ? 'Group manager set.' : 'Group manager cleared.'); }
    // Not saved: the picker shows who it still is, not the pick that failed.
    catch (e) { setGroupMgr(before); toastErr(e?.message || 'Could not save group manager.'); }
    setGroupMgrBusy(false);
  }
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const formSnapshotRef = useRef(blank);
  const startNew = () => { setF(blank); formSnapshotRef.current = blank; setTab('overview'); setMode('new'); };
  const startEdit = en => {
    // Fax/telephone are gone from the picker (Neil, Sep 22: "let's not add
    // bloat... nobody is faxing anymore") - a row saved under one of those
    // types before the change just gets treated as a plain phone number now,
    // number and all, rather than the form having to still offer them.
    const phoneType = 'phone';
    // The number is the one phone box now (Neil, 12/29/2026): it opens whole,
    // code and all, and is sent as it is stored until someone types in it.
    const seeded = { name: en.name, legal_name: en.legalName || '', country: en.country || '', region: en.region || '', tax_id: en.taxId || '',
      physical_address: en.physicalAddress || '', mailing_address: en.mailingAddress || '',
      signatory: en.signatory || '', signatory_email: en.signatoryEmail || '', notes: en.notes || '', domains: en.domains || '', work_email_domain: en.workEmailDomain || '',
      manager_emails: en.managerEmails && en.managerEmails.length ? en.managerEmails : (en.managerEmail ? [en.managerEmail] : []),
      hr_contact_email: en.hrContactEmail || '',
      it_contact_email: en.itContactEmail || '',
      invoice_recipients: (en.invoiceRecipients || []).join(', '),
      logo_url: en.logoUrl || '', website: en.website || '', main_phone: en.mainPhone || '', main_phone_type: phoneType, facebook_url: en.facebookUrl || '', twitter_url: en.twitterUrl || '', instagram_url: en.instagramUrl || '' };
    setF(seeded); formSnapshotRef.current = seeded; setTab(firstTab); setMode(en.id);
  };
  // Opened on a company by the shell: follow it (and a later switch of the
  // scope picker); a refresh of the same company keeps the form as it is.
  useEffect(() => {
    if (!entityId) return;
    const en = entities.find(e => e.id === entityId);
    if (en && mode !== entityId) startEdit(en);
  }, [entityId, entities]); // eslint-disable-line react-hooks/exhaustive-deps
  async function uploadLogo(file) {
    if (!file || mode === 'new') return;   // logo needs a saved company id - save first
    setLogoBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const updated = await api.uploadEntityLogo(mode, form);
      set('logo_url', updated.logoUrl || '');
      formSnapshotRef.current = { ...formSnapshotRef.current, logo_url: updated.logoUrl || '' };
      await onChangedEntities(); toastOk('Logo uploaded.');
    } catch (e) { toastErr(e?.message || 'Could not upload logo.'); }
    setLogoBusy(false);
  }
  const editingEntity = (mode && mode !== 'new') ? entities.find(e => e.id === mode) : null;

  async function save() {
    if (!f.name.trim() || busy) return; setBusy(true);
    try {
      const payload = {
        ...f,
        main_phone: f.main_phone.trim(),
        invoice_recipients: (f.invoice_recipients || '').split(/[,\s;]+/).filter(Boolean),
      };
      if (mode === 'new') await api.createEntity(payload);
      else {
        // Only what was changed here: a field somebody else saved since this
        // form opened stays as they left it. A new number is a plain phone.
        const was = formSnapshotRef.current;
        const changed = Object.keys(payload).filter(k => JSON.stringify(f[k]) !== JSON.stringify(was[k]));
        if (changed.includes('main_phone')) changed.push('main_phone_type');
        await api.updateEntity(mode, Object.fromEntries(changed.map(k => [k, payload[k]])));
      }
      await onChangedEntities(); toastOk('Company saved.'); setMode(null);
    } catch (e) { toastErr(e?.message || 'Could not save company.'); }
    setBusy(false);
  }
  // A company reaches every worker linked to it, so its Delete is a held
  // dialog (Hold to confirm, Neil, Oct 30 2026): the dialog waits for the
  // call and stays open with the reason when it is refused.
  async function remove(en) {
    await dialog.confirm(`Delete "${en.name}"? Workers keep their record but lose this company link.`, {
      title: 'Delete Company', confirmText: 'Delete Company', doneText: 'Deleted', hold: true, holdMs: HOLD_MAJOR_MS,
      onConfirm: async () => {
        try { await api.deleteEntity(en.id); }
        catch (e) { throw new Error(e?.message || 'Could not delete company.', { cause: e }); }
        await onChangedEntities(); toastOk('Company deleted.');
      },
    });
  }
  async function seedDefaults() {
    setBusy(true);
    try {
      for (const [name, country] of [['Greens', 'US'], ['Greens India', 'IN'], ['MCD', 'US'], ['Oversite', 'US']]) await api.createEntity({ name, country });
      await onChangedEntities(); toastOk('Added the 4 default entities.');
    } catch (e) { toastErr(e?.message || 'Could not add defaults.'); }
    setBusy(false);
  }
  const field = (label, key, props = {}) => (
    <div>
      <label style={FL}>{label}</label>
      <input className="form-input" style={{ width: '100%' }} value={f[key]} onChange={e => set(key, e.target.value)} {...props} />
    </div>
  );

  // Only the Overview tab's form carries unsaved state - Departments/Work
  // Sites/Holidays manage and save their own rows independently as you go.
  // The form's edits outlive a switch to another tab, so they stay unsaved
  // (and the shell keeps asking) whichever tab is showing.
  const dirty = !!mode && JSON.stringify(f) !== JSON.stringify(formSnapshotRef.current);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const canSave = !!f.name.trim() && !busy && (mode === 'new' || dirty);
  const backToList = () => setMode(null);
  const guard = useUnsavedGuard(dirty, backToList, f.name.trim() ? save : undefined);
  const opened = !!entityId && mode === entityId;   // the shell picked the company

  if (entityId && !opened) {
    return entities.length
      ? <div style={{ padding: '24px 4px', color: 'var(--muted)' }}>Company not found.</div>
      : <SkeletonBlocks count={4} height={56} borderRadius={10} />;
  }

  if (mode) {
    return (
      <div>
        {!opened && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
            <button onClick={guard.requestClose} className="secondary-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 10px' }}>
              <ChevronLeft size={14} /> Back
            </button>
            <div style={{ width: 34, height: 34, borderRadius: 10, background: 'hsla(var(--color-blue),0.12)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Building2 size={17} color="hsl(var(--color-blue))" />
            </div>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>{mode === 'new' ? 'Add Company' : editingEntity?.name || 'Edit Company'}</h3>
          </div>
        )}

        {mode !== 'new' && companyTabs.length > 1 && <ModuleTabs tabs={companyTabs} active={tab} onChange={setTab} inline />}

        {(mode === 'new' || tab === 'overview') && (
          <>
            <div style={{ padding: '18px 4px', display: 'flex', gap: 28, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <div style={{ flex: '1 1 560px', maxWidth: 620, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
                <div style={{ gridColumn: '1 / -1' }}>{field('NAME *', 'name', { autoFocus: true, placeholder: 'e.g. Greens India' })}</div>
                {field('LEGAL NAME', 'legal_name', { placeholder: 'full registered name' })}
                <div>
                  <label style={FL}>COUNTRY</label>
                  <select className="form-input" style={{ width: '100%' }} value={f.country} onChange={e => { set('country', e.target.value); if (e.target.value !== 'US') set('region', ''); }}>
                    <option value="">-</option>
                    {COUNTRIES.map(c => <option key={c.code} value={c.code}>{c.name} ({c.code})</option>)}
                  </select>
                </div>
                {/* Where its people work (Neil, Oct 22): picks the hiring paperwork - California, Texas... */}
                {f.country === 'US' && (
                  <div>
                    <label style={FL}>STATE</label>
                    <select className="form-input" style={{ width: '100%' }} value={f.region || ''} onChange={e => set('region', e.target.value)}>
                      <option value="">-</option>
                      {Object.entries(US_STATE_NAMES).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
                    </select>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>Picks the hiring documents its new hires get.</div>
                  </div>
                )}
                {field('TAX ID (EIN / GSTIN)', 'tax_id')}
                {field('AUTHORIZED SIGNATORY', 'signatory', { placeholder: 'name, title' })}
                {/* Who signs when an HR packet's signing order says Authorized
                    Signatory (Oct 14). The text above is what a letter prints
                    ({{signatory}}); this is the person who actually signs. */}
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL}>AUTHORIZED SIGNATORY (PERSON)</label>
                  <PersonSelect value={(f.signatory_email || '').toLowerCase() || null} onChange={v => set('signatory_email', v || '')}
                    people={dirPickRows(people)} placeholder="Not Set" noneLabel="Not Set" disabled={!setsHrRoles}
                    ariaLabel="Authorized Signatory (Person)" style={PICK_BOX} />
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>Signs HR packets for the company when a packet's signing order says Authorized Signatory.</div>
                  {f.signatory_email && f.signatory.trim() && personName(f.signatory_email)
                    && !f.signatory.toLowerCase().includes((personName(f.signatory_email).split(' ')[0] || '').toLowerCase()) && (
                    <div style={{ fontSize: 12, color: 'hsl(var(--color-orange))', marginTop: 4 }}>
                      Letters print "{f.signatory}" as the signatory, but {personName(f.signatory_email)} signs - make the two match.
                    </div>
                  )}
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL}>COMPANY MANAGER(S)</label>
                  {f.manager_emails.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                      {f.manager_emails.map(em => (
                        <span key={em} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'var(--mist)', borderRadius: 999, padding: '4px 6px 4px 10px', fontSize: 12 }}>
                          {personName(em) || em}
                          {isExternal(em) && <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)' }}>External</span>}
                          <button type="button" onClick={() => set('manager_emails', f.manager_emails.filter(x => x !== em))}
                            title="Remove" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}>
                            <X size={12} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  {/* Searchable (Sep 29): type a name or email, or open the list. */}
                  <PersonSearchSelect placeholder="+ add a manager - type a name or email"
                    groups={[
                      { label: 'Nexus People', people: people.filter(p => !f.manager_emails.includes(p.email)) },
                      { label: 'External Users', people: externals.filter(p => !f.manager_emails.includes(p.email)) },
                    ]}
                    onPick={v => { if (v && !f.manager_emails.includes(v)) set('manager_emails', [...f.manager_emails, v]); }} />
                </div>
                {/* Signs every employee's timesheet last and finalizes it for
                    payroll (timesheet review + Nexus Sign, Sep 2026). */}
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL}>HR CONTACT</label>
                  <PersonSelect value={(f.hr_contact_email || '').toLowerCase() || null} onChange={v => set('hr_contact_email', v || '')}
                    people={dirPickRows(people)} placeholder="Not Set" noneLabel="Not Set" disabled={!setsHrRoles}
                    ariaLabel="HR Contact" style={PICK_BOX} />
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>Signs each employee's time sheet after the employee and manager, and finalizes it for payroll.</div>
                  {!setsHrRoles && (
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                      Only an Administrator or a Full People grant changes the HR Contact and the Authorized Signatory.
                    </div>
                  )}
                </div>
                {/* Named in the welcome email once a new hire's paperwork is signed (Pranshu, 11/04/2026). */}
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL}>IT SUPPORT CONTACT</label>
                  <PersonSelect value={(f.it_contact_email || '').toLowerCase() || null} onChange={v => set('it_contact_email', v || '')}
                    people={dirPickRows(people)} placeholder="Not Set" noneLabel="Not Set"
                    ariaLabel="IT Support Contact" style={PICK_BOX} />
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>Named in the welcome email a new hire gets once their hiring packet is signed - beside their manager and the HR contact - for their work email, sign-in and equipment.</div>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL} htmlFor="entity-invoice-recipients">CONTRACTOR INVOICE RECIPIENTS</label>
                  <input id="entity-invoice-recipients" className="form-input" style={{ width: '100%' }} value={f.invoice_recipients || ''}
                    onChange={e => set('invoice_recipients', e.target.value)} placeholder="accounts@client.com, another@client.com" />
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>Comma-separated. Who receives a contractor's approved invoice by email (for example the client's accounts contacts). They do not need a Nexus login.</div>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>{field('PHYSICAL ADDRESS', 'physical_address', { placeholder: 'search or pick a spot on the map, or type it in' })}</div>
                <div style={{ gridColumn: '1 / -1' }}>{field('MAILING ADDRESS', 'mailing_address', { placeholder: 'if different from the physical address' })}</div>
                <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 14 }}>
                  <div style={{ flex: '0 1 200px' }}>{field('WEBSITE', 'website', { placeholder: 'e.g. greensglobal.com' })}</div>
                  <div style={{ flex: '1 1 340px' }}>
                    <label style={FL} htmlFor="en-main-phone">MAIN PHONE</label>
                    {/* Just a phone number now (Neil, Sep 22: "let's not add bloat...
                        nobody is faxing anymore") - fax/telephone dropped from the
                        picker; main_phone_type is always sent as "phone". The one
                        phone box (Neil, 12/29/2026): its code starts at the company's country. */}
                    <PhoneField id="en-main-phone" value={f.main_phone} onChange={v => set('main_phone', v)} defaultCountry={f.country} ariaLabel="Main Phone" />
                  </div>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL}>LOGO</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    {f.logo_url
                      ? <img src={f.logo_url} alt="" style={{ height: 44, maxWidth: 160, objectFit: 'contain', borderRadius: 6, border: '1px solid var(--line)', background: '#fff' }} />
                      : <div style={{ height: 44, width: 88, borderRadius: 6, border: '1px dashed var(--line)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, color: 'var(--muted)' }}>No logo</div>}
                    <label className="secondary-btn" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5, cursor: mode === 'new' ? 'not-allowed' : 'pointer', padding: '5px 12px', opacity: mode === 'new' ? 0.5 : 1 }}>
                      {logoBusy ? <Spinner size={12} /> : <Plus size={12} />} {logoBusy ? 'Uploading…' : 'Upload logo or video'}
                      <input type="file" accept="image/*,video/mp4,video/quicktime,.mov" hidden disabled={mode === 'new' || logoBusy} onChange={e => { uploadLogo(e.target.files?.[0]); e.target.value = ''; }} />
                    </label>
                  </div>
                  {mode === 'new' && <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>Save the company first, then come back to add a logo.</p>}
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>MP4 or MOV works too - it's converted to an animated GIF (email clients never play video directly), up to 6s. Converting a video can take a few seconds.</p>
                  {/* Neil, Sep 22: "you should put in some language that please upload
                      your logo, please upload it transparent" - Nexus doesn't process
                      the image, so a solid-background logo will look wrong once it's
                      placed on a colored or dark surface. */}
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 0' }}>Please upload your logo as a transparent PNG at your standard resolution - it's used as-is, not auto-processed, so a transparent background keeps it looking right on any surface, dark mode included.</p>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL}>SOCIAL LINKS</label>
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 8px' }}>
                    Shown as icons on every employee's email signature.
                  </p>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    {field('FACEBOOK', 'facebook_url', { placeholder: 'https://facebook.com/...' })}
                    {field('X (TWITTER)', 'twitter_url', { placeholder: 'https://x.com/...' })}
                    {field('INSTAGRAM', 'instagram_url', { placeholder: 'https://instagram.com/...' })}
                  </div>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  {field('WORK EMAIL DOMAIN', 'work_email_domain', { placeholder: 'e.g. greensstorage.com' })}
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>
                    New work accounts are made on this one: Provision fills in first.last@{(f.work_email_domain || '').trim().replace(/^@/, '') || 'domain'}, and HR can change it. It must be a domain in your Microsoft 365.
                  </p>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  {field('EMAIL DOMAINS', 'domains', { placeholder: 'e.g. aaravconstruction.com - comma-separated', readOnly: !companyWide, 'aria-readonly': !companyWide })}
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>
                    {companyWide
                      ? 'Sync from M365 imports accounts on these domains and tags them to this company automatically (never overwrites a company already set on a profile).'
                      : 'Email domains are set by someone with access to every company - they tag people to this company automatically.'}
                  </p>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={FL}>NOTES</label>
                  <textarea className="form-input" rows={2} style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }} value={f.notes} onChange={e => set('notes', e.target.value)} />
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, padding: '14px 4px' }}>
              <button className="primary-btn" onClick={save} disabled={!canSave} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, opacity: canSave ? 1 : 0.6 }}>
                {busy ? <Spinner size={14} /> : <CheckCircle size={14} />} Save
              </button>
            </div>
          </>
        )}

        {mode !== 'new' && tab === 'monitoring' && (
          editingEntity
            ? (
              <div style={{ padding: '18px 4px', maxWidth: 640 }}>
                <Suspense fallback={<LoadingState compact />}>
                  <MonitoringPolicy companyId={editingEntity.id} />
                </Suspense>
              </div>
            )
            : <div style={{ padding: '24px 4px', color: 'var(--muted)' }}>Company not found.</div>
        )}
        {mode !== 'new' && tab === 'departments' && (
          editingEntity
            ? <CompanyDepartments entity={editingEntity} toastOk={toastOk} toastErr={toastErr} />
            : <div style={{ padding: '24px 4px', color: 'var(--muted)' }}>Company not found.</div>
        )}
        {mode !== 'new' && tab === 'sites' && (
          editingEntity
            ? <CompanyWorkSitesTab entity={editingEntity} sites={sites} failed={sitesFailed} onChanged={onChangedSites} toastOk={toastOk} toastErr={toastErr} />
            : <div style={{ padding: '24px 4px', color: 'var(--muted)' }}>Company not found.</div>
        )}
        {mode !== 'new' && tab === 'holidays' && (
          editingEntity
            ? (
              <Suspense fallback={<div style={{ padding: '18px 4px' }}><SkeletonBlocks count={4} height={48} borderRadius={10} /></div>}>
                <CompanyHolidayCalendar entity={editingEntity} toastOk={toastOk} toastErr={toastErr} />
              </Suspense>
            )
            : <div style={{ padding: '24px 4px', color: 'var(--muted)' }}>Company not found.</div>
        )}
        {mode !== 'new' && tab === 'checklists' && (
          editingEntity
            ? <ChecklistSettings entityId={editingEntity.id} entities={entities} onOpenDepartments={() => setTab('departments')} toastOk={toastOk} toastErr={toastErr} embedded={tabs != null} />
            : <div style={{ padding: '24px 4px', color: 'var(--muted)' }}>Company not found.</div>
        )}
        {mode !== 'new' && tab === 'roles' && can('administrator') && (
          editingEntity
            ? (
              <Suspense fallback={<div style={{ padding: '16px 4px' }}><SkeletonBlocks count={4} height={54} /></div>}>
                <CompanyRoles entity={editingEntity} toastOk={toastOk} toastErr={toastErr} />
              </Suspense>
            )
            : <div style={{ padding: '24px 4px', color: 'var(--muted)' }}>Company not found.</div>
        )}

        {guard.confirming && (
          <UnsavedChangesPrompt onKeepEditing={guard.keepEditing} onDiscard={backToList} onSave={f.name.trim() ? guard.saveAndClose : undefined} saving={busy} />
        )}
      </div>
    );
  }

  return (
    <div>
      {/* Wraps on a narrow screen: the picker drops under the words instead
          of squeezing them to one word a line (phone review, 11/13/2026). */}
      {companyWide && <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12, padding: '4px 10px 13px', borderBottom: '1px solid var(--line)', marginBottom: 4 }}>
        <div style={{ flex: '1 1 200px', minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>Group Manager</div>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>Oversees every company - the escalation step above each company's manager.</div>
        </div>
        <div style={{ width: 220, maxWidth: '100%', flexShrink: 0 }}>
          <PersonSelect disabled={groupMgrBusy} value={(groupMgr || '').toLowerCase() || null}
            onChange={v => { if ((v || '') !== (groupMgr || '').toLowerCase()) saveGroupMgr(v || ''); }}
            people={dirPickRows(people)} placeholder="Not Set" noneLabel="Not Set"
            ariaLabel="Group Manager" style={{ ...PICK_BOX, fontSize: 13 }} />
        </div>
      </div>}
      {entities.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '28px 16px', color: 'var(--muted)' }}>
          {companyWide ? (
            <>
              <p style={{ fontSize: 13, marginBottom: 14 }}>No companies yet. Add your legal entities so every worker can be tied to one.</p>
              <button className="secondary-btn" onClick={seedDefaults} disabled={busy} style={{ marginRight: 8 }}>Add Greens · Greens India · MCD · Oversite</button>
            </>
          ) : <p style={{ fontSize: 13 }}>No companies inside your access yet.</p>}
        </div>
      ) : entities.map(en => {
        const mgrEmails = en.managerEmails && en.managerEmails.length ? en.managerEmails : (en.managerEmail ? [en.managerEmail] : []);
        const mgrNames = mgrEmails.map(personName).filter(Boolean).join(', ');
        return (
        <div key={en.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 10px', borderBottom: '1px solid var(--line)' }}>
          <CompanyLogo name={en.name} logoUrl={en.logoUrl} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>{en.name} {en.country && <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)' }}>· {en.country}</span>}</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[en.legalName, en.taxId && `Tax ${en.taxId}`, en.signatory, mgrNames && `Manager${mgrEmails.length > 1 ? 's' : ''} ${mgrNames}`, en.domains && en.domains.split(',').map(d => '@' + d.trim()).join(' ')].filter(Boolean).join(' · ') || '-'}</div>
          </div>
          <button className="secondary-btn" onClick={() => (onOpen ? onOpen(en.id) : startEdit(en))} style={{ padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 5 }}><Pencil size={13} /> Edit</button>
          {companyWide && can('owner') && <button onClick={() => remove(en)} title="Delete" style={{ background: 'none', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer', color: 'hsl(var(--color-red))', display: 'flex', padding: 7 }}><Trash2 size={13} /></button>}
        </div>
        );
      })}
      {companyWide && <div style={{ padding: '14px 4px', display: 'flex', justifyContent: 'flex-end' }}>
        <button className="primary-btn" onClick={startNew} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Plus size={14} /> Add Company</button>
      </div>}
    </div>
  );
}
