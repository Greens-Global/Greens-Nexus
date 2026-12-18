import { useCallback, useEffect, useMemo, useState } from 'react';
import { Building2, Check, Download, FileText, Search, ShieldCheck, X } from 'lucide-react';
import { api } from '../../api';
import AsyncSection, { SkeletonBlocks } from '../AsyncState';
import { useRole } from '../../contexts/RoleContext';
import { useNameResolver } from '../../lib/useNameResolver';
import { usePhotoMap } from '../../lib/peoplePhotos';
import { formatDateTime } from '../../lib/datetime';
import { BarSearchSlot, control, entityOptions } from './reportControls';
import { PersonSelect } from '../../tasks/components';
import { WarnMark } from './warnMark';
import { EdgeTable } from './columnEdges';

// Accounting -> Access (Neil, Sep 25): "even the accounting team should only
// have access to certain items ... different people at different levels on
// different entities." Family and personal entities are in the same ledger as
// the companies; this is where the person who runs accounting decides who
// reads which.
//
// Everyone holding the Accounting grant is listed. "All Entities" is the
// default; limiting a person to a set of entities takes effect on their next
// click - reports, search, drill-downs and journal entries all stop at that
// set, the consolidated dashboard tabs close for them, and so does the
// accounting app (it has no entity limits of its own).
//
// Sep 30 (Charmi, call of 09/29): "Select All" in the entity picker, then
// untick the few that do not apply; and a Last Opened column - when each
// person last opened Accounting, and how many times.
//
// Sep 30 (Visesh): "Bring From Intacct" reads who may see which entities in
// Intacct itself, matches the Intacct users to Nexus people by email, shows
// the two side by side, and sets the ticked people's Nexus limits to match.
//
// Oct 7 (Charmi, item 41: "Access need to include access for PFS"): owners
// see a PFS column - None / Viewer / Editor per person - that writes the
// PFS module grant (routers/pfs_access.py); an owner reads "Owner" and cannot
// be changed; a grant from another group is shown as a note. People with PFS
// access but no Accounting access are listed under the table, and anyone on
// Nexus People can be added there. Every change is audited server side.
//
// Oct 14 (Neil): administrators and owners are listed too (always every
// entity, not changeable here); a person's entities show five chips and a
// "+N" that opens the rest; every name has its photo; and PFS access is
// WHICH PFS a person sees ("All PFS" or the ones picked) plus Viewer / Editor.

const LEVELS = { viewer: 'Viewer', editor: 'Editor', full: 'Full', owner: 'Owner', administrator: 'Administrator' };
const PFS_LEVELS = [['none', 'None'], ['viewer', 'Viewer'], ['editor', 'Editor']];
const CHIP_LIMIT = 5;
// Same members, any order (the popups' unsaved-change check).
const sameSet = (set, list) => set.size === list.length && list.every((x) => set.has(x));

