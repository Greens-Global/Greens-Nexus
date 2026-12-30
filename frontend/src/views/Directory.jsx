// Contact Directory (Oct 2026; Team > Contact since Neil, Oct 13 2026).
//
// Before this, the Support tile pointed at a view id that no longer routed
// and everyone landed on the "Sub-Application" placeholder; the only people
// screen was HR > People, which needs the HR grant. Now anyone in the company
// can find anyone: one navigator on the left you flip between Departments and
// Reporting Line, one profile panel on the right that is the same whichever
// way you got there (Neil, 10/09: "one screen, two lenses"). The third lens,
// Org Chart (10/10), draws the same reporting data as a tree of cards on the
// pan/zoom canvas People's org chart uses (components/orgchart) - read-only,
// with Teams presence and today's availability on every card; it takes the
// full width and the contact card opens beside it.
//
// Data: GET /directory (routers/directory.py) - contact fields only, company
// wall applied server-side, with today's availability (time off, leave,
// holiday, clocked in / on break / out, scheduled shift) recomputed on every
// call. Availability is refreshed here every minute while the tab is visible.
import FilterSelect from '../components/filters/FilterSelect';
import FilterCount from '../components/filters/FilterCount';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Search, Users, Network, ListTree, Building2, MapPin, ChevronDown, ChevronRight, MessageSquare, Phone, Mail,
  Download, FileText, AlertTriangle, Star, X, Settings2,
} from 'lucide-react';
import { api } from '../api';
import { NX, FONT } from '../tasks/theme';
import { useRole } from '../contexts/RoleContext';
import { useIsMobile } from '../lib/useIsMobile';
import { LoadingState, ErrorBanner } from '../components/AsyncState';
import TierMark from '../components/TierMark';
import { takePendingOpen } from '../lib/pendingOpen';
import { CONTACT_OPEN_KIND, CONTACT_EVENT } from '../lib/contactNav';
import { openPersonProfile } from '../lib/personNav';
import ProfilePanel, { Avatar, RoleBadge, StatusPills } from '../directory/ProfilePanel';
import OrgChartLens from '../directory/OrgChartLens';
import { useFlip } from '../lib/motion';
import {
  searchPeople, groupByDepartment, buildTree, myTeam, isOffToday, teamsChat, teamsCall, mailto,
  downloadDirectoryCsv, readPins, writePins, byLastName,
} from '../directory/lib';
import { toDateInputValue } from '../lib/datetime';
import { exportDirectoryPdf } from '../directory/pdf';
import { openPersonTasks } from '../lib/personTasksNav';
import PageTrail from '../components/PageTrail';

const REFRESH_MS = 60_000;
const PRESENCE_MS = 30_000;   // Teams presence poll; the server holds one Graph answer per 30 s
const LENS_KEY = 'nexus-directory-lens';
const LENSES = [['dept', 'Departments', Building2], ['org', 'Reporting Line', ListTree], ['chart', 'Organizational Chart', Network]];
const QUICK = [
  ['all', 'Everyone'], ['team', 'My Team'], ['leads', 'Department Leads'], ['off', 'Off Today'], ['pinned', 'Pinned'],
];

function readLens() {
  try { const v = localStorage.getItem(LENS_KEY); return LENSES.some(([k]) => k === v) ? v : 'dept'; } catch { return 'dept'; }
}

