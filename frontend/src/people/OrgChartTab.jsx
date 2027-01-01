/* eslint-disable react-hooks/refs -- the org-chart canvas reads container/zoom refs during render for pan-zoom fit-to-view; safe intentional reads the React-Compiler rule flags */
// People > Organizational Chart.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useRef } from 'react';
import PersonActions from '../components/PersonActions';
import { Search, X, Network, ChevronRight, ChevronDown, ChevronUp, ExternalLink } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { useRole } from '../contexts/RoleContext';
import TierMark from '../components/TierMark';
import OrgChartCanvas, { ReportsPill } from '../components/orgchart/OrgChartCanvas';
import { isTop, divisionColor as divColorFor, countBelow } from '../components/orgchart/tree';
import { PersonSelect, Modal } from '../tasks/components';
import { INACTIVE_STATUSES } from './lib';
import FilterSelect from '../components/filters/FilterSelect';
import { foldText, fullName, isExternalPerson, useIsMobile } from './recordBits';
import { Avatar } from './recordUi';
// Rows for the Tasks people picker (PersonSelect) from employee records: name
// and photo, keyed by the lowercased work email - for a field that saves the
// email.
const pickRows = (list) => {
  const seen = new Set();
  return list.filter(e => {
    const em = (e.workEmail || '').toLowerCase();
    if (!em || seen.has(em)) return false;
    seen.add(em);
    return true;
  }).map(e => ({ email: e.workEmail.toLowerCase(), name: fullName(e), external: isExternalPerson(e) }));
};

// ── Org chart (Phase 5) - top-down node chart on a pan/zoom canvas ────────────
// The canvas (layout, connectors, pan, zoom, fit, focus) is the shared
// components/orgchart/OrgChartCanvas, which the Contact Directory's read-only
// Org Chart lens draws with too. This tab adds what only HR may do: drag a
// card to change who someone reports to, and the side panel that edits the
// reporting line, title, department and division head tag.
// Functional divisions colour the chart: a person's division is their own
// head-tag if set, else inherited from the nearest tagged manager above them.
// The palette lives with the canvas so both charts colour a division alike.

// A single node card: fixed width, the photo, and the four lines Neil set
// (Oct 14 2026) - name, role, department, company - each on its own line so
// every card reads the same way. The reports count hangs off the bottom edge
// and doubles as the collapse toggle. data-orgcard lets the canvas tell a
// card press from a pan; data-email lets drop resolve the target across the
// zoom transform. Pass (Neil, 11/07/2026): house chrome only - radius 8, a
// hairline, no color bar (the division colors the connectors below its lead
// instead), a lead marked in words, an external marked in words. It is a
// keyboard stop (Enter / Space open the person), the person whose panel is
// open stays marked, and the x shows on hover or focus only.
function OrgNodeCard({ e, kids, total = 0, isCollapsed, onToggle, onSelect, dnd, entityName, highlight, current = false, selected = false, divName, divColor, isHead, dim, onUnlink = null, extTag = null }) {
  const ext = isExternalPerson(e);
  const email = (e.workEmail || '').toLowerCase();
  const isTarget = dnd.overKey === email && dnd.draggingId && dnd.draggingId !== e.id;
  const isDragging = dnd.draggingId === e.id;
  const company = (ext ? e.externalCompany : entityName(e.company)) || '';
  const line = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
  const ring = isTarget || selected ? 'hsl(var(--color-green))' : current ? 'hsl(var(--color-blue))' : null;
  return (
    <div data-orgcard="1" data-email={email} className="nx-orgcard" style={{ position: 'relative', paddingBottom: kids > 0 || extTag ? 11 : 0 }}>
      {/* x = take this person out of the reporting line (Visesh, Aug 11) - the
          direct alternative to dragging them into open space. Outside the
          overflow-hidden card so it can sit on the corner; shown on hover
          and on keyboard focus (style.css "Organizational Chart"). */}
      {onUnlink && !isDragging && (
        <button
          className="nx-orgcard-unlink"
          title="Remove from the reporting line"
          aria-label={`Remove ${fullName(e)} from the reporting line`}
          onPointerDown={ev => ev.stopPropagation()}
          onClick={ev => { ev.stopPropagation(); onUnlink(e); }}
          style={{ position: 'absolute', top: -7, right: -7, zIndex: 2, width: 22, height: 22, borderRadius: '50%',
            border: '1px solid var(--line)', background: 'var(--card)', color: 'var(--muted)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', padding: 0,
            boxShadow: 'var(--shadow-sm)' }}>
          <X size={11} />
        </button>
      )}
      <div
        data-orgtile="1"
        role="button" tabIndex={0}
        aria-label={`${fullName(e)}${e.jobTitle ? `, ${e.jobTitle}` : ''}${kids ? `, ${kids} direct report${kids === 1 ? '' : 's'}` : ''}`}
        aria-pressed={selected || undefined}
        onPointerDown={ev => dnd.onCardPointerDown(ev, e)}
        onKeyDown={ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelect(e); } }}
        style={{
          position: 'relative', width: 228, padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 11,
          background: isTarget ? 'hsla(var(--color-green),0.08)' : 'var(--card)',
          border: `1px ${ext ? 'dashed' : 'solid'} ${ring || (ext ? 'var(--border-hover)' : 'var(--line)')}`,   // dashed = from outside
          borderRadius: 8,
          boxShadow: ring ? `0 0 0 3px ${isTarget || selected ? 'hsla(var(--color-green),0.18)' : 'hsla(var(--color-blue),0.18)'}` : highlight ? '0 0 0 3px hsla(var(--color-blue),0.10)' : 'var(--shadow-sm)',
          cursor: dnd.canEdit === false ? 'pointer' : 'grab', opacity: dim ? 0.28 : isDragging ? 0.4 : 1, overflow: 'hidden',
          touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none',
          transition: 'border-color 0.12s, box-shadow 0.12s, opacity 0.15s',
        }}>
        <Avatar e={e} size={40} card={false} />
        <div style={{ flex: 1, minWidth: 0, lineHeight: 1.35 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span style={{ fontWeight: 600, fontSize: 13, color: 'var(--ink)', minWidth: 0, ...line }}>{fullName(e)}</span>
            <TierMark tier={e.tier} size={12} />
          </div>
          <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink)', opacity: e.jobTitle ? 0.82 : 0.4, ...line }}>
            {e.jobTitle || '-'}
            {isHead && divName && <span style={{ color: `hsl(${divColor})`, fontWeight: 600 }}> · {divName} Lead</span>}
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', ...line }}>
            {e.department || (ext ? '' : '-')}
            {ext && <span title={e.identityType === 'guest' ? 'Guest account (Microsoft 365 guest)' : 'External user (no Microsoft 365 login)'}>{e.department ? ' · External' : 'External'}</span>}
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', ...line }}>{company || '-'}</div>
        </div>
      </div>
      <ReportsPill count={kids} collapsed={isCollapsed} onToggle={() => onToggle(email)}
        title={total > kids ? `${kids} direct report${kids === 1 ? '' : 's'}, ${total} in all` : undefined} />
      {extTag}
    </div>
  );
}