// A face beside every name: the Nexus People photo, initials without one.
function Face({ email, name, size = 26 }) {
  const photos = usePhotoMap();
  const src = email ? photos[email.toLowerCase()] : '';
  if (src) return <img src={src} alt="" style={{ width: size, height: size, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />;
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  const initials = parts.length ? (parts[0][0] + (parts[1]?.[0] || '')).toUpperCase() : '?';
  return (
    <span aria-hidden="true" style={{ width: size, height: size, borderRadius: '50%', flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: Math.max(11, Math.round(size * 0.38)), fontWeight: 700, background: 'var(--wk-brand-tint, #e8ecfd)', color: 'var(--wk-brand-ink, #2b45e1)' }}>
      {initials}
    </span>
  );
}

function Person({ email, name, note }) {
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <Face email={email} name={name} />
      <span style={{ minWidth: 0 }}>
        <span className="acct-person-name" style={{ fontWeight: 600, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</span>
        {note && <span style={{ display: 'block', fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}>{note}</span>}
      </span>
    </span>
  );
}

const chip = { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 8px', borderRadius: 999, fontSize: 12, border: '1px solid var(--wk-brand, #2b45e1)', background: 'var(--wk-brand-tint, #e8ecfd)', color: 'var(--wk-brand-ink, #2b45e1)', whiteSpace: 'nowrap' };

// Five entity chips, then "+N" that opens the rest (and "Show Less" closes them).
function EntityChips({ codes, names }) {
  const [open, setOpen] = useState(false);
  const shown = open ? codes : codes.slice(0, CHIP_LIMIT);
  const more = codes.length - CHIP_LIMIT;
  const toggle = { ...chip, cursor: 'pointer', font: 'inherit', fontSize: 12, fontWeight: 700, background: 'var(--bg-card)' };
  return (
    <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
      {shown.map((c) => <span key={c} title={c} style={chip}><Building2 size={11} /> {names.get(c) || c}</span>)}
      {more > 0 && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={toggle}
          title={open ? 'Show fewer entities' : codes.slice(CHIP_LIMIT).map((c) => names.get(c) || c).join(', ')}>
          {open ? 'Show Less' : `+${more}`}
        </button>
      )}
    </span>
  );
}

export default function AccessTab() {
  const { myEmail, myRole } = useRole();
  const owner = myRole === 'owner';
  const [pfs, setPfs] = useState(null);            // owners: everyone's PFS access, by email
  const [pfsFiles, setPfsFiles] = useState([]);    // owners: every PFS file, for "which PFS"
  const [pfsLoadError, setPfsLoadError] = useState('');
  const [pfsExtra, setPfsExtra] = useState([]);    // people added to the PFS-only list on this visit
  const [pickingFiles, setPickingFiles] = useState(null);   // { email, name, row }
  const nameOf = useNameResolver();
  const [people, setPeople] = useState(null);
  const [entities, setEntities] = useState([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);   // { email, entities }
  const [importing, setImporting] = useState(false);
  const [q, setQ] = useState('');

  const load = useCallback(() => api.getAccountingAccess()
    .then((d) => { setPeople(d?.people || []); setError(''); })
    .catch((e) => { setPeople((p) => p || []); setError(e?.message || 'Could not load who has access.'); }), []);
  useEffect(() => {
    load();
    api.getAccountingLocations().then((d) => setEntities(d?.entities || [])).catch(() => setEntities([]));
  }, [load]);
  // A failed read says so (with Retry) instead of the PFS column and section quietly vanishing.
  const loadPfs = useCallback((alive = { current: true }) => api.getPfsAccessPeople()
      .then((d) => { if (alive.current) { setPfsLoadError(''); setPfs(new Map((d?.people || []).map((p) => [p.email, p]))); setPfsFiles(d?.files || []); } })
      .catch((e) => { if (alive.current) { setPfs(null); setPfsLoadError(e?.message || 'Could not load who has PFS access.'); } }), []);
  useEffect(() => {
    if (!owner) return undefined;
    const alive = { current: true };
    loadPfs(alive);
    return () => { alive.current = false; };
  }, [owner, loadPfs]);
  // A refusal is shown on the row that asked (PfsLevel) or in the file picker.
  const setPfsLevel = (email, level, files) => (files ? api.setPfsAccessLevel(email, level, files) : api.setPfsAccessLevel(email, level))
    .then((row) => setPfs((m) => { const n = new Map(m); n.set(email, { ...(m.get(email) || {}), ...row }); return n; }));
  const pickFiles = (row, email, name) => setPickingFiles({ email, name, row });
  // PFS access for people outside the Accounting list.
  const listed = useMemo(() => new Set((people || []).map((p) => p.email)), [people]);
  const pfsOnly = useMemo(() => (pfs ? [...pfs.values()].filter((p) => !listed.has(p.email) && (p.level !== 'none' || pfsExtra.includes(p.email))) : [])
    .map((p) => ({ ...p, name: p.name || nameOf(p.email) || p.email })).sort((a, b) => a.name.localeCompare(b.name, 'en-US')), [pfs, listed, pfsExtra, nameOf]);
  const pfsCandidates = useMemo(() => (pfs ? [...pfs.values()].filter((p) => !listed.has(p.email) && p.level === 'none' && !pfsExtra.includes(p.email)) : [])
    .map((p) => ({ ...p, name: p.name || nameOf(p.email) || p.email })).sort((a, b) => a.name.localeCompare(b.name, 'en-US')), [pfs, listed, pfsExtra, nameOf]);

  const names = useMemo(() => new Map(entities.map((e) => [e.code, e.name || e.code])), [entities]);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const list = (people || []).map((p) => ({ ...p, entities: p.entities || [], name: nameOf(p.email) || p.email }));
    list.sort((a, b) => a.name.localeCompare(b.name, 'en-US'));
    return s ? list.filter((p) => p.name.toLowerCase().includes(s) || p.entities.some((c) => c.toLowerCase().includes(s) || (names.get(c) || '').toLowerCase().includes(s))) : list;
  }, [people, q, nameOf, names]);
  const limited = (people || []).filter((p) => !p.admin && (p.entities || []).length).length;
  const admins = (people || []).filter((p) => p.admin).length;

  const card = { backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12, boxShadow: 'var(--shadow-sm)' };
  const cell = { verticalAlign: 'middle' };

  return (
    <AsyncSection loading={people === null} skeleton={<SkeletonBlocks count={3} height={70} />}>
      <div style={{ ...card, padding: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
          <div style={{ minWidth: 0, flex: '1 1 320px' }}>
            <h3 style={{ fontSize: 15, margin: 0 }}>Who Can Read Which Entities</h3>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
              {(people || []).length} {(people || []).length === 1 ? 'person has' : 'people have'} Accounting access{admins ? ` (${admins} by their administrator or owner role)` : ''} - {limited ? `${limited} limited to certain entities` : 'nobody is limited yet'}. Administrators and owners always see every entity.
            </div>
          </div>
          <div style={{ position: 'relative', width: 260, maxWidth: '100%' }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--text-muted)' }} />
            <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a person or an entity" aria-label="Search a person or an entity" style={{ ...control, width: '100%', paddingLeft: 28 }} />
          </div>
          <button type="button" className="secondary-btn" onClick={() => setImporting(true)} title="Read who may see which entities in Intacct and set the same limits here"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '4px 10px' }}>
            <Download size={13} /> Bring From Intacct
          </button>
          {/* The ledger search docks at the end of this row (12/09/2026), not on a row of its own. */}
          <BarSearchSlot />
        </div>
        {error && <div style={{ border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13, marginBottom: 10 }}>{error}</div>}

        <div className="acct-lines-wrap">
          <EdgeTable edges="access-tab-1" className="acct-lines" style={{ width: '100%', tableLayout: 'fixed', minWidth: pfs ? 900 : 720 }}>
            <colgroup>
              <col style={{ width: 230 }} />
              <col style={{ width: 120 }} />
              <col />
              {pfs && <col style={{ width: 170 }} />}
              <col style={{ width: 170 }} />
              <col style={{ width: 92 }} />
            </colgroup>
            <thead>
              <tr><th scope="col">Person</th><th scope="col">Accounting Level</th><th scope="col">Entities</th>{pfs && <th scope="col">PFS</th>}<th scope="col">Last Opened</th><th scope="col" aria-label="Change" /></tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.email}>
                  <td style={cell}><Person email={p.email} name={p.name} note={!p.hasGrant ? 'No longer has Accounting access' : ''} /></td>
                  <td style={cell}>{LEVELS[p.level] || '-'}</td>
                  <td style={{ ...cell, whiteSpace: 'normal' }}>
                    {p.admin
                      ? <span style={{ color: 'var(--text-secondary)' }} title="Administrators and owners are never limited to entities">All Entities <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>· {LEVELS[p.admin] || 'Administrator'}</span></span>
                      : p.entities.length === 0 ? <span style={{ color: 'var(--text-secondary)' }}>All Entities</span> : <EntityChips codes={p.entities} names={names} />}
                  </td>
                  {pfs && <td style={cell}><PfsLevel row={pfs.get(p.email)} email={p.email} name={p.name} files={pfsFiles} onSet={setPfsLevel} onPickFiles={pickFiles} /></td>}
                  <td style={{ ...cell, color: p.lastOpened ? undefined : 'var(--text-muted)', whiteSpace: 'normal' }} title={p.opens ? `${p.opens.toLocaleString('en-US')} ${p.opens === 1 ? 'visit' : 'visits'}` : undefined}>
                    {p.lastOpened ? `${formatDateTime(p.lastOpened)}${p.opens > 1 ? ` · ${p.opens.toLocaleString('en-US')} visits` : ''}` : 'Not Yet'}
                  </td>
                  <td style={{ ...cell, textAlign: 'right' }}>
                    {p.admin
                      ? <span style={{ fontSize: 12, color: 'var(--text-muted)' }} title="Administrators and owners always see every entity">Always All</span>
                      : p.email === (myEmail || '').toLowerCase()
                        ? <span style={{ fontSize: 12, color: 'var(--text-muted)' }} title="Someone else has to change your own access">You</span>
                        : <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '3px 10px' }} onClick={() => setEditing({ email: p.email, name: p.name, entities: p.entities })}>Change</button>}
                  </td>
                </tr>
              ))}
              {!shown.length && (
                <tr><td colSpan={pfs ? 6 : 5} style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '20px 10px', whiteSpace: 'normal' }}>
                  {(people || []).length ? 'Nobody matches that search.' : 'Nobody holds the Accounting grant yet. Grant it in Settings, then set entity limits here.'}
                </td></tr>
              )}
            </tbody>
          </EdgeTable>
        </div>
        {owner && pfsLoadError && <div style={{ marginTop: 10 }}><AsyncSection error errorMessage={`PFS access: ${pfsLoadError}`} onRetry={() => loadPfs()} /></div>}
        {pfs && (
          <section aria-label="PFS Access Without Accounting" style={{ marginTop: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
              <div style={{ flex: '1 1 300px', minWidth: 0 }}>
                <h4 style={{ fontSize: 14, margin: 0 }}>PFS Access Without Accounting</h4>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>Personal financial statements open only for owners and the people given PFS access, and only the PFS picked for them. A borrower does not see their own file without it.</div>
              </div>
              <div style={{ width: 280, maxWidth: '100%' }}>
                <PersonSelect addButton value={null} onChange={(v) => { if (v) setPfsExtra((x) => [...x, v]); }} ariaLabel="Give PFS Access to a Person"
                  placeholder="Give PFS Access to a Person..." people={pfsCandidates.map((p) => ({ email: p.email, name: p.name }))}
                  style={{ ...control, borderRadius: '8px 0 0 8px', fontWeight: 400 }} />
              </div>
            </div>
            {pfsOnly.length > 0 ? (
              <div className="acct-lines-wrap">
                <EdgeTable edges="access-tab-2" className="acct-lines" style={{ width: '100%', tableLayout: 'fixed', minWidth: 420 }}>
                  <colgroup><col style={{ width: 230 }} /><col /></colgroup>
                  <thead><tr><th scope="col">Person</th><th scope="col">PFS</th></tr></thead>
                  <tbody>
                    {pfsOnly.map((p) => (
                      <tr key={p.email}>
                        <td style={cell}><Person email={p.email} name={p.name} /></td>
                        <td style={cell}><PfsLevel row={p} email={p.email} name={p.name} files={pfsFiles} onSet={setPfsLevel} onPickFiles={pickFiles} /></td>
                      </tr>
                    ))}
                  </tbody>
                </EdgeTable>
              </div>
            ) : <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nobody outside the list above has PFS access.</div>}
          </section>
        )}
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-muted)', display: 'flex', gap: 6, alignItems: 'flex-start' }}>
          <ShieldCheck size={13} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>A limit covers an entity and everything under it. A limited person works in Reports, Packages and MRI only: the dashboard tabs and the accounting app show consolidated figures, so they close. Every change is written to the audit log. Last Opened is when the person last opened any Accounting tab.</span>
        </div>
      </div>
      {editing && <EntityLimit person={editing} entities={entities} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {importing && <IntacctImport names={names} onClose={() => setImporting(false)} onApplied={() => { setImporting(false); load(); }} />}
      {pickingFiles && (
        <PfsFilePicker person={pickingFiles} files={pfsFiles} onClose={() => setPickingFiles(null)}
          onSave={(picked) => setPfsLevel(pickingFiles.email, (pickingFiles.row?.managedLevel) || 'none', picked).then(() => setPickingFiles(null))} />
      )}
    </AsyncSection>
  );
}