// `embedded`: shown as Team's Contact tab, under Team's own title - the
// page title row is dropped there, the tool buttons stay.
export default function Directory({ embedded = false }) {
  const { can, myGrantedModules, myEmail } = useRole();
  const mobile = useIsMobile('(max-width: 820px)');
  const [data, setData] = useState(null);
  const [presence, setPresence] = useState({});           // email -> {availability, activity, outOfOffice?}; {} until Graph is allowed
  const [presenceOff, setPresenceOff] = useState('');     // why Teams status is off - the server tells admins only
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [lens, setLens] = useState(readLens);
  const [company, setCompany] = useState('');
  const [office, setOffice] = useState('');
  const [quick, setQuick] = useState('all');
  // A jump from elsewhere (header search) left the email in pendingOpen
  // before this view mounted - read it as the starting selection.
  const [selected, setSelected] = useState(() => takePendingOpen(CONTACT_OPEN_KIND) || '');
  const [showing, setShowing] = useState(() => !!selected);   // phone: profile open over the list
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [pins, setPins] = useState(readPins);
  // Completeness is an HR chore, not something everyone needs on screen
  // (Neil, 10/13): it hides behind Manage, which shows the "to complete" count
  // and the completeness panel.
  const [managing, setManaging] = useState(false);
  const [gapsOpen, setGapsOpen] = useState(false);
  const [cursor, setCursor] = useState(-1);               // keyboard row in the list
  const searchRef = useRef(null);
  const listRef = useRef(null);
  useFlip(listRef);  // rows glide as a search narrows or a group opens

  // ── load + keep availability fresh ─────────────────────────────────────
  const load = useCallback((quiet = false, reset = false) => {
    if (reset) setError('');
    return api.getContactDirectory()
      .then((d) => { setData(d); setError(''); })
      .catch((e) => { if (!quiet) setError(e?.message || 'Could not load the directory.'); });
  }, []);
  useEffect(() => { load(); }, [load]);   // eslint-disable-line react-hooks/set-state-in-effect -- the fetch resolves later; nothing is set synchronously
  useEffect(() => {
    const id = setInterval(() => { if (document.visibilityState === 'visible') load(true); }, REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);
  // Teams presence: decoration, so a failure just leaves the dots off.
  useEffect(() => {
    let live = true;
    const poll = () => api.getTeamsPresence()
      .then((r) => { if (live) { setPresence(r?.enabled ? (r.presence || {}) : {}); setPresenceOff(r?.enabled ? '' : (r?.reason || '')); } })
      .catch(() => {});
    poll();
    const id = setInterval(() => { if (document.visibilityState === 'visible') poll(); }, PRESENCE_MS);
    return () => { live = false; clearInterval(id); };
  }, []);

  // ── jumps from elsewhere (header search, hover cards) ──────────────────
  useEffect(() => {
    const onContact = (e) => { const em = (e.detail?.email || '').toLowerCase(); if (em) { setSelected(em); setShowing(true); } };
    window.addEventListener(CONTACT_EVENT, onContact);
    return () => window.removeEventListener(CONTACT_EVENT, onContact);
  }, []);

  // "/" focuses this box: the header's shortcut handler (TopHeader) sends
  // "/" to the page's own search when one is tagged data-slash-search.

  useEffect(() => { try { localStorage.setItem(LENS_KEY, lens); } catch { /* private mode */ } }, [lens]);

  // ── derived ────────────────────────────────────────────────────────────
  const people = useMemo(() => (data?.people || []).map((p) => (presence[p.email] ? { ...p, presence: presence[p.email] } : p)), [data, presence]);
  const byEmail = useMemo(() => new Map(people.map((p) => [p.email, p])), [people]);
  const me = byEmail.get((myEmail || '').toLowerCase()) || null;
  const offices = useMemo(() => [...new Set(people.map((p) => p.location).filter(Boolean))].sort(), [people]);
  const companies = data?.companies || [];

  // Company / office / quick chips FILTER the set; search FINDS within it.
  // The lists show the search hits; the chart keeps the whole filtered tree
  // and highlights the hits (cutting a name out would cut out their team).
  const base = useMemo(() => {
    let rows = people;
    if (company) rows = rows.filter((p) => p.company === company);
    if (office) rows = rows.filter((p) => p.location === office);
    if (quick === 'team') rows = myTeam(me, rows);
    else if (quick === 'leads') rows = rows.filter((p) => p.departmentRole);
    else if (quick === 'off') rows = rows.filter(isOffToday);
    else if (quick === 'pinned') rows = rows.filter((p) => pins.includes(p.email));
    return rows;
  }, [people, company, office, quick, me, pins]);
  const filtered = useMemo(() => searchPeople(base, query), [base, query]);
  // A filter or search is on: the count says "12 of 40 people" (Neil, 12/10/2026).
  const dirFiltered = !!company || !!office || quick !== 'all' || !!query.trim();
  const clearDirFilters = () => { setCompany(''); setOffice(''); setQuick('all'); setQuery(''); setCursor(-1); };

  const chart = lens === 'chart';
  const searching = query.trim().length > 0;
  const groups = useMemo(() => (!chart && (lens === 'dept' || searching) ? groupByDepartment(filtered) : []), [chart, lens, searching, filtered]);
  const tree = useMemo(() => (lens === 'org' && !searching ? buildTree(filtered) : []), [lens, searching, filtered]);
  const pinnedRows = useMemo(() => (chart || quick === 'pinned' || searching ? [] : filtered.filter((p) => pins.includes(p.email)).sort(byLastName)), [chart, filtered, pins, quick, searching]);

  // The flat order rows appear in, for arrow keys (the chart has no rows).
  const flat = useMemo(() => {
    const out = [];
    if (chart) return out;
    pinnedRows.forEach((p) => out.push(p.email));
    if (lens === 'dept' || searching) {
      groups.forEach((g) => { if (!collapsed.has(g.name) || searching) g.people.forEach((p) => out.push(p.email)); });
    } else {
      const walk = (n) => { out.push(n.person.email); if (!collapsed.has(`org:${n.person.email}`)) n.children.forEach(walk); };
      tree.forEach(walk);
    }
    return out;
  }, [chart, pinnedRows, lens, searching, groups, tree, collapsed]);

  const person = selected ? byEmail.get(selected) : null;
  // A pending jump to someone outside the viewer's wall: say so rather than
  // sit on an empty panel forever.
  const missing = !!(selected && data && !person);

  const select = useCallback((email) => {
    setSelected(email); setShowing(true);
    // On a phone the card replaces the list; land at its top, not wherever
    // the list had been scrolled to.
    if (window.matchMedia('(max-width: 820px)').matches) window.scrollTo({ top: 0 });
  }, []);
  // The arrow-key cursor is a place in the list: whatever changes the list
  // (a filter, the search, a pin, a folded group) lets go of it, or Enter
  // would open whoever now stands there (People review, 12/29/2026).
  const togglePin = (email) => { setCursor(-1); setPins((prev) => {
    const next = prev.includes(email) ? prev.filter((x) => x !== email) : [...prev, email];
    writePins(next); return next;
  }); };
  const toggleGroup = (key) => { setCursor(-1); setCollapsed((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n; }); };
  const goDepartment = (name) => {
    setLens('dept'); setQuick('all'); setQuery(''); setShowing(false); setCursor(-1);
    setCollapsed((prev) => { const n = new Set(prev); n.delete(name); return n; });
  };

  const onListKey = (e) => {
    if (!flat.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const i = cursor < 0 ? flat.indexOf(selected) : cursor;
      const next = e.key === 'ArrowDown' ? Math.min(flat.length - 1, i + 1) : Math.max(0, i - 1);
      setCursor(next);
      listRef.current?.querySelector(`[data-email="${CSS.escape(flat[next])}"]`)?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && cursor >= 0) {
      e.preventDefault(); select(flat[cursor]);
    }
  };

  // PDF: anyone - it is the contact sheet of what they already see on screen
  // (Neil, 10/10). CSV stays a manager's tool: bulk, machine-readable data.
  const canExportCsv = can?.('manager');
  // The guarded writer (directory/lib.js), named with the viewer's own day -
  // the UTC day is already tomorrow after 4 PM Pacific.
  const exportCsv = () => downloadDirectoryCsv(`directory-${toDateInputValue(new Date())}.csv`, filtered);
  const [pdfBusy, setPdfBusy] = useState(false);
  const exportPdf = async () => {
    if (pdfBusy) return;
    setPdfBusy(true);
    try {
      const scope = [
        company ? `Company: ${companies.find((c) => c.id === company)?.name || company}` : '',
        office ? `Office: ${office}` : '',
        quick !== 'all' ? `Showing: ${QUICK.find(([k]) => k === quick)?.[1] || quick}` : '',
        query.trim() ? `Search: "${query.trim()}"` : '',
      ].filter(Boolean).join('  ·  ');
      const companyName = companies.length === 1 ? companies[0].name : (company ? companies.find((c) => c.id === company)?.name || '' : '');
      await exportDirectoryPdf({ people: filtered, companyName, scope });
    } catch (e) { setError(e?.message || 'Could not build the PDF.'); }
    finally { setPdfBusy(false); }
  };
  const canOpenPeople = !!(can?.('administrator') || myGrantedModules?.has('hr'));
  const canOpenTasks = !!(can?.('administrator') || myGrantedModules?.has('tasks'));
  const openTasks = (p) => openPersonTasks(p.email, p.name);
  const gaps = data?.gaps;
  const gapCount = gaps ? Object.values(gaps).reduce((n, arr) => n + arr.length, 0) : 0;

  // ── render ─────────────────────────────────────────────────────────────
  const showList = !mobile || !showing;
  const showProfile = !mobile || showing;

  // Embedded (Team), the tool buttons end the search line (see the render below).
  const tools = embedded ? (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      {gaps && (
        <button type="button" onClick={() => { setManaging((v) => !v); setGapsOpen(!managing); }} aria-pressed={managing} className="dir-tool" style={{
          display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
          border: `1px solid ${managing ? 'transparent' : NX.border}`, background: managing ? 'rgba(37,99,235,0.12)' : NX.surface,
          color: managing ? NX.blueInk : NX.ink, fontSize: 13, fontWeight: 600,
        }} title={managing ? 'Hide the directory completeness tools' : 'Directory completeness: who is missing a manager, title, photo or phone'}>
          <Settings2 size={14} /> {managing ? 'Done' : 'Manage'}
        </button>
      )}
      {managing && gaps && gapCount > 0 && (
        <button type="button" onClick={() => setGapsOpen((v) => !v)} aria-expanded={gapsOpen} className="dir-tool" style={{
          display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
          border: '1px solid rgba(217,119,6,0.35)', background: 'rgba(217,119,6,0.10)', color: 'var(--dk-amber-ink, #b45309)', fontSize: 13, fontWeight: 700,
        }}>
          <AlertTriangle size={14} /> {gapCount} to complete
        </button>
      )}
      {data && filtered.length > 0 && (
        <button type="button" onClick={exportPdf} disabled={pdfBusy} className="dir-tool" style={{
          display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
          border: `1px solid ${NX.border}`, background: NX.surface, color: NX.ink, fontSize: 13, fontWeight: 600, opacity: pdfBusy ? 0.6 : 1,
        }} title={`A printable contact sheet of the ${filtered.length} people shown, with the reporting line`}>
          <FileText size={14} /> {pdfBusy ? 'Building PDF…' : 'Export PDF'}
        </button>
      )}
      {canExportCsv && data && filtered.length > 0 && (
        <button type="button" onClick={exportCsv} className="dir-tool" style={{
          display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
          border: `1px solid ${NX.border}`, background: NX.surface, color: NX.ink, fontSize: 13, fontWeight: 600,
        }} title={`Export the ${filtered.length} people shown as CSV`}>
          <Download size={14} /> Export CSV
        </button>
      )}
    </div>
  ) : null;

  // The same search / lens / quick-filter block heads the list column and,
  // laid out in a row, the chart.
  const toolbar = (horizontal) => (
    <div style={{ padding: 12, borderBottom: `1px solid ${NX.border}`, display: 'flex', flexDirection: horizontal ? 'row' : 'column', flexWrap: horizontal ? 'wrap' : 'nowrap', alignItems: horizontal ? 'center' : 'stretch', gap: 9 }}>
      <div style={tools && !horizontal ? { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } : { display: 'contents' }}>
      <div style={{ position: 'relative', flex: horizontal ? '1 1 240px' : (tools ? '1 1 200px' : undefined), minWidth: horizontal ? 200 : (tools ? 0 : undefined), maxWidth: horizontal ? 380 : undefined }}>
        <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)', pointerEvents: 'none' }} />
        <input data-slash-search="" ref={searchRef} type="search" className="form-input" value={query} onChange={(e) => { setQuery(e.target.value); setCursor(-1); }}
          onKeyDown={onListKey} placeholder={chart ? 'Find someone on the chart…' : 'Search name, title, department, office…'} aria-label="Search people"
          style={{ width: '100%', paddingLeft: 30, paddingRight: query ? 30 : 12, fontSize: /* type-ok: iOS zooms a field under 16px */ mobile ? 16 : 13 }} />
        {query && (
          <button type="button" onClick={() => { setQuery(''); setCursor(-1); }} aria-label="Clear search" style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', border: 'none', background: 'none', color: NX.faint, cursor: 'pointer', padding: 4, display: 'flex' }}>
            <X size={14} />
          </button>
        )}
      </div>
      {tools && !horizontal && tools}
      </div>
      <div className="scroll-tabs" role="tablist" style={{ display: 'flex', gap: 2, background: NX.border2, borderRadius: 9, padding: 2, flex: horizontal ? '0 0 auto' : undefined }}>
        {LENSES.map(([k, lab, Icon]) => (
          <button key={k} type="button" role="tab" aria-selected={lens === k} onClick={() => { setLens(k); setCursor(-1); }} style={{
            flex: horizontal ? '0 0 auto' : 1, border: 'none', cursor: 'pointer', fontFamily: FONT, fontSize: 13, fontWeight: 700, padding: horizontal ? '6px 12px' : '6px 8px', borderRadius: 7,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, whiteSpace: 'nowrap',
            background: lens === k ? NX.surface : 'transparent', color: lens === k ? NX.ink : NX.dim, boxShadow: lens === k ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
          }}><Icon size={13} /> {lab}</button>
        ))}
      </div>
      <div className="scroll-tabs" style={{ display: 'flex', gap: 6, flex: horizontal ? '0 0 auto' : undefined }}>
        {QUICK.filter(([k]) => k !== 'pinned' || pins.length).map(([k, lab]) => (
          <button key={k} type="button" aria-pressed={quick === k} onClick={() => { setQuick(k); setCursor(-1); }} style={{
            fontFamily: FONT, fontSize: 12, fontWeight: 600, padding: '4px 10px', borderRadius: 999, whiteSpace: 'nowrap', cursor: 'pointer',
            border: `1px solid ${quick === k ? 'transparent' : NX.border}`, background: quick === k ? 'rgba(37,99,235,0.12)' : NX.surface, color: quick === k ? NX.blueInk : NX.dim,
          }}>{k === 'pinned' ? <Star size={11} style={{ verticalAlign: -1, marginRight: 4 }} /> : null}{lab}</button>
        ))}
      </div>
      {(companies.length > 1 || offices.length > 1) && (
        <div style={{ display: 'flex', gap: 6, flex: horizontal ? '0 0 auto' : undefined }}>
          {companies.length > 1 && (
            <FilterSelect value={company} onChange={(v) => { setCompany(v); setCursor(-1); }} label="Company" wrapStyle={{ flex: 1, minWidth: 0 }} style={{ width: horizontal ? 150 : '100%', fontSize: 13, padding: '5px 8px' }}>
              <option value="">All Companies</option>
              {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </FilterSelect>
          )}
          {offices.length > 1 && (
            <FilterSelect value={office} onChange={(v) => { setOffice(v); setCursor(-1); }} label="Office" wrapStyle={{ flex: 1, minWidth: 0 }} style={{ width: horizontal ? 150 : '100%', fontSize: 13, padding: '5px 8px' }}>
              <option value="">All Offices</option>
              {offices.map((o) => <option key={o} value={o}>{o}</option>)}
            </FilterSelect>
          )}
        </div>
      )}
      {data && dirFiltered && (
        <FilterCount shown={filtered.length} total={people.length} one="person" many="people" filtered onClear={clearDirFilters} />
      )}
      {tools && horizontal && <div style={{ marginLeft: 'auto' }}>{tools}</div>}
    </div>
  );

  // One contact card whichever lens found the person. Its column is capped at
  // a readable width (below); a wide monitor's extra space goes to the list.
  const profile = (
    <div>
      {missing ? (
        <div style={{ textAlign: 'center', padding: 40, color: 'var(--muted)' }}>
          <div style={{ fontWeight: 600, color: 'var(--ink)', marginBottom: 4 }}>Not in your directory</div>
          <div style={{ fontSize: 13 }}>That person is not listed for you, or is no longer with the company.</div>
        </div>
      ) : (
        <ProfilePanel person={person} people={people} byEmail={byEmail} me={(myEmail || '').toLowerCase()} pinned={pins}
          onPin={togglePin} onSelect={select} onBack={() => setShowing(false)} onDepartment={goDepartment} mobile={mobile}
          onViewChart={chart ? null : (p) => { setLens('chart'); setCursor(-1); select(p.email); }}
          canOpenPeople={canOpenPeople} onOpenPeople={(p) => openPersonProfile(p.email)}
          canOpenTasks={canOpenTasks} onOpenTasks={openTasks} />
      )}
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18, fontFamily: FONT }}>
      {/* Embedded in Team: no header row of its own - the tool buttons (Manage, the exports) end
          the directory's search line inside the list (Neil, 12/09/2026; before, they rode
          Team's tab row through a portal and stood on a row by themselves). */}
      {embedded ? null : (
      <div className="view-header" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div className="view-title-group">
          <PageTrail title="Directory" />
          <h2>Directory</h2>
          <p>{data ? (dirFiltered ? `${filtered.length} of ${people.length} people` : `${people.length} ${people.length === 1 ? 'person' : 'people'}`) : 'Find and reach anyone in the company'}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {gaps && (
            <button type="button" onClick={() => { setManaging((v) => !v); setGapsOpen(!managing); }} aria-pressed={managing} className="dir-tool" style={{
              display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
              border: `1px solid ${managing ? 'transparent' : NX.border}`, background: managing ? 'rgba(37,99,235,0.12)' : NX.surface,
              color: managing ? NX.blueInk : NX.ink, fontSize: 13, fontWeight: 600,
            }} title={managing ? 'Hide the directory completeness tools' : 'Directory completeness: who is missing a manager, title, photo or phone'}>
              <Settings2 size={14} /> {managing ? 'Done' : 'Manage'}
            </button>
          )}
          {managing && gaps && gapCount > 0 && (
            <button type="button" onClick={() => setGapsOpen((v) => !v)} aria-expanded={gapsOpen} className="dir-tool" style={{
              display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
              border: '1px solid rgba(217,119,6,0.35)', background: 'rgba(217,119,6,0.10)', color: 'var(--dk-amber-ink, #b45309)', fontSize: 13, fontWeight: 700,
            }}>
              <AlertTriangle size={14} /> {gapCount} to complete
            </button>
          )}
          {data && filtered.length > 0 && (
            <button type="button" onClick={exportPdf} disabled={pdfBusy} className="dir-tool" style={{
              display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
              border: `1px solid ${NX.border}`, background: NX.surface, color: NX.ink, fontSize: 13, fontWeight: 600, opacity: pdfBusy ? 0.6 : 1,
            }} title={`A printable contact sheet of the ${filtered.length} people shown, with the reporting line`}>
              <FileText size={14} /> {pdfBusy ? 'Building PDF…' : 'Export PDF'}
            </button>
          )}
          {canExportCsv && data && filtered.length > 0 && (
            <button type="button" onClick={exportCsv} className="dir-tool" style={{
              display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 9, cursor: 'pointer', fontFamily: FONT,
              border: `1px solid ${NX.border}`, background: NX.surface, color: NX.ink, fontSize: 13, fontWeight: 600,
            }} title={`Export the ${filtered.length} people shown as CSV`}>
              <Download size={14} /> Export CSV
            </button>
          )}
        </div>
      </div>
      )}

      {managing && gapsOpen && gaps && <GapsPanel gaps={gaps} byEmail={byEmail} presenceOff={presenceOff} onClose={() => setGapsOpen(false)} onOpen={canOpenPeople ? (em) => openPersonProfile(em) : select} />}

      {error && !data && <ErrorBanner message={error} onRetry={() => load(false, true)} />}
      {error && data && <ErrorBanner message={error} onRetry={() => setError('')} />}

      {!data && !error ? <LoadingState label="Loading the directory…" /> : data && (
        <div className="dash-card" style={{ padding: 0, overflow: 'hidden' }}>
          {chart ? (
            // Org Chart: toolbar across the top, the chart below taking the
            // width, the contact card in a column on the right once someone
            // is picked (on a phone it replaces the chart, as in the lists).
            <>
              {showList && toolbar(true)}
              <div style={{ display: 'grid', gridTemplateColumns: mobile || !(person || missing) ? '1fr' : 'minmax(0, 1fr) minmax(320px, 400px)', minHeight: 560 }}>
                {showList && (
                  <OrgChartLens people={base} query={query} me={(myEmail || '').toLowerCase()} selected={selected} onSelect={select} mobile={mobile} canOpenPeople={canOpenPeople} />
                )}
                {showProfile && (person || missing) && (
                  <div style={{ borderLeft: mobile ? 'none' : `1px solid ${NX.border}`, padding: mobile ? 16 : '10px 22px 22px', minWidth: 0, overflowY: 'auto', maxHeight: mobile ? 'none' : 'calc(100vh - 200px)' }}>
                    {!mobile && (
                      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 2 }}>
                        <button type="button" onClick={() => setSelected('')} aria-label="Close contact card" title="Close" style={{ border: 'none', background: 'none', color: NX.faint, cursor: 'pointer', padding: 6, display: 'flex', borderRadius: 8 }}>
                          <X size={16} />
                        </button>
                      </div>
                    )}
                    {profile}
                  </div>
                )}
              </div>
            </>
          ) : (
          // The list is a bounded column and the contact card takes the rest
          // (Neil, 11/04/2026 - supersedes the 10/13 rule that widened the list
          // with every extra pixel). 480px keeps name, title and pills on a row.
          <div style={{ display: 'grid', gridTemplateColumns: mobile ? '1fr' : 'minmax(340px, 480px) minmax(0, 1fr)', minHeight: 560 }}>
            {showList && (
              <div style={{ borderRight: mobile ? 'none' : `1px solid ${NX.border}`, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                {toolbar(false)}

                <div ref={listRef} onKeyDown={onListKey} tabIndex={-1} style={{ overflowY: 'auto', maxHeight: mobile ? 'none' : 'calc(100vh - 300px)', minHeight: 300 }}>
                  {filtered.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: '40px 16px', color: 'var(--muted)' }}>
                      <Users size={26} style={{ opacity: 0.4, marginBottom: 10 }} />
                      <div style={{ fontWeight: 600, color: 'var(--ink)', marginBottom: 4 }}>No one matches</div>
                      <div style={{ fontSize: 13 }}>{searching ? 'Try fewer words, or a department or office name.' : 'Nothing to show for this filter.'}</div>
                    </div>
                  ) : (
                    <>
                      {pinnedRows.length > 0 && (
                        <GroupHead icon={Star} name="Pinned" count={pinnedRows.length} open onToggle={null} />
                      )}
                      {pinnedRows.map((p) => <PersonRow key={`pin-${p.email}`} flip={`pin:${p.email}`} p={p} me={myEmail} active={p.email === selected} focused={flat[cursor] === p.email} onSelect={select} mobile={mobile} />)}
                      {(lens === 'dept' || searching) ? groups.map((g) => {
                        const open = searching || !collapsed.has(g.name);
                        return (
                          <div key={g.name}>
                            <GroupHead name={g.name} count={g.people.length} open={open} onToggle={searching ? null : () => toggleGroup(g.name)} />
                            {open && g.people.map((p) => <PersonRow key={p.email} p={p} me={myEmail} active={p.email === selected} focused={flat[cursor] === p.email} onSelect={select} mobile={mobile} />)}
                          </div>
                        );
                      }) : tree.map((n) => <TreeNode key={n.person.email} node={n} me={myEmail} selected={selected} focused={flat[cursor]} collapsed={collapsed} onToggle={toggleGroup} onSelect={select} mobile={mobile} />)}
                    </>
                  )}
                </div>
              </div>
            )}

            {showProfile && (
              <div style={{ padding: mobile ? 16 : 22, minWidth: 0, overflowY: 'auto', maxHeight: mobile ? 'none' : 'calc(100vh - 200px)' }}>
                {/* Capped so a very wide screen does not stretch the card into an empty sheet. */}
                <div style={{ maxWidth: mobile || !(person || missing) ? 'none' : 760 }}>{profile}</div>
              </div>
            )}
          </div>
          )}
        </div>
      )}
    </div>
  );
}