// The person on the org chart (Neil, 11/03/2026): read only - who they
// report to, their title, department, company and division, their direct
// reports. Changes are made on their record (Open Record lands on the Job
// tab); dragging a card onto a manager on the chart still reassigns the
// reporting line right there. A sheet from the right (the shared Modal).
// Pass (11/07/2026): the sheet earns its width - the whole chain above them
// (each a step), the team in all, and Teams Message / Call.
function OrgSidePanel({ e, people, externals = [], entityName, inheritedDivision, myEmail = '', mobile = false, canMove = true, onClose, onSelect, onOpenRecord }) {
  const ext = isExternalPerson(e);
  const email = (e.workEmail || '').toLowerCase();
  const everyone = [...people, ...externals.filter(x => !people.includes(x))];   // told here whether or not the chart shows them
  const find = (em) => em ? everyone.find(p => (p.workEmail || '').toLowerCase() === em) : null;
  const chain = [];
  for (let cur = find((e.managerEmail || '').toLowerCase()), hops = 0; cur && hops < 20; hops++) {
    chain.push(cur);
    cur = find((cur.managerEmail || '').toLowerCase());
  }
  const reports = everyone.filter(p => (p.managerEmail || '').toLowerCase() === email && email);
  const kidsOf = (p) => everyone.filter(k => (k.managerEmail || '').toLowerCase() === (p.workEmail || '').toLowerCase() && p.workEmail);
  const inAll = reports.length ? countBelow(e, kidsOf) : 0;
  const division = (e.division || '').trim();
  const inherited = (inheritedDivision || '').trim();
  const company = ext ? (e.externalCompany || '') : (e.company ? entityName(e.company) : '');
  const row = (label, value) => (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, 180px) 1fr', gap: 12, padding: '10px 0', borderBottom: '1px solid var(--line)', fontSize: 13 }}>
      <span style={{ color: 'var(--muted)', fontWeight: 500, fontSize: 13 }}>{label}</span>
      <span style={{ color: value ? 'var(--ink)' : 'var(--muted)', minWidth: 0, overflowWrap: 'anywhere' }}>{value || '-'}</span>
    </div>
  );
  const step = (p) => (
    <button key={p.id} type="button" onClick={() => onSelect(p)}
      style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'var(--ink)', textDecoration: 'underline', textUnderlineOffset: 3, textDecorationColor: 'var(--line)' }}>
      {fullName(p)}
    </button>
  );
  return (
    <Modal title={fullName(e)} onClose={onClose} zIndex={4000}
      footer={<>
        <button className="secondary-btn" onClick={onClose}>Close</button>
        {onOpenRecord && (
          <button className="primary-btn" onClick={() => { onOpenRecord(e); onClose(); }} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <ExternalLink size={14} /> Open Record
          </button>
        )}
      </>}>
      <div style={{ fontFamily: 'Inter,sans-serif' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 8 }}>
          <Avatar e={e} size={52} card={false} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, color: 'var(--muted)' }}>
              {[e.jobTitle, e.department].filter(Boolean).join(' · ') || '-'}{ext ? ' · External' : ''}
            </div>
            {e.workEmail && <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>{e.workEmail}</div>}
          </div>
          <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
            <PersonActions email={e.workEmail} name={fullName(e)} external={ext} myEmail={myEmail} variant="pill" />
          </div>
        </div>
        {row('Reports To', chain.length
          ? <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 6px' }}>
              {chain.map((p, i) => <span key={p.id} style={{ display: 'inline-flex', gap: 6, alignItems: 'baseline' }}>{i > 0 && <span style={{ color: 'var(--muted)' }}>then</span>}{step(p)}</span>)}
            </span>
          : (e.managerEmail || 'No manager - top of a tree'))}
        {row('Job Title', e.jobTitle)}
        {row('Department', e.department)}
        {row('Company', company)}
        {row('Division', division ? `Lead of ${division}` : inherited ? `${inherited} (from their manager)` : '')}
        {reports.length > 0 && row('Team', `${reports.length} direct report${reports.length === 1 ? '' : 's'}${inAll > reports.length ? `, ${inAll} in all` : ''}`)}
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 10, lineHeight: 1.5 }}>
          Change any of these on their record.{mobile || !canMove ? '' : ' To move someone to a new manager, drag their card onto that manager on the chart.'}
        </div>

        {reports.length > 0 && (
          <>
            <div style={{ fontSize: 13, fontWeight: 600, margin: '18px 0 8px' }}>Direct Reports ({reports.length})</div>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {reports.map(p => (
                <button key={p.id} onClick={() => onSelect(p)}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 4px', border: 'none', borderBottom: '1px solid var(--line)', background: 'none', cursor: 'pointer', textAlign: 'left', fontFamily: 'Inter,sans-serif' }}>
                  <Avatar e={p} size={28} card={false} />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{fullName(p)}</span>
                    <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>{[p.jobTitle || p.department, isExternalPerson(p) && 'External'].filter(Boolean).join(' · ')}</span>
                  </span>
                  <ChevronRight size={13} style={{ color: 'var(--muted)' }} />
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

// The phone's chart (Neil, 11/07/2026): no canvas under 641px - the
// reporting line as an indented list, a tap opens the person, the chevron
// folds a team. Reports To is set on the record or by HR on a computer.
function OrgListRows({ nodes, depth = 0, childrenOf, collapsed, onToggle, onSelect, keyOf, selectedId, currentId = '', entityName, extTagOf = null }) {
  return nodes.map(n => {
    const kids = childrenOf(n);
    const key = keyOf(n);
    const open = kids.length > 0 && !collapsed.has(key);
    return (
      <div key={key}>
        <div data-email={(n.workEmail || '').toLowerCase()} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 8px 9px 0', paddingLeft: 8 + depth * 18, borderBottom: '1px solid var(--line)',
          background: selectedId === n.id ? 'hsla(var(--color-green),0.08)' : currentId === n.id ? 'hsla(var(--color-blue),0.08)' : 'transparent' }}>
          {kids.length > 0
            ? <button type="button" onClick={() => onToggle(key)} aria-label={open ? `Hide ${kids.length} reports` : `Show ${kids.length} reports`} aria-expanded={open}
                style={{ width: 28, height: 28, border: 'none', background: 'none', color: 'var(--muted)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, flex: 'none' }}>
                {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </button>
            : <span aria-hidden="true" style={{ width: 28, flex: 'none' }} />}
          <button type="button" onClick={() => onSelect(n)} style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0, border: 'none', background: 'none', padding: 0, cursor: 'pointer', textAlign: 'left', font: 'inherit' }}>
            <Avatar e={n} size={34} card={false} />
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', fontSize: 14, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fullName(n)}</span>
              <span style={{ display: 'block', fontSize: 13, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {[n.jobTitle, isExternalPerson(n) ? n.externalCompany : entityName(n.company)].filter(Boolean).join(' · ') || '-'}
              </span>
            </span>
            {kids.length > 0 && <span style={{ fontSize: 12, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{kids.length}</span>}
          </button>
          {extTagOf && extTagOf(n, true)}
        </div>
        {open && <OrgListRows nodes={kids} extTagOf={extTagOf} depth={depth + 1} childrenOf={childrenOf} collapsed={collapsed} onToggle={onToggle} onSelect={onSelect} keyOf={keyOf} selectedId={selectedId} currentId={currentId} entityName={entityName} />}
      </div>
    );
  });
}

// The people with no manager, beside the chart (Neil, 11/07/2026) - each
// with a Reports To picker, so nobody has to drag a card up a scrolling
// page. A row can still be dragged onto a manager on the chart.
//
// Only people with no "Reports to" at all are listed under No Manager. Someone
// whose manager is filtered out, hidden (External Users off) or no longer on
// the chart HAS a manager, so they sit under Manager Not Shown with no picker -
// the picker there invited HR to overwrite a real manager (11/16/2026).
function NoManagerDock({ people, hidden = [], rows, dnd, onSetManager, onSelect, selectedId, entityName, mobile = false, below = false, canEdit = true }) {
  const tile = (e, email) => (
    <div role="button" tabIndex={0} data-orgtile="1" aria-label={`${fullName(e)}${e.jobTitle ? `, ${e.jobTitle}` : ''}`}
      onPointerDown={mobile ? undefined : ev => dnd.onCardPointerDown(ev, e)} onClick={mobile ? () => onSelect(e) : undefined}
      onKeyDown={ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelect(e); } }}
      style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: mobile || !canEdit ? 'pointer' : 'grab', marginBottom: email ? 8 : 0, touchAction: 'none', userSelect: 'none',
        outline: selectedId === e.id ? '2px solid hsl(var(--color-green))' : 'none', outlineOffset: 4, borderRadius: 6, opacity: dnd.draggingId === e.id ? 0.4 : 1 }}>
      <Avatar e={e} size={34} card={false} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fullName(e)}</span>
        <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[e.jobTitle, entityName(e.company)].filter(Boolean).join(' · ') || '-'}</span>
      </span>
    </div>
  );
  return (
    <aside aria-label="No manager" style={{ width: below ? '100%' : 272, flex: 'none', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', padding: '12px 14px', alignSelf: below ? 'stretch' : 'flex-start', maxHeight: below ? 'none' : 'max(360px, calc(100vh - 240px))', overflowY: 'auto', boxSizing: 'border-box' }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>No Manager <span style={{ color: 'var(--muted)', fontWeight: 500 }}>{people.length}</span></div>
      {canEdit && <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2, marginBottom: 6, lineHeight: 1.4 }}>Pick who they report to{mobile ? '' : ', or drag them onto a manager'}.</div>}
      <div style={below ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', columnGap: 20 } : undefined}>
      {people.map(e => {
        const email = (e.workEmail || '').toLowerCase();
        return (
          <div key={e.id} data-email={email} className="nx-orgcard" style={{ padding: '10px 0', borderTop: '1px solid var(--line)' }}>
            {tile(e, canEdit ? email : '')}
            {canEdit && <PersonSelect value={null} onChange={v => v && onSetManager(e, v)} people={rows.filter(r => r.email !== email)} allowNone={false}
              placeholder="Reports to" ariaLabel={`Reports To for ${fullName(e)}`} style={{ height: 34, borderRadius: 8, fontSize: 13 }} />}
          </div>
        );
      })}
      </div>
      {hidden.length > 0 && (
        <div data-testid="org-manager-hidden" style={{ marginTop: people.length ? 14 : 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>Manager Not Shown <span style={{ color: 'var(--muted)', fontWeight: 500 }}>{hidden.length}</span></div>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2, marginBottom: 6, lineHeight: 1.4 }}>They report to someone outside these filters or not on the chart.</div>
          <div style={below ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', columnGap: 20 } : undefined}>
            {hidden.map(e => (
              <div key={e.id} data-email={(e.workEmail || '').toLowerCase()} className="nx-orgcard" style={{ padding: '10px 0', borderTop: '1px solid var(--line)' }}>
                {tile(e, '')}
              </div>
            ))}
          </div>
        </div>
      )}
    </aside>
  );
}

// Every external user, beside the chart while it is open (Neil, 12/24/2026:
// "it shouldn't clutter the screen but it's important that they are
// available"): who they report to, changed here or by dragging a row onto
// somebody on the chart. A row is never itself a drop target (no data-email).
function ExternalsDock({ externals, rows, showAll, onShowAll, dnd, onSetManager, onSelect, onClose, mobile = false, below = false, canEdit = true }) {
  const [q, setQ] = useState('');
  const has = e => !!(e.managerEmail || '').trim();
  const shown = externals.filter(e => !q.trim() || foldText(`${fullName(e)} ${e.jobTitle || ''} ${e.externalCompany || ''}`).includes(foldText(q.trim())))
    .sort((a, b) => (has(a) - has(b)) || fullName(a).localeCompare(fullName(b)));   // nobody's first
  return (
    <aside aria-label="External users" style={{ width: below ? '100%' : 272, flex: 'none', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', padding: '12px 14px', alignSelf: below ? 'stretch' : 'flex-start', maxHeight: below ? 'none' : 'max(360px, calc(100vh - 240px))', overflowY: 'auto', boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ flex: 1, fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>External Users <span style={{ color: 'var(--muted)', fontWeight: 500 }}>{externals.length}</span></span>
        <button type="button" onClick={onClose} aria-label="Close External Users" style={{ border: 'none', background: 'none', color: 'var(--muted)', cursor: 'pointer', padding: 4, display: 'inline-flex' }}><X size={15} /></button>
      </div>
      {canEdit && <div style={{ fontSize: 13, color: 'var(--muted)', margin: '2px 0 10px', lineHeight: 1.4 }}>Pick who they report to{mobile ? '' : ', or drag them onto someone'}.</div>}
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--ink)', cursor: 'pointer', marginBottom: 10 }}>
        <input type="checkbox" checked={showAll} onChange={ev => onShowAll(ev.target.checked)} /> Show everyone on the chart
      </label>
      {externals.length > 6 && (
        <div className="search-bar" style={{ height: 34, marginBottom: 8 }}>
          <Search size={13} style={{ flexShrink: 0 }} />
          <input placeholder="Find an external user…" aria-label="Find an external user" value={q} onChange={ev => setQ(ev.target.value)} />
        </div>
      )}
      <div style={below ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', columnGap: 20 } : undefined}>
        {shown.map(e => (
          <div key={e.id} data-ext-row="" style={{ padding: '10px 0', borderTop: '1px solid var(--line)' }}>
            <div role="button" tabIndex={0} data-orgtile="1" aria-label={fullName(e)} onPointerDown={mobile ? undefined : ev => dnd.onCardPointerDown(ev, e)}
              onClick={mobile ? () => onSelect(e) : undefined} onKeyDown={ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelect(e); } }}
              style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: mobile || !canEdit ? 'pointer' : 'grab', marginBottom: canEdit ? 8 : 0, touchAction: mobile ? 'auto' : 'none', userSelect: 'none', borderRadius: 6, opacity: dnd.draggingId === e.id ? 0.4 : 1 }}>
              <Avatar e={e} size={34} card={false} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fullName(e)}</span>
                <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[e.jobTitle, e.externalCompany].filter(Boolean).join(' · ') || '-'}</span>
              </span>
            </div>
            {canEdit && <PersonSelect value={(e.managerEmail || '').toLowerCase() || null} onChange={v => onSetManager(e, v || '')} people={rows.filter(r => r.email !== (e.workEmail || '').toLowerCase())}
              placeholder="Reports to" noneLabel="Nobody" ariaLabel={`Reports To for ${fullName(e)}`} style={{ height: 34, borderRadius: 8, fontSize: 13 }} />}
          </div>
        ))}
        {!shown.length && <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0' }}>Nobody matches.</div>}
      </div>
    </aside>
  );
}

const ORG_EXTERNALS_KEY = 'nx-orgchart-externals';
// `canEdit` (People review, 12/29/2026): a People viewer's chart is read
// only - a card still opens, but nothing drags and neither list offers a
// Reports To picker, since the server refuses a viewer's change.
export function OrgChartTab({ employees, externals = [], entities = [], canEdit = true, onUpdated, onOpenRecord, toastOk, toastErr }) {
  // External users on the chart is an option (Neil, Oct 14 2026): off by
  // default, remembered per device. On, every external with a work email
  // joins the tree under whoever they report to, with a clear External
  // designation on their card. Off, a card says "4 external" and opens just
  // theirs (`extOpen`), and the External Users button opens the list of all
  // of them beside the chart (Neil, 12/24/2026).
  const [extOpen, setExtOpen] = useState(() => new Set());   // work emails whose external people are showing
  const [extDock, setExtDock] = useState(false);
  const [includeExternal, setIncludeExternal] = useState(() => { try { return localStorage.getItem(ORG_EXTERNALS_KEY) === 'true'; } catch { return false; } });
  useEffect(() => { try { localStorage.setItem(ORG_EXTERNALS_KEY, String(includeExternal)); } catch { /* storage blocked */ } }, [includeExternal]);
  // Two charts, one tab (Neil, Aug 11): the reporting tree, and the investor
  // book grouped by relationship owner - investors don't report to anyone.
  const { myEmail: viewerEmail } = useRole();
  const mobile = useIsMobile(640);                      // the phone gets a list, not a canvas
  const narrow = useIsMobile(1499);                     // the No Manager dock sits below the chart, not beside it
  const [draggingId, setDraggingId] = useState(null);
  const [overKey, setOverKey] = useState(null); // target workEmail, or '__none__' for the clear zone
  const [selected, setSelected] = useState(null);        // side-panel person
  const [orgQ, setOrgQ] = useState('');                   // name/title search
  const [orgCompany, setOrgCompany] = useState('');       // entity id filter
  const [orgDept, setOrgDept] = useState('');             // department filter
  const [collapsedSet, setCollapsedSet] = useState(new Set());
  const [seeded, setSeeded] = useState(false);
  const [activeDiv, setActiveDiv] = useState('');   // legend highlight filter
  const [dragGhost, setDragGhost] = useState(null);   // {name, x, y} while dragging a card
  const chartRef = useRef(null);                      // the shared canvas: centerView / fitToView / focusOn / bounds
  const dragRef = useRef(null);
  // Externals are active / inactive / staged (never offboarded): only the
  // active ones belong on the chart or in the toggle's count.
  const liveExternals = externals.filter(e => (e.status || 'active') === 'active');
  // Inactive people are not working people (the People tile leaves them out
  // too), so the chart and its Reports To picker skip them (11/16/2026).
  const staff = employees.filter(e => !INACTIVE_STATUSES.has(e.status || 'active'));
  const mgrOf = (e) => (e.managerEmail || '').toLowerCase();
  const people = [...staff, ...liveExternals.filter(e => includeExternal || extOpen.has(mgrOf(e)))];
  // Everyone who could be named or dropped on, showing or not.
  const everyone = [...staff, ...liveExternals];
  const everyByEmail = new Map(everyone.map(e => [(e.workEmail || '').toLowerCase(), e]));

  // First render (Neil, 11/07/2026): the whole company, fitted. Leaves stack
  // under their manager now, so even 60 people are one readable screen; past
  // that, teams below the third level start folded behind their count.
  useEffect(() => {
    if (seeded || !people.length) return;
    const folded = new Set();
    if (people.length > 60) {
      const byMail = new Map(people.map(p => [(p.workEmail || '').toLowerCase(), p]));
      const depthOf = (p) => { let d = 0, cur = p; while (cur && (cur.managerEmail || '') && byMail.has((cur.managerEmail || '').toLowerCase()) && d < 30) { cur = byMail.get((cur.managerEmail || '').toLowerCase()); d++; } return d; };
      for (const p of people) {
        const em = (p.workEmail || '').toLowerCase();
        if (em && depthOf(p) >= 3 && people.some(k => (k.managerEmail || '').toLowerCase() === em)) folded.add(em);
      }
    }
    setCollapsedSet(folded);
    setSeeded(true);
  }, [people, seeded]);
  const emails = new Set(people.map(e => (e.workEmail || '').toLowerCase()).filter(Boolean));
  const byEmail = new Map(people.map(e => [(e.workEmail || '').toLowerCase(), e]));
  const childrenMap = new Map();
  for (const e of people) {
    const m = (e.managerEmail || '').toLowerCase();
    if (m && emails.has(m)) {
      if (!childrenMap.has(m)) childrenMap.set(m, []);
      childrenMap.get(m).push(e);
    }
  }

  // Everyone below `email` in the tree - used to refuse drops that would loop
  function descendants(email) {
    const seen = new Set();
    const queue = [email];
    while (queue.length) {
      const at = queue.pop();
      for (const kid of everyone.filter(e => mgrOf(e) === at)) {     // an external not showing still closes a loop
        const ke = (kid.workEmail || '').toLowerCase();
        if (ke && !seen.has(ke)) { seen.add(ke); queue.push(ke); }
      }
    }
    return seen;
  }

  async function drop(targetEmail, dragged) {
    setDraggingId(null); setOverKey(null);
    if (!dragged) return;
    if (targetEmail === '__none__') {
      if (!dragged.managerEmail) return;
      targetEmail = '';
    } else {
      const target = everyByEmail.get(targetEmail);
      if (!target || target.id === dragged.id) return;
      if ((dragged.managerEmail || '').toLowerCase() === targetEmail) return;
      const myEmail = (dragged.workEmail || '').toLowerCase();
      if (myEmail && descendants(myEmail).has(targetEmail)) {
        toastErr(`${fullName(target)} reports up to ${fullName(dragged)} - that would create a loop.`);
        return;
      }
    }
    const before = dragged.managerEmail || '';
    try {
      const saved = await api.updateEmployee(dragged.id, { manager_email: targetEmail });
      onUpdated(saved);
      if (targetEmail && isExternalPerson(dragged) && !includeExternal) setExtOpen(s => new Set(s).add(targetEmail));   // seen where they landed
      // Every change can be taken back (11/07/2026): the toast carries Undo,
      // which puts the previous manager back.
      dialog.undo(targetEmail
        ? `${fullName(dragged)} now reports to ${fullName(everyByEmail.get(targetEmail))}.`
        : `${fullName(dragged)} removed from the reporting line.`,
      async () => {
        try { onUpdated(await api.updateEmployee(dragged.id, { manager_email: before })); }
        catch (err) { toastErr(err?.message || 'Could not put it back.'); }
      });
    } catch (err) { toastErr(err?.message || 'Could not change the reporting line.'); }
  }

  // Pointer-based drag (works with mouse AND touch - native HTML5 drag does
  // neither on a touch display). A small threshold distinguishes a tap (opens
  // the side panel) from a drag; while dragging we track the card under the
  // pointer via elementFromPoint (robust through the zoom transform) and show a
  // floating name ghost. Drop on a card = re-assign; on the detach zone = unlink.
  const onCardPointerDown = (ev, person) => {
    if (ev.button != null && ev.button > 0) return;   // primary button / touch only
    const start = { x: ev.clientX, y: ev.clientY };
    dragRef.current = { person, start, dragging: false, target: null };
    const move = (m) => {
      const st = dragRef.current; if (!st) return;
      if (!st.dragging) {
        if (st.moved || Math.hypot(m.clientX - start.x, m.clientY - start.y) < 6) return;
        if (!canEdit) { st.moved = true; return; }   // read only: nothing drags, and a press that moved is not a tap
        st.dragging = true; setDraggingId(st.person.id);
      }
      st.last = { x: m.clientX, y: m.clientY };
      const el = document.elementFromPoint(m.clientX, m.clientY);
      const detach = el && el.closest ? el.closest('[data-detach]') : null;
      const card = el && el.closest ? el.closest('[data-email]') : null;
      let em = card && card.getAttribute('data-email');
      // Forgiving drops (Visesh, Aug 11): a drop doesn't have to land ON a
      // card - snap to the nearest card within reach, so "put them roughly
      // there" works. Excludes the dragged person's own card.
      // Never their own team: a person at the top of a tree has their reports
      // right under the card, and the snap took one of them - a loop the drop
      // refused, so the card never moved (Neil, 12/23/2026: Shivani).
      const own = st.own || (st.own = descendants((st.person.workEmail || '').toLowerCase()));
      if (em && own.has(em)) em = null;
      if (!detach && (!em || em === (st.person.workEmail || '').toLowerCase())) {
        let best = null, bestD = 130;   // screen px reach
        for (const node of document.querySelectorAll('[data-email]')) {
          const ne = node.getAttribute('data-email');
          if (!ne || ne === (st.person.workEmail || '').toLowerCase() || own.has(ne)) continue;
          const r = node.getBoundingClientRect();
          const dx = Math.max(r.left - m.clientX, 0, m.clientX - r.right);
          const dy = Math.max(r.top - m.clientY, 0, m.clientY - r.bottom);
          const d = Math.hypot(dx, dy);
          if (d < bestD) { bestD = d; best = ne; }
        }
        em = best;
      }
      st.target = detach ? '__none__'
        : (em && em !== (st.person.workEmail || '').toLowerCase()) ? em : null;
      setOverKey(st.target);
      const to = st.target && byEmail.get(st.target);
      setDragGhost({ name: fullName(st.person), to: to ? fullName(to) : '', x: m.clientX, y: m.clientY });
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
    };
    // The system took the touch back (a notification, an app switch): nothing
    // was dropped. Left listening, the NEXT touch's lift took this person out
    // of the reporting line (People review, 01/01/2027).
    const cancel = () => {
      stop();
      dragRef.current = null;
      setDragGhost(null); setDraggingId(null); setOverKey(null);
    };
    const up = () => {
      stop();
      const st = dragRef.current; dragRef.current = null;
      setDragGhost(null);
      if (st && st.dragging) {
        if (st.target) {
          drop(st.target, st.person);
        } else {
          // Dropped in open space, beyond snapping reach of any card: that IS
          // the gesture for "take them out of the reporting line" - but only
          // inside the chart canvas, so releasing over the toolbar is a no-op.
          const c = chartRef.current && st.last ? chartRef.current.bounds() : null;
          const inCanvas = c && st.last.x >= c.left && st.last.x <= c.right
            && st.last.y >= c.top && st.last.y <= c.bottom;
          if (inCanvas && st.person.managerEmail) drop('__none__', st.person);
          else {
            setDraggingId(null); setOverKey(null);
            if (inCanvas) toastErr(`Drop ${fullName(st.person)} on the person they report to.`);
          }
        }
      } else if (st && !st.moved) {
        setSelected(st.person);    // no meaningful movement → treat as a tap
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };

  const dnd = { draggingId, setDraggingId, overKey, setOverKey, drop, onCardPointerDown, canEdit };
  // Managers (people with reports) before leaves, then alphabetical - keeps
  // wide sibling rows readable
  const kidCount = e => (childrenMap.get((e.workEmail || '').toLowerCase()) || []).length;
  for (const arr of childrenMap.values()) {
    arr.sort((a, b) => (kidCount(b) - kidCount(a)) || fullName(a).localeCompare(fullName(b)));
  }
  // Busacta-style: the unlinked are surfaced below the chart (No Manager), not hidden.

  // ── Functional divisions: a person's division is their own head-tag, else
  // inherited from the nearest tagged manager up the chain. Memoised per email.
  const divisionNames = [...new Set(people.map(e => (e.division || '').trim()).filter(Boolean))].sort();
  const divColor = name => divColorFor(name, divisionNames);
  // Resolved for everyone up front (the cards render inside the shared
  // canvas later, and must not mutate anything of this render then).
  // Every person walked through on the way up takes the answer - not only
  // the lead it ended on (11/03/2026: only leads were ever colored, so a
  // division's color never reached its people and every legend count was 1).
  const _divCache = new Map();
  const _resolveDivision = (person) => {
    const path = [];
    let cur = person, hops = 0, found = '';
    while (cur && hops < 30) {
      const em = (cur.workEmail || '').toLowerCase();
      if (em && _divCache.has(em)) { found = _divCache.get(em); break; }
      if (em) path.push(em);
      const own = (cur.division || '').trim();
      if (own) { found = own; break; }
      const mgr = (cur.managerEmail || '').toLowerCase();
      if (!mgr || !byEmail.has(mgr)) break;
      cur = byEmail.get(mgr); hops++;
    }
    for (const em of path) _divCache.set(em, found);
    return found;
  };
  for (const p of people) _resolveDivision(p);
  const divisionOf = (person) => _divCache.get((person.workEmail || '').toLowerCase()) || '';
  const divisionCounts = {};
  for (const p of people) { const d = divisionOf(p); if (d) divisionCounts[d] = (divisionCounts[d] || 0) + 1; }

  // ── Filters: company (live from the entities table), department, name search.
  // Filtering rebuilds the tree from the filtered set - unmatched managers drop
  // out and their matching reports surface as roots.
  const departments = [...new Set(people.map(e => e.department).filter(Boolean))].sort();
  const q = orgQ.trim().toLowerCase();
  // Company/department FILTER the tree; search FINDS within it (expand + center
  // + highlight) - filtering by name would amputate the person's whole subtree.
  // An external has no entity of ours: for the company filter they belong
  // where the person they report to belongs.
  const companyOf = e => isExternalPerson(e) ? (byEmail.get((e.managerEmail || '').toLowerCase())?.company || '') : e.company;
  const inFilters = e => (!orgCompany || companyOf(e) === orgCompany) && (!orgDept || e.department === orgDept);
  const visible = people.filter(inFilters);
  const visEmails = new Set(visible.map(e => (e.workEmail || '').toLowerCase()).filter(Boolean));
  const visChildren = new Map();
  for (const e of visible) {
    const m = (e.managerEmail || '').toLowerCase();
    if (m && visEmails.has(m)) {
      if (!visChildren.has(m)) visChildren.set(m, []);
      visChildren.get(m).push(e);
    }
  }
  // Two people who report to each other, or someone who reports to themselves,
  // each "have a manager": no top reaches them, so they and everyone under
  // them were drawn nowhere. One member of each loop stands at the top instead
  // (taken out from under their own report), where HR can see the loop and
  // undo it - the Contact Directory's chart does the same (People review, 12/29/2026).
  const loopTops = new Set();
  {
    const mailOf = (e) => (e.workEmail || '').toLowerCase();
    const visByEmail = new Map(visible.map(e => [mailOf(e), e]));
    const reached = new Set();
    const walk = (top) => {
      const stack = [top];
      while (stack.length) {
        const at = stack.pop();
        if (reached.has(at.id)) continue;
        reached.add(at.id);
        stack.push(...(visChildren.get(mailOf(at)) || []));
      }
    };
    for (const e of visible) if (!(mgrOf(e) && visEmails.has(mgrOf(e)))) walk(e);
    for (const e of visible) {
      if (reached.has(e.id)) continue;
      // Up from here until someone comes round again: that stretch is the loop.
      const path = [];
      let cur = e;
      while (cur && !path.includes(cur)) { path.push(cur); cur = visByEmail.get(mgrOf(cur)); }
      if (!cur) continue;
      const loop = path.slice(path.indexOf(cur));
      const top = loop.slice().sort((a, b) => fullName(a).localeCompare(fullName(b)))[0];
      const under = (visChildren.get(mgrOf(top)) || []).filter(k => k.id !== top.id);
      if (under.length) visChildren.set(mgrOf(top), under); else visChildren.delete(mgrOf(top));
      loopTops.add(top.id);
      walk(top);
    }
  }
  for (const arr of visChildren.values()) {
    arr.sort((a, b) => ((visChildren.get((b.workEmail || '').toLowerCase()) || []).length
      - (visChildren.get((a.workEmail || '').toLowerCase()) || []).length)
      || fullName(a).localeCompare(fullName(b)));
  }
  const visHasManager = e => !loopTops.has(e.id) && (e.managerEmail || '') && visEmails.has((e.managerEmail || '').toLowerCase());
  const visChildrenOf = (e) => visChildren.get((e.workEmail || '').toLowerCase()) || [];
  // Team size under each person (direct and indirect), for the count's
  // "in all" and for putting the biggest tree first.
  const totals = new Map();
  for (const e of visible) totals.set(e.id, countBelow(e, visChildrenOf));
  // The biggest tree leads, so the chart opens on the company's own top and
  // the smaller separate trees follow it to the right.
  // A principal with nobody under them on this chart still stands on it, after
  // the trees (Shivani: every report is an external user, hidden by default).
  // Ordered by staff alone: opening someone's external people moves nobody.
  const staffBelow = e => countBelow(e, k => visChildrenOf(k).filter(x => !isExternalPerson(x)));
  const onTop = e => !isExternalPerson(e) && isTop(e.jobTitle, e.managerEmail);
  const visRoots = visible.filter(e => !visHasManager(e) && (visChildrenOf(e).length > 0 || onTop(e) || loopTops.has(e.id)))
    .sort((a, b) => (staffBelow(b) - staffBelow(a)) || fullName(a).localeCompare(fullName(b)));
  const loose = visible.filter(e => !visHasManager(e) && !visChildrenOf(e).length && !onTop(e) && !loopTops.has(e.id));
  // No Manager = no "Reports to" at all; a manager who is only off screen
  // (a filter, External Users off, inactive) is not "no manager".
  // Only people who are NOT on the chart: the top of a tree is on it already
  // (Neil, 12/24/2026), and moves by dragging their card.
  // External users have their own list (ExternalsDock).
  const visUnlinked = loose.filter(e => !(e.managerEmail || '').trim() && !isExternalPerson(e));
  const visManagerHidden = loose.filter(e => (e.managerEmail || '').trim() && !isExternalPerson(e));
  const entityName = id => (entities || []).find(en => en.id === id)?.name || '';
  const filtered = !!(orgCompany || orgDept || q);

  const toggle = (email) => setCollapsedSet(s => {
    const n = new Set(s);
    if (n.has(email)) n.delete(email); else n.add(email);
    return n;
  });

  // Search finds by name or title, everyone who matches - Enter (or the
  // arrows beside the box) steps through them, biggest trees first.
  const matchesQ = (e) => !!q && (fullName(e).toLowerCase().includes(q) || (e.jobTitle || '').toLowerCase().includes(q));
  const matches = q ? [...visible, ...liveExternals.filter(e => !people.includes(e) && inFilters(e))].filter(matchesQ) : [];   // an external not showing is found too
  const [matchIdx, setMatchIdx] = useState(0);
  const isHighlight = matchesQ;
  const onUnlink = (person) => drop('__none__', person);
  // Keyed by work email (what collapse, search and drag use); someone with
  // no work email yet falls back to their record id so siblings never share
  // a key. They can have no reports - reports are filed under an email.
  const keyOf = (e) => (e.workEmail || '').toLowerCase() || `id:${e.id}`;
  const childrenOf = (e) => visChildren.get((e.workEmail || '').toLowerCase()) || [];
  // "4 external" on a card: shows just theirs. Not drawn while everyone's are on.
  const extCount = new Map();
  for (const e of liveExternals) if (mgrOf(e)) extCount.set(mgrOf(e), (extCount.get(mgrOf(e)) || 0) + 1);
  const extTagOf = (e, inline = false) => {
    const em = (e.workEmail || '').toLowerCase(), n = extCount.get(em) || 0, on = extOpen.has(em);
    if (includeExternal || !em || !n) return null;
    return (
      <button type="button" aria-expanded={on} aria-label={`${on ? 'Hide' : 'Show'} ${n} external ${n === 1 ? 'user' : 'users'} who ${n === 1 ? 'reports' : 'report'} to ${fullName(e)}`}
        onPointerDown={ev => ev.stopPropagation()}
        onClick={ev => {
          ev.stopPropagation();
          setExtOpen(s => { const next = new Set(s); if (on) next.delete(em); else next.add(em); return next; });
          if (!on) setCollapsedSet(s => { const next = new Set(s); next.delete(em); return next; });
        }}
        style={{ ...(inline ? { flex: 'none' } : { position: 'absolute', bottom: 0, right: 8 }), padding: '2px 8px', borderRadius: 20, border: '1px dashed var(--border-hover)', background: 'var(--card)',
          fontSize: 11, fontWeight: 600, color: 'var(--muted)', cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' }}>
        {on ? 'Hide' : `${n} external`}
      </button>
    );
  };
  const renderCard = (e, meta) => {
    const div = divisionOf(e);
    return (
      <OrgNodeCard e={e} kids={meta.kids} total={totals.get(e.id) || 0} isCollapsed={meta.collapsed}
        onToggle={toggle} onSelect={setSelected} dnd={dnd}
        entityName={entityName} highlight={isHighlight(e)}
        current={!!matchKey && e.id === matchKey} selected={!!selected && selected.id === e.id}
        divName={div} divColor={divColor(div)} isHead={!!(e.division || '').trim()}
        dim={activeDiv && div !== activeDiv}
        extTag={extTagOf(e)}
        onUnlink={canEdit && e.managerEmail ? onUnlink : null} />
    );
  };

  // The canvas never overflows the page; you pan/zoom within it. It opens
  // fitted when the whole company reads at that size, else at 80% on the top
  // of the biggest tree (a 49-person company fits a wide screen, and pans on
  // a laptop); Fit is a button. Refits on a filter change.
  const fit = () => setTimeout(() => {
    const c = chartRef.current;
    if (!c) return;
    if (c.fitToView({ min: 0.7 })) return;
    c.zoomTo(0.8);
    const top = visRoots[0];
    if (top) setTimeout(() => chartRef.current && chartRef.current.focusOn(keyOf(top), { align: 'top' }), 60);
  }, 60);
  useEffect(() => { if (seeded) fit(); }, [orgCompany, orgDept, seeded, includeExternal]); // eslint-disable-line react-hooks/exhaustive-deps
  const expandAll = () => { setCollapsedSet(new Set()); fit(); };
  const collapseAll = () => { setCollapsedSet(new Set([...visChildren.keys()])); fit(); };
  // Open every team between a person and the top, so their card can show.
  const reveal = (person) => {
    const chain = [];
    let cur = person, hops = 0;
    while (cur && (cur.managerEmail || '') && hops < 20) {
      const m = (cur.managerEmail || '').toLowerCase();
      if (!byEmail.has(m)) break;
      chain.push(m);
      cur = byEmail.get(m);
      hops++;
    }
    const me = (person.workEmail || '').toLowerCase();
    setCollapsedSet(s => { const n = new Set(s); chain.forEach(a => n.delete(a)); if (me) n.delete(me); return n; });
  };
  // A division's name in the legend spotlights it AND brings its lead into
  // view (11/07/2026: before, everything dimmed and nothing moved).
  const spotlight = (d) => {
    const on = activeDiv === d;
    setActiveDiv(on ? '' : d);
    if (on) return;
    const lead = visible.find(p => (p.division || '').trim() === d);
    if (!lead) return;
    reveal(lead);
    setTimeout(() => chartRef.current && chartRef.current.focusOn(keyOf(lead), { align: 'top' }), 80);
  };
  const pickerRows = pickRows(people);
  // Find Me opens every team above the viewer first, so a folded or deep
  // card still comes into view; someone not on the chart is told so.
  const findMe = () => {
    const me = byEmail.get((viewerEmail || '').toLowerCase());
    if (!me || !visEmails.has((me.workEmail || '').toLowerCase())) { toastErr('You are not on this chart.'); return; }
    reveal(me);
    setTimeout(() => chartRef.current && chartRef.current.focusOn(keyOf(me)), 80);
  };

  // Search = find & focus: expand every ancestor of the first match (plus the
  // match's own team), then glide the canvas so their card sits centre-stage.
  const matchKey = matches.length ? matches[matchIdx % matches.length].id : '';
  useEffect(() => {
    if (!q || !seeded) return;
    const match = matches[matchIdx % Math.max(1, matches.length)];
    if (!match) return;
    const byEmailAll = new Map(visible.map(p => [(p.workEmail || '').toLowerCase(), p]));
    const chain = [];
    let cur = match, hops = 0;
    while (cur && (cur.managerEmail || '') && hops < 20) {
      const m = (cur.managerEmail || '').toLowerCase();
      if (!byEmailAll.has(m)) break;
      chain.push(m);
      cur = byEmailAll.get(m);
      hops++;
    }
    const me = (match.workEmail || '').toLowerCase();
    if (isExternalPerson(match) && !includeExternal && mgrOf(match)) setExtOpen(s => new Set(s).add(mgrOf(match)));
    setCollapsedSet(s => {
      const n = new Set(s);
      chain.forEach(a => n.delete(a));
      if (me) n.delete(me);              // show their own team too
      return n;
    });
    // Let the expansion render, then centre the card in the viewport.
    // Someone with no manager is in the No Manager list below the chart.
    const t = setTimeout(() => {
      if (!me || (chartRef.current && chartRef.current.focusOn(me))) return;
      document.querySelector(`[data-email="${CSS.escape(me)}"]`)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }, 80);
    return () => clearTimeout(t);
  }, [q, seeded, matchKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const stepMatch = (d) => { if (matches.length) setMatchIdx(i => (i + d + matches.length) % matches.length); };


  if (!people.length) return (
    <div style={{ textAlign: 'center', padding: '56px 20px', color: 'var(--muted)', border: '1px dashed var(--line)', borderRadius: 8 }}>
      <Network size={32} style={{ opacity: .25, display: 'block', margin: '0 auto 10px' }} />
      <div style={{ fontSize: 14, fontWeight: 600 }}>Add people first - the chart draws itself from each person's "Reports to".</div>
    </div>
  );
  const lineColorOf = (n) => { const d = divisionOf(n); return d ? `hsl(${divColor(d)})` : null; };
  const below = mobile || narrow;
  const noManager = (visUnlinked.length > 0 || visManagerHidden.length > 0) && (
    <NoManagerDock people={visUnlinked} hidden={visManagerHidden} rows={pickerRows} dnd={dnd} onSetManager={(person, email) => drop(email, person)}
      onSelect={setSelected} selectedId={selected?.id} entityName={entityName} mobile={mobile} below={below} canEdit={canEdit} />
  );
  const extList = extDock && liveExternals.length > 0 && (
    <ExternalsDock externals={liveExternals} rows={pickRows(everyone)} showAll={includeExternal} onShowAll={setIncludeExternal} dnd={dnd}
      onSetManager={(person, email) => drop(email || '__none__', person)} onSelect={setSelected} onClose={() => setExtDock(false)} mobile={mobile} below={below} canEdit={canEdit} />
  );
  const dock = (extList || noManager) && <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 'none', minWidth: 0 }}>{extList}{noManager}</div>;
  return (
    <div>
      {/* One toolbar row: find, the two filters, the externals option, the count. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <div className="search-bar" style={{ flex: '1 1 240px', minWidth: 200, maxWidth: 380, height: 34 }}>
          <Search size={13} style={{ flexShrink: 0 }} />
          <input placeholder="Find a name or title…" aria-label="Find a person on the chart" value={orgQ} onChange={ev => { setOrgQ(ev.target.value); setMatchIdx(0); }}
            onKeyDown={ev => { if (ev.key === 'Enter') { ev.preventDefault(); stepMatch(ev.shiftKey ? -1 : 1); } else if (ev.key === 'Escape') setOrgQ(''); }} />
          {q && (
            <span aria-live="polite" style={{ flexShrink: 0, fontSize: 12, color: matches.length ? 'var(--muted)' : 'hsl(var(--color-red))', whiteSpace: 'nowrap' }}>
              {matches.length ? `${(matchIdx % matches.length) + 1} of ${matches.length}` : 'No match'}
            </span>
          )}
          {matches.length > 1 && (
            <>
              <button type="button" onClick={() => stepMatch(-1)} aria-label="Previous match" title="Previous (Shift+Enter)" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}><ChevronUp size={14} /></button>
              <button type="button" onClick={() => stepMatch(1)} aria-label="Next match" title="Next (Enter)" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}><ChevronDown size={14} /></button>
            </>
          )}
          {orgQ && <button type="button" aria-label="Clear search" onClick={() => setOrgQ('')} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}><X size={13} /></button>}
        </div>
        <FilterSelect value={orgCompany} onChange={setOrgCompany} label="Company" wrapStyle={{ flex: '0 0 auto' }}
          style={{ width: 160, fontSize: 13, fontWeight: 500, padding: '7px 26px 7px 10px', height: 34 }}>
          <option value="">All Companies</option>
          {(entities || []).map(en => <option key={en.id} value={en.id}>{en.name}</option>)}
        </FilterSelect>
        <FilterSelect value={orgDept} onChange={setOrgDept} label="Department" wrapStyle={{ flex: '0 0 auto' }}
          style={{ width: 160, fontSize: 13, fontWeight: 500, padding: '7px 26px 7px 10px', height: 34 }}>
          <option value="">All Departments</option>
          {departments.map(d => <option key={d} value={d}>{d}</option>)}
        </FilterSelect>
        {/* External users (guests, contractors, outside managers) are an
            option on the chart - off by default, remembered per device. */}
        {liveExternals.length > 0 && (
          <button type="button" className="secondary-btn" aria-pressed={extDock} onClick={() => setExtDock(v => !v)}
            title="Every external user and who they report to"
            style={{ fontSize: 13, height: 34, flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: 6,
              ...(extDock ? { borderColor: 'var(--ink)', color: 'var(--ink)', background: 'var(--mist)' } : {}) }}>
            External Users <span style={{ color: 'var(--muted)', fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}>{liveExternals.length}</span>
          </button>
        )}
        <span style={{ fontSize: 13, color: 'var(--muted)', flex: '0 0 auto', whiteSpace: 'nowrap', marginLeft: 'auto' }}>
          {visible.length}{filtered ? ` of ${people.length}` : ''} people
          {visUnlinked.length > 0 && ` · ${visUnlinked.length} with no manager`}
          {filtered && <button type="button" className="nx-filt-clear" style={{ marginLeft: 10 }}
            onClick={() => { setOrgCompany(''); setOrgDept(''); setOrgQ(''); }}>Clear Filters</button>}
        </span>
      </div>

      {/* Division legend - a dot, the name, its count: click one to spotlight
          that division (its lead comes into view, the rest dims). The colors
          match the connectors under each lead. */}
      {divisionNames.length > 0 && (
        <div role="group" aria-label="Divisions" style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', marginBottom: 10 }}>
          <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted)', marginRight: 6 }}>Divisions</span>
          {divisionNames.map(d => {
            const on = activeDiv === d, col = divColor(d);
            return (
              <button key={d} type="button" onClick={() => spotlight(d)} aria-pressed={on}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 7, padding: '5px 9px', border: 'none', borderRadius: 8, background: on ? 'var(--mist)' : 'none', cursor: 'pointer',
                  fontFamily: 'inherit', fontSize: 13, fontWeight: on ? 600 : 500, color: 'var(--ink)',
                  opacity: activeDiv && !on ? 0.45 : 1, transition: 'opacity 0.15s' }}>
                <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: `hsl(${col})` }} />
                {d}
                <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{divisionCounts[d] || 0}</span>
              </button>
            );
          })}
          {!mobile && <span style={{ fontSize: 12, color: 'var(--muted)', marginLeft: 'auto' }}>A division is set on its lead's record, under Job</span>}
        </div>
      )}

      {/* Detach zone appears only mid-drag - drag a card here to unlink it */}
      {draggingId && (
        <div data-detach="1"
          style={{ marginBottom: 10, border: `2px dashed ${overKey === '__none__' ? 'hsl(var(--color-red))' : 'var(--line)'}`, borderRadius: 8, padding: '10px 16px', textAlign: 'center', fontSize: 13, fontWeight: 600, color: overKey === '__none__' ? 'hsl(var(--color-red))' : 'var(--muted)', background: overKey === '__none__' ? 'hsla(var(--color-red),0.06)' : 'transparent' }}>
          Drag here to remove their reporting line
        </div>
      )}

      {mobile ? (
        <div>
          <div style={{ border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', padding: '0 10px', marginBottom: 12 }}>
            {visRoots.length
              ? <OrgListRows nodes={visRoots} extTagOf={extTagOf} childrenOf={childrenOf} collapsed={collapsedSet} onToggle={toggle} onSelect={setSelected} keyOf={keyOf} selectedId={selected?.id} currentId={matchKey} entityName={entityName} />
              : <div style={{ padding: 16, fontSize: 13, color: 'var(--muted)' }}>{loose.length ? 'No reporting lines yet - everyone is listed below.' : 'No one matches these filters.'}</div>}
          </div>
          {dock}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: narrow ? 'column' : 'row', gap: 12, alignItems: 'stretch' }}>
          {/* The chart canvas - drag empty space to pan, wheel / pinch / controls
              to zoom. Card drag is pointer-based (see onCardPointerDown), so it
              works with a finger and resolves the drop target through the zoom
              transform; a press on a card is never a pan. */}
          <div style={{ flex: 1, minWidth: 0 }}>
            <OrgChartCanvas ref={chartRef} roots={visRoots} childrenOf={childrenOf} keyOf={keyOf} renderCard={renderCard}
              collapsed={collapsedSet} onToggle={toggle} ariaLabel="Organizational Chart" lineColorOf={lineColorOf}
              onExpandAll={expandAll} onCollapseAll={collapseAll} onFindMe={findMe}
              borderColor={draggingId ? 'hsl(var(--color-green))' : 'var(--line)'}
              emptyText={loose.length ? 'No reporting lines yet - everyone is listed beside the chart.' : 'No one matches these filters.'} />
          </div>
          {dock}
        </div>
      )}

      {/* Floating drag ghost - follows the pointer/finger while dragging a card */}
      {dragGhost && (
        <div style={{ position: 'fixed', left: dragGhost.x + 14, top: dragGhost.y + 8, zIndex: 2000, pointerEvents: 'none',
          background: 'var(--ink)', color: 'var(--card)', fontSize: 12, fontWeight: 600, padding: '5px 11px', borderRadius: 8,
          boxShadow: 'var(--shadow-lg)', whiteSpace: 'nowrap' }}>
          {dragGhost.name}
          <span style={{ opacity: 0.7, fontWeight: 500 }}>{overKey === '__none__' ? ' → no manager' : dragGhost.to ? ` → reports to ${dragGhost.to}` : ''}</span>
        </div>
      )}

      {selected && (
        <OrgSidePanel e={selected} people={people} externals={liveExternals} entityName={entityName} myEmail={viewerEmail} mobile={mobile} canMove={canEdit}
          inheritedDivision={(selected.division || '').trim() ? '' : divisionOf(selected)}
          onClose={() => setSelected(null)} onSelect={setSelected} onOpenRecord={onOpenRecord} />
      )}
    </div>
  );
}