// One person's PFS access (owners only): None / Viewer / Editor, and WHICH
// PFS (Neil, 10/14) - "All PFS" or the ones picked. "Owner" for an owner
// (always every PFS, never changed here); a grant from another group is
// shown as a note - it stays until that group changes, and the PFS picked
// here still limit it.
function PfsLevel({ row, email, name, files, onSet, onPickFiles }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState(null);     // { ok, text } - the save's answer, on this row
  const change = (level) => {
    setBusy(true); setSaid(null);
    Promise.resolve(onSet(email, level))
      .then(() => { setSaid({ ok: true, text: 'Saved' }); setTimeout(() => setSaid((x) => (x?.ok ? null : x)), 2500); })
      .catch((e) => setSaid({ ok: false, text: e?.message || 'Could not change the PFS access.' }))
      .finally(() => setBusy(false));
  };
  const r = row || { email, level: 'none', managedLevel: 'none', otherGroups: [], files: [], canChange: true };
  if (r.isOwner || r.level === 'owner') return <span style={{ fontWeight: 600 }}>Owner <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}>· All PFS</span></span>;
  const other = (r.otherGroups || []).filter((g) => g.level && g.level !== 'none');
  const picked = r.files || [];
  const hasAccess = (r.managedLevel && r.managedLevel !== 'none') || other.length > 0;
  return (
    <div style={{ display: 'grid', gap: 3 }}>
      <select value={r.managedLevel || 'none'} disabled={busy || r.canChange === false} aria-label={`PFS access for ${name}`}
        onChange={(e) => change(e.target.value)}
        style={{ ...control, height: 26, fontSize: 12, width: 130 }}>
        {PFS_LEVELS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
      </select>
      {hasAccess && (
        <button type="button" onClick={() => onPickFiles(r, email, name)} disabled={r.canChange === false} aria-label={`Which PFS ${name} can see`}
          title={picked.length ? picked.map((id) => files.find((f) => f.id === id)?.name || id).join(', ') : 'Every PFS'}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, width: 130, border: '1px solid var(--border-color)', borderRadius: 6, background: 'var(--bg-card)', padding: '2px 8px', font: 'inherit', fontSize: 12, fontWeight: 600, color: picked.length ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-secondary)', cursor: 'pointer' }}>
          <FileText size={11} /> {picked.length ? `${picked.length} of ${files.length || picked.length} PFS` : 'All PFS'}
        </button>
      )}
      {said && (said.ok
        ? <span role="status" style={{ fontSize: 11, color: 'var(--ok-fg, #15803d)', display: 'inline-flex', alignItems: 'center', gap: 3 }}><Check size={11} aria-hidden="true" />{said.text}</span>
        : <span role="alert" style={{ fontSize: 11, color: 'var(--bad-fg, #dc2626)', whiteSpace: 'normal' }}>{said.text}</span>)}
      {other.length > 0 && (
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
          Also {other.map((g) => `${LEVELS[g.level] || g.level} through ${g.name}`).join(', ')}
        </span>
      )}
    </div>
  );
}