function GroupHead({ icon: Icon, name, count, open, onToggle }) {
  const Chev = open ? ChevronDown : ChevronRight;
  return (
    <button type="button" onClick={onToggle || undefined} disabled={!onToggle} style={{
      width: '100%', display: 'flex', alignItems: 'center', gap: 7, padding: '8px 12px', border: 'none', borderBottom: `1px solid ${NX.border}`,
      background: NX.surface2, color: NX.ink, fontFamily: FONT, fontSize: 12, fontWeight: 800, letterSpacing: '.02em', cursor: onToggle ? 'pointer' : 'default',
      textAlign: 'left', position: 'sticky', top: 0, zIndex: 1,
    }}>
      {onToggle ? <Chev size={13} style={{ color: NX.faint }} /> : Icon ? <Icon size={12} style={{ color: 'var(--dk-amber-ink, #d97706)' }} /> : null}
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
      <span style={{ color: NX.faint, fontWeight: 600 }}>{count}</span>
    </button>
  );
}

function PersonRow({ p, me, active, focused, onSelect, depth = 0, mobile = false, flip }) {
  // A phone row keeps Chat and Call (Teams first); Email and the rest are one
  // tap away on the card. Three buttons plus tree indentation left no room
  // for the name at 390px.
  const step = mobile ? 14 : 22;
  const pills = <StatusPills p={p} />;   // beside the name on a desktop, after the title on a phone
  return (
    <div data-email={p.email} data-flip={flip || p.email} className={`dir-row${active ? ' is-active' : ''}${focused ? ' is-focused' : ''}`}
      role="button" tabIndex={0} onClick={() => onSelect(p.email)}
      // The row answers its own Enter: left to bubble, the list's key handler
      // would open whoever the arrow-key cursor stands on instead. A key on
      // one of the row's links (Chat, Call, Email) is the link's own - the row
      // used to take it and open the card (People review, 12/29/2026).
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.stopPropagation();
        if (e.target !== e.currentTarget) return;
        e.preventDefault(); onSelect(p.email);
      }}
      style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', paddingLeft: 12 + depth * step, borderBottom: `1px solid ${NX.border}`, cursor: 'pointer', minWidth: 0, minHeight: 52 }}>
      <Avatar p={p} size={34} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
            {p.name}{p.email === (me || '').toLowerCase() && <span style={{ color: NX.faint, fontWeight: 500 }}> (you)</span>}<TierMark tier={p.tier} size={13} /><RoleBadge role={p.departmentRole} />
          </span>
          {!mobile && pills}
        </div>
        <div style={{ fontSize: 12, color: NX.dim, display: 'flex', gap: 6, alignItems: 'center', minWidth: 0, overflow: 'hidden' }}>
          {/* The title always has its line (Neil, 10/13). On a phone the
              status pills follow it there instead of the name line, so the
              row still says whether they are on shift before you call. */}
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.jobTitle || p.email}</span>
          {mobile && pills}
        </div>
      </div>
      {/* Never on your own row or an outside guest's (CLAUDE.md, PersonActions rule). */}
      {p.email !== (me || '').toLowerCase() && !p.external && <div className="dir-row-actions" style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
        <a href={teamsChat(p.email)} target="_blank" rel="noreferrer" title="Chat on Teams" aria-label={`Chat with ${p.name} on Teams`} onClick={(e) => e.stopPropagation()} className="dir-mini teams"><MessageSquare size={14} /></a>
        <a href={teamsCall(p.email)} target="_blank" rel="noreferrer" title="Call on Teams" aria-label={`Call ${p.name} on Teams`} onClick={(e) => e.stopPropagation()} className="dir-mini teams"><Phone size={14} /></a>
        {!mobile && <a href={mailto(p.email)} target="_blank" rel="noreferrer" title="Email" aria-label={`Email ${p.name}`} onClick={(e) => e.stopPropagation()} className="dir-mini"><Mail size={14} /></a>}
      </div>}
    </div>
  );
}