// Which PFS a person sees (Neil, 10/14: "WHICH PFS they can see, not all or
// none"): every PFS, or only the ones ticked. The server enforces it on the
// list and on every route of a file (routers/pfs_access.py).
function PfsFilePicker({ person, files, onClose, onSave }) {
  const start = person.row?.files || [];
  const [mode, setMode] = useState(start.length ? 'some' : 'all');
  const [picked, setPicked] = useState(() => new Set(start));
  const dirty = (mode === 'all') !== !start.length || (mode === 'some' && !sameSet(picked, start));
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? files.filter((f) => (f.name || '').toLowerCase().includes(s)) : files;
  }, [files, q]);
  const toggle = (id) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const save = () => {
    if (busy || (mode === 'some' && !picked.size)) return;
    setBusy(true);
    setError('');
    Promise.resolve(onSave(mode === 'all' ? [] : [...picked]))
      .catch((e) => { setError(e?.message || 'Could not save.'); setBusy(false); });
  };
  const choice = (on) => ({ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '9px 12px', borderRadius: 10, cursor: 'pointer', border: `1px solid ${on ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)'}`, background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'var(--bg-card)' });
  return (
    <div className="modal-overlay" onClick={onClose} role="presentation" data-nx-dirty={dirty ? '1' : undefined}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label={`Which PFS ${person.name} can see`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <Face email={person.email} name={person.name} size={32} />
            <div style={{ minWidth: 0 }}>
              <h3 style={{ margin: 0 }}>Which PFS {person.name} Can See</h3>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>Viewer or Editor stays as set in the PFS column; this picks the files.</div>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '14px 24px 6px', display: 'grid', gap: 8 }}>
          <label style={choice(mode === 'all')}>
            <input type="radio" name="pfs-files" checked={mode === 'all'} onChange={() => setMode('all')} style={{ marginTop: 3 }} />
            <span><strong style={{ fontSize: 14 }}>All PFS</strong><br /><span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Every personal financial statement, including ones added later.</span></span>
          </label>
          <label style={choice(mode === 'some')}>
            <input type="radio" name="pfs-files" checked={mode === 'some'} onChange={() => setMode('some')} style={{ marginTop: 3 }} />
            <span><strong style={{ fontSize: 14 }}>Only the PFS Picked Below</strong><br /><span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>The others do not show in their list and do not open. A PFS they create is added for them.</span></span>
          </label>
          {mode === 'some' && (
            <div>
              <div style={{ position: 'relative' }}>
                <Search size={12} style={{ position: 'absolute', left: 8, top: 9, color: 'var(--text-muted)' }} />
                <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a PFS by name" aria-label="Search a PFS by name" style={{ ...control, width: '100%', paddingLeft: 26 }} />
              </div>
              <div role="listbox" aria-multiselectable="true" aria-label="PFS" style={{ maxHeight: 'min(420px, calc(100vh - 420px))', overflowY: 'auto', marginTop: 6, border: '1px solid var(--border-color)', borderRadius: 8, padding: 4, display: 'grid', gap: 1 }}>
                {shown.map((f) => {
                  const on = picked.has(f.id);
                  return (
                    <button key={f.id} type="button" role="option" aria-selected={on} onClick={() => toggle(f.id)}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 'none', borderRadius: 6, background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'none', padding: '5px 8px', font: 'inherit', fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer' }}>
                      <span style={{ width: 14, display: 'inline-flex', color: 'var(--wk-brand-ink, #2b45e1)' }}>{on ? <Check size={14} /> : null}</span>
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                      {f.archived && <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>Archived</span>}
                    </button>
                  );
                })}
                {!shown.length && <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: 8 }}>{files.length ? 'No PFS matches.' : 'There are no PFS yet.'}</div>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{picked.size} picked.</div>
            </div>
          )}
          {error && <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="primary-btn" onClick={save} disabled={busy || (mode === 'some' && !picked.size)}>{busy ? 'Saving...' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
}

// Entity access as Intacct has it, beside what Nexus has. Tick who to bring
// over; Apply sets their Nexus limit to the Intacct list.
function IntacctImport({ names, onClose, onApplied }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  useEffect(() => {
    let alive = true;
    api.getAccountingAccessFromIntacct()
      .then((d) => { if (!alive) return; setData(d); setPicked(new Set((d?.people || []).filter((p) => p.matched && p.differs && !p.unknown).map((p) => p.email))); })
      .catch((e) => { if (alive) { setData({ people: [], notes: [] }); setError(e?.message || 'Could not read Intacct.'); } });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const people = data?.people || [];
  // A restricted Intacct user whose entity list could not be read is shown,
  // never ticked: applying would turn "restricted" into "every entity".
  const matched = people.filter((p) => p.matched && !p.unknown);
  const toggle = (email) => setPicked((s) => { const n = new Set(s); if (n.has(email)) n.delete(email); else n.add(email); return n; });
  const list = (codes) => (codes.length ? codes.map((c) => names.get(c) ? `${names.get(c)} (${c})` : c).join(', ') : 'All Entities');
  const apply = () => {
    if (!picked.size || busy) return;
    setBusy(true);
    setError('');
    api.applyAccountingAccessFromIntacct([...picked])
      .then((r) => { setResult(r); setTimeout(onApplied, 1200); })
      .catch((e) => { setError(e?.message || 'Could not apply.'); setBusy(false); });
  };
  return (
    <div className="modal-overlay" onClick={onClose} role="presentation">
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label="Entity access from Intacct" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '96vw', width: 'max(72vw, min(1100px, 96vw))' }}>
        <div className="modal-header" style={{ padding: '12px 18px 10px' }}>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0 }}>Entity Access From Intacct</h3>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              Who may see which entities in Intacct, matched to Nexus people by email. Tick who to bring over; Apply sets their Nexus limit to the Intacct list. An unrestricted Intacct user gets every entity here too.
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '6px 18px 10px', display: 'grid', gap: 8 }}>
          {error && <div style={{ border: '1px solid var(--bad-fg, #dc2626)', color: 'var(--bad-fg, #dc2626)', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>{error}</div>}
          {(data?.notes || []).map((n) => <div key={n} style={{ fontSize: 13, color: 'var(--warn-fg)' }}><WarnMark />{n}</div>)}
          {!data && !error && <SkeletonBlocks count={4} />}
          {data && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13, color: 'var(--text-secondary)' }}>
                <span>{people.length} Intacct {people.length === 1 ? 'user' : 'users'} · {matched.length} matched to Nexus people · {picked.size} ticked</span>
                {matched.length > 0 && (
                  <button type="button" onClick={() => setPicked(picked.size === matched.length ? new Set() : new Set(matched.map((p) => p.email)))}
                    style={{ border: 'none', background: 'none', font: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer', padding: 0 }}>
                    {picked.size === matched.length ? 'Clear All' : 'Select All Matched'}
                  </button>
                )}
              </div>
              <div className="acct-lines-wrap" style={{ maxHeight: 'calc(92vh - 240px)' }}>
                <EdgeTable edges="access-tab-3" className="acct-lines" style={{ width: '100%', tableLayout: 'auto' }}>
                  <thead>
                    <tr><th scope="col" aria-label="Pick" style={{ width: 30 }} /><th scope="col">Intacct User</th><th scope="col">Nexus Person</th><th scope="col">In Intacct</th><th scope="col">In Nexus Now</th></tr>
                  </thead>
                  <tbody>
                    {people.map((p) => (
                      <tr key={`${p.login}-${p.email}`} style={{ opacity: p.matched ? 1 : 0.6 }}>
                        <td>{p.matched && !p.unknown ? <input type="checkbox" aria-label={`Bring ${p.name || p.intacctName}`} checked={picked.has(p.email)} onChange={() => toggle(p.email)} /> : null}</td>
                        <td title={p.email || undefined}>{p.intacctName || p.login}{p.login && p.intacctName ? <span className="acct-code" style={{ marginLeft: 8 }}>{p.login}</span> : null}{p.status && !/active/i.test(p.status) ? <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-muted)' }}>{p.status}</span> : null}</td>
                        <td>{p.matched ? <>{p.name}{!p.hasGrant && <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}> · no Accounting access yet</span>}</> : <span style={{ color: 'var(--text-muted)' }}>{p.email ? 'Not in Nexus People' : 'No email in Intacct'}</span>}</td>
                        <td style={{ whiteSpace: 'normal', fontWeight: p.differs ? 600 : 400 }}>
                          {p.unknown
                            ? <span style={{ color: 'var(--bad-fg, #dc2626)', fontWeight: 600 }} title="Intacct says this user is restricted, but the connection's login may not read which entities. Grant it the User Restrictions permission in Intacct and open this again.">Restricted - entities not readable</span>
                            : list(p.entities)}
                          {p.departments?.length ? <span style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)' }}>Departments in Intacct: {p.departments.join(', ')} (not carried over)</span> : null}
                        </td>
                        <td style={{ whiteSpace: 'normal', color: p.matched ? undefined : 'var(--text-muted)' }}>{p.matched ? list(p.current) : '-'}{p.matched && !p.differs ? <span style={{ marginLeft: 6, fontSize: 12, color: 'var(--ok-fg, #15803d)' }}>Same</span> : null}</td>
                      </tr>
                    ))}
                    {!people.length && <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '18px 10px' }}>Intacct returned no users.</td></tr>}
                  </tbody>
                </EdgeTable>
              </div>
            </>
          )}
          {result && <div role="status" style={{ fontSize: 13, color: 'var(--ok-fg, #15803d)' }}>{result.applied.length} {result.applied.length === 1 ? 'person' : 'people'} now limited as Intacct has them.</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="primary-btn" onClick={apply} disabled={!picked.size || busy || !!result}>{busy ? 'Applying...' : `Apply to ${picked.size || ''} ${picked.size === 1 ? 'Person' : 'People'}`.replace('  ', ' ')}</button>
        </div>
      </div>
    </div>
  );
}

function EntityLimit({ person, entities, onClose, onSaved }) {
  const [mode, setMode] = useState(person.entities.length ? 'some' : 'all');
  const [picked, setPicked] = useState(() => new Set(person.entities));
  const dirty = (mode === 'all') !== !person.entities.length || (mode === 'some' && !sameSet(picked, person.entities));
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showHistorical, setShowHistorical] = useState(false);
  const options = useMemo(() => entityOptions(entities, { showHistorical, keep: [...picked] }), [entities, showHistorical, picked]);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? options.filter((o) => o.code.toLowerCase().includes(s) || (o.name || '').toLowerCase().includes(s)) : options;
  }, [options, q]);
  // Select All ticks every entity on the list (what a search narrowed it to, when one is typed).
  const allShown = shown.length > 0 && shown.every((o) => picked.has(o.code));
  const selectAll = () => setPicked((p) => { const n = new Set(p); if (allShown) shown.forEach((o) => n.delete(o.code)); else shown.forEach((o) => n.add(o.code)); return n; });
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const toggle = (code) => setPicked((p) => { const n = new Set(p); if (n.has(code)) n.delete(code); else n.add(code); return n; });
  const save = () => {
    if (busy || (mode === 'some' && !picked.size)) return;
    setBusy(true);
    setError('');
    api.setAccountingAccess(person.email, mode === 'all' ? [] : [...picked])
      .then(onSaved)
      .catch((e) => { setError(e?.message || 'Could not save.'); setBusy(false); });
  };
  const choice = (on) => ({ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '9px 12px', borderRadius: 10, cursor: 'pointer', border: `1px solid ${on ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)'}`, background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'var(--bg-card)' });
  return (
    <div className="modal-overlay" onClick={onClose} role="presentation" data-nx-dirty={dirty ? '1' : undefined}>
      <div className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label={`Entities ${person.name} can read`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>Entities {person.name} Can Read</h3>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>Applies to reports, search, drill-downs and journal entries.</div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '14px 24px 6px', display: 'grid', gap: 8 }}>
          <label style={choice(mode === 'all')}>
            <input type="radio" name="acct-limit" checked={mode === 'all'} onChange={() => setMode('all')} style={{ marginTop: 3 }} />
            <span><strong style={{ fontSize: 14 }}>All Entities</strong><br /><span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Everything on the ledger, the dashboard tabs and the accounting app.</span></span>
          </label>
          <label style={choice(mode === 'some')}>
            <input type="radio" name="acct-limit" checked={mode === 'some'} onChange={() => setMode('some')} style={{ marginTop: 3 }} />
            <span><strong style={{ fontSize: 14 }}>Only the Entities Picked Below</strong><br /><span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Reports, Packages and MRI only. The dashboard tabs and the accounting app close for this person.</span></span>
          </label>
          {mode === 'some' && (
            <div>
              <div style={{ position: 'relative' }}>
                <Search size={12} style={{ position: 'absolute', left: 8, top: 9, color: 'var(--text-muted)' }} />
                <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search entity by name or code" aria-label="Search entity by name or code" autoFocus style={{ ...control, width: '100%', paddingLeft: 26 }} />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginTop: 6 }}>
                <button type="button" onClick={selectAll} style={{ border: 'none', background: 'none', font: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer', padding: 0 }}>
                  {allShown ? 'Clear All' : q.trim() ? 'Select All Shown' : 'Select All'}
                </button>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                  <input type="checkbox" checked={showHistorical} onChange={(e) => setShowHistorical(e.target.checked)} /> Show historical (H) entities
                </label>
              </div>
              <div role="listbox" aria-multiselectable="true" aria-label="Entities" style={{ maxHeight: 'min(520px, calc(100vh - 420px))', overflowY: 'auto', marginTop: 6, border: '1px solid var(--border-color)', borderRadius: 8, padding: 4, display: 'grid', gap: 1 }}>
                {shown.map((o) => {
                  const on = picked.has(o.code);
                  return (
                    <button key={o.code} type="button" role="option" aria-selected={on} onClick={() => toggle(o.code)}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 'none', borderRadius: 6, background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'none', padding: '5px 8px', font: 'inherit', fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer' }}>
                      <span style={{ width: 14, display: 'inline-flex', color: 'var(--wk-brand-ink, #2b45e1)' }}>{on ? <Check size={14} /> : null}</span>
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingLeft: o.depth ? 14 : 0 }}>{o.name || o.code}</span>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{o.code}</span>
                    </button>
                  );
                })}
                {!shown.length && <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: 8 }}>No entity matches.</div>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{picked.size} picked. Picking an entity includes everything under it.</div>
            </div>
          )}
          {error && <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="primary-btn" onClick={save} disabled={busy || (mode === 'some' && !picked.size)}>{busy ? 'Saving...' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
}