function TreeNode({ node, me, selected, focused, collapsed, onToggle, onSelect, mobile }) {
  const key = `org:${node.person.email}`;
  const open = !collapsed.has(key);
  const has = node.children.length > 0;
  const step = mobile ? 14 : 22;
  return (
    <div>
      <div style={{ position: 'relative' }}>
        {has && (
          <button type="button" onClick={() => onToggle(key)} aria-label={open ? 'Collapse' : 'Expand'} aria-expanded={open} style={{
            position: 'absolute', left: 4 + node.depth * step, top: '50%', transform: 'translateY(-50%)', width: 16, height: 16, border: 'none',
            background: 'none', color: NX.faint, cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1,
          }}>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button>
        )}
        <PersonRow p={node.person} me={me} active={node.person.email === selected} focused={focused === node.person.email} onSelect={onSelect} depth={node.depth + (has || node.depth ? 0.6 : 0)} mobile={mobile} />
      </div>
      {has && open && node.children.map((c) => <TreeNode key={c.person.email} node={c} me={me} selected={selected} focused={focused} collapsed={collapsed} onToggle={onToggle} onSelect={onSelect} mobile={mobile} />)}
    </div>
  );
}

// HR's "what is still missing" list: each person links into their People
// profile (or their card, for someone who can see the gaps but not People).
const GAP_LABELS = {
  manager: 'No manager on record', department: 'No department', jobTitle: 'No job title', photo: 'No photo',
  officePhone: 'No phone number at all', departmentLead: 'Department without a lead',
};
function GapsPanel({ gaps, byEmail, presenceOff, onClose, onOpen }) {
  return (
    <div className="dash-card" style={{ padding: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <AlertTriangle size={15} style={{ color: 'var(--dk-amber-ink, #b45309)' }} />
        <div style={{ fontWeight: 700, flex: 1 }}>Directory Completeness</div>
        <button type="button" onClick={onClose} aria-label="Close" style={{ border: 'none', background: 'none', cursor: 'pointer', color: NX.faint, display: 'flex' }}><X size={16} /></button>
      </div>
      <div style={{ fontSize: 13, color: NX.dim, marginBottom: 12 }}>
        The directory is only as good as these fields. Titles, departments, offices and phones sync both ways with Microsoft 365; photos come from Entra automatically once a person has one there.
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
        {Object.entries(GAP_LABELS).map(([key, label]) => {
          const rows = gaps[key] || [];
          if (!rows.length) return null;
          return (
            <div key={key} style={{ border: `1px solid ${NX.border}`, borderRadius: 10, padding: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>{label} <span style={{ color: NX.faint, fontWeight: 600 }}>{rows.length}</span></div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 160, overflowY: 'auto' }}>
                {rows.map((em) => key === 'departmentLead' ? (
                  <div key={em} style={{ fontSize: 13, color: NX.ink }}>{em}</div>
                ) : (
                  <button key={em} type="button" onClick={() => onOpen(em)} style={{ textAlign: 'left', border: 'none', background: 'none', padding: '2px 0', fontFamily: FONT, fontSize: 13, color: NX.primaryInk, cursor: 'pointer' }}>
                    {byEmail.get(em)?.name || em}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {!Object.keys(GAP_LABELS).some((k) => (gaps[k] || []).length) && <div style={{ fontSize: 13, color: NX.dim }}>Everything is filled in.</div>}
      <div style={{ fontSize: 12, color: NX.faint, marginTop: 10, display: 'flex', alignItems: 'center', gap: 6 }}><MapPin size={12} /> Department heads are set in Settings &gt; Companies &gt; the company &gt; Departments.</div>
      {/* Only administrators are sent the reason; everyone else just sees no Teams status. */}
      {presenceOff && (
        <div style={{ fontSize: 12, color: NX.dim, marginTop: 8, padding: '8px 10px', borderRadius: 8, background: NX.surface2, border: `1px solid ${NX.border}` }}>
          <strong style={{ color: NX.ink }}>Teams status is off.</strong> {presenceOff}
        </div>
      )}
    </div>
  );
}
