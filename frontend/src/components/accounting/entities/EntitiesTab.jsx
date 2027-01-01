import { pacificToday } from '../../../lib/pacificToday';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api';
import { SkeletonBlocks } from '../../AsyncState';
import { FS } from '../../../lib/typeScale';
import { formatDate } from '../../../lib/datetime';
import Amount from '../Amount';
import { BarSearchSlot, ColumnResizer } from '../reportControls';
import { useColumnWidths } from '../tableHooks';
import { requestStatement } from '../drill';
import StructureChart from './StructureChart';
import { wholeGraph } from './structureModel';
import { isPerson, lookLikePerson, stateName } from './entityWords';
import PeopleReviewSheet from './PeopleReviewSheet';

// Accounting > Entities (Neil, 11/17/2026, plan https://claude.ai/artifact/JZmUfATX7NvH2Qq4kAkJb1).
// The list: one row per legal entity with its locations folded under it -
// the legal record (type, where and when formed, status), who owns it, its
// deal in Investor Relations and its live cash, liabilities and book equity.
// Structure draws the same entities as one legal structure chart, from the
// top owners down. A row or a shape opens the entity (`entity-<code>`); a
// figure opens that entity's Balance Sheet on the same day, where every line
// drills on to its ledger lines (Neil, 12/10/2026).
//
// People and companies (Neil, 12/17/2026): a person or a married couple whose
// own books are in Intacct is an entity too - People stands as its own section
// above Companies, with who they are and the state they live in, and a name that
// reads as a person with no type yet is OFFERED once (Review Them), never marked
// by itself. A row leads with its name; the code is the quiet line under it.

export const ENTITY_SUB = 'entity-';
const NARROW = { type: 84, formed: 84, owned: 96, deal: 76 };
const STATUS_WORDS = { active: 'Active', inactive: 'Inactive', dissolved: 'Dissolved', sold: 'Sold' };
const FIGS = [
  { key: 'cash', label: 'Cash', width: 130, num: true },
  { key: 'liabilities', label: 'Liabilities', width: 140, num: true },
  { key: 'equity', label: 'Book Equity', width: 140, num: true },
];
const COLS = [
  { key: 'name', label: 'Name', width: 300 },
  { key: 'type', label: 'Type', width: 230 },
  { key: 'formed', label: 'Formed', width: 130 },
  { key: 'owned', label: 'Owned By', width: 200 },
  { key: 'deal', label: 'Deal', width: 150 },
  ...FIGS,
];
const PEOPLE_COLS = [
  { key: 'name', label: 'Name', width: 300 },
  { key: 'who', label: 'Who', width: 300 },
  { key: 'home', label: 'Lives In', width: 100 },
  { key: 'owns', label: 'Owns', width: 130 },
  ...FIGS,
];

const matches = (r, words) => {
  if (!words.length) return true;
  const hay = [r.code, r.name, r.booksName, r.legalName, r.typeLine, r.formedState, r.einLast4, r.ownedBy, r.deal?.name, STATUS_WORDS[r.status]].join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
};

export default function EntitiesTab({ onOpen }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [graph, setGraph] = useState(null);
  const [figures, setFigures] = useState({});
  const [figuresDay, setFiguresDay] = useState('');
  const [q, setQ] = useState('');
  const [view, setView] = useState('list');
  const [showLocations, setShowLocations] = useState(false);
  const [showEnded, setShowEnded] = useState(false);
  const [top, setTop] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [tick, setTick] = useState(0);
  const cols = useColumnWidths('entities-list-v2', Object.fromEntries(COLS.map((c) => [c.key, c.width])), { min: 70 });
  const pcols = useColumnWidths('entities-people', Object.fromEntries(PEOPLE_COLS.map((c) => [c.key, c.width])), { min: 70 });

  useEffect(() => {
    let alive = true;
    api.getLegalEntities().then((d) => { if (alive) setData(d); }).catch((e) => { if (alive) setError(e?.message || 'Could not read the entities.'); });
    return () => { alive = false; };
  }, [tick]);
  useEffect(() => {
    if (view !== 'structure' || graph) return undefined;
    let alive = true;
    api.getLegalEntityStructure().then((g) => { if (alive) setGraph(g); }).catch((e) => { if (alive) setGraph({ nodes: [], edges: [], error: e?.message || 'Could not read the structure.' }); });
    return () => { alive = false; };
  }, [view, graph]);

  const rows = useMemo(() => data?.entities || [], [data]);
  const legal = useMemo(() => rows.filter((r) => r.kind === 'entity'), [rows]);
  // Names that read as a person, with no type recorded yet - offered, never marked by themselves.
  const maybePeople = useMemo(() => legal.filter((r) => !r.entityType && lookLikePerson(r.booksName || r.name))
    .map((r) => ({ ...r, suggested: lookLikePerson(r.booksName || r.name) })), [legal]);
  // 12/10/2026 (UI/UX pass, step 5): a column with nothing in it yet starts at
  // its heading's width. Type, Formed, Owned By and Deal were empty on all 257
  // entities and pushed Cash, Liabilities and Book Equity off the right edge.
  // A width the person dragged wins, and so does the first value typed.
  const blank = useMemo(() => ({
    type: !legal.some((r) => r.typeLine), formed: !legal.some((r) => r.formedState || r.formedOn),
    owned: !legal.some((r) => r.ownedBy), deal: !legal.some((r) => r.deal),
  }), [legal]);
  const widthOf = (c) => { const w = cols.width(c.key); return blank[c.key] && w === c.width ? NARROW[c.key] : w; };
  const pwidthOf = (c) => pcols.width(c.key);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = useMemo(() => {
    const ended = (r) => ['dissolved', 'sold'].includes(r.status);
    const keep = legal.filter((r) => (showEnded || !ended(r)) && matches(r, words));
    const locs = rows.filter((r) => r.kind === 'location');
    const out = [];
    keep.forEach((r) => {
      out.push(r);
      if (showLocations) locs.filter((l) => l.parentCode === r.code).forEach((l) => out.push(l));
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legal, rows, showLocations, showEnded, q]);

  // Live figures for the entities on screen, a few at a time (one cached read each).
  const wanted = useMemo(() => shown.filter((r) => r.kind === 'entity').map((r) => r.code).filter((c) => !(c in figures)).slice(0, 40), [shown, figures]);
  useEffect(() => {
    if (view !== 'list' || !wanted.length) return undefined;
    let alive = true;
    const t = setTimeout(() => {
      setFigures((f) => ({ ...f, ...Object.fromEntries(wanted.map((c) => [c, f[c] || null])) }));
      api.getLegalEntityFigures(wanted)
        .then((d) => { if (!alive) return; setFigures((f) => ({ ...f, ...(d?.figures || {}) })); if (d?.asOf) setFiguresDay(d.asOf); })
        .catch(() => { if (alive) setFigures((f) => ({ ...f, ...Object.fromEntries(wanted.map((c) => [c, { error: 'Not read' }])) })); });
    }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [wanted, view]);

  const chart = useMemo(() => {
    if (!graph?.nodes) return null;
    return wholeGraph(graph, { tops: top ? [`e:${top}`] : null, properties: true });
  }, [graph, top]);

  // The ledger search keeps its place at the right end of the line (12/09/2026), even when the list could not be read.
  if (error) return <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}><p role="alert" style={{ flex: 1, minWidth: 0, margin: 0, color: 'var(--danger, #dc2626)', fontSize: FS.body }}>{error}</p><BarSearchSlot /></div>;
  if (!data) return <SkeletonBlocks count={4} />;

  const ended = legal.filter((r) => ['dissolved', 'sold'].includes(r.status)).length;
  const deals = legal.filter((r) => r.deal).length;
  const notRecorded = legal.filter((r) => !r.recorded).length;
  const people = legal.filter((r) => isPerson(r.person || r.entityType));
  const couples = people.filter((r) => (r.person || r.entityType) === 'joint').length;
  const locCount = rows.length - legal.length;
  const open = (code) => onOpen?.(code);
  const balanceSheet = (ev, code) => {
    ev.stopPropagation();
    const to = figuresDay || pacificToday();
    requestStatement({ entities: [code], from: `${to.slice(0, 4)}-01-01`, to, report: 'balance-sheet' });
  };
  const FIG_WORDS = { cash: 'cash', liabilities: 'liabilities', bookEquity: 'book equity' };
  const shownPeople = shown.filter((r) => isPerson(r.person || r.entityType) || (r.kind === 'location' && people.some((p) => p.code === r.parentCode)));
  const shownCompanies = shown.filter((r) => !shownPeople.includes(r));
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  const nameCell = (r) => {
    const loc = r.kind === 'location';
    const endedRow = ['dissolved', 'sold'].includes(r.status);
    return (
      <td>
        <span className="ent-name">{r.name || r.code}</span>
        {endedRow && <span style={{ color: 'var(--text-secondary)' }}> - {STATUS_WORDS[r.status]}</span>}
        <span className="ent-code">{loc ? `${r.code} - location of ${r.parentCode}` : r.code}</span>
      </td>
    );
  };
  const figCells = (r) => ['cash', 'liabilities', 'bookEquity'].map((k) => {
    const f = figures[r.code];
    return (
      <td key={k} className="acct-num">
        {r.kind === 'location' ? '' : f === undefined ? '' : f === null ? <span className="ent-muted">...</span> : f.error ? <span className="ent-muted" title={f.error}>Not read</span> : Math.abs(Number(f[k]) || 0) < 0.005 ? <Amount value={f[k]} zero="dash" />
          : <button type="button" className="acct-drill" aria-label={`Balance Sheet behind the ${FIG_WORDS[k]} of ${r.name}`} title="Open the Balance Sheet"
            onClick={(ev) => balanceSheet(ev, r.code)} onKeyDown={(ev) => ev.stopPropagation()}><Amount value={f[k]} zero="dash" /></button>}
      </td>
    );
  });
  const rowProps = (r) => ({ key: r.code, className: r.kind === 'location' ? 'ent-loc' : undefined, tabIndex: 0, onClick: () => open(r.code),
    onKeyDown: (e) => { if (e.key === 'Enter') open(r.code); }, 'aria-label': `Open ${r.name}` });
  const head = (list, width, widths) => (
    <thead>
      <tr>
        {list.map((c) => (
          <th key={c.key} scope="col" className={c.num ? 'acct-num' : undefined} style={{ width: width(c) }}>
            {c.label}<ColumnResizer {...widths.resizer(c.key, c.label)} />
          </th>
        ))}
      </tr>
    </thead>
  );
  const peopleTable = (
    <div className="ent-table-wrap">
      <table className="ent-table" style={{ minWidth: PEOPLE_COLS.reduce((s, c) => s + pwidthOf(c), 0) }}>
        {head(PEOPLE_COLS, pwidthOf, pcols)}
        <tbody>
          {shownPeople.map((r) => (r.kind === 'location' ? (
            <tr {...rowProps(r)}>{nameCell(r)}<td /><td /><td />{figCells(r)}</tr>
          ) : (
            <tr {...rowProps(r)}>
              {nameCell(r)}
              <td>{r.person === 'joint' && (r.people || []).length ? r.people.join(' and ') : <span className="ent-muted">{r.person === 'joint' ? 'Married Couple' : 'Individual'}</span>}</td>
              <td>{stateName(r.formedState)}</td>
              <td>{r.owns ? plural(r.owns, 'entity', 'entities') : ''}</td>
              {figCells(r)}
            </tr>
          )))}
        </tbody>
      </table>
    </div>
  );
  const companyTable = (
    <div className="ent-table-wrap">
      <table className="ent-table" style={{ minWidth: COLS.reduce((s, c) => s + widthOf(c), 0) }}>
        {head(COLS, widthOf, cols)}
        <tbody>
          {shownCompanies.map((r) => {
            const loc = r.kind === 'location';
            return (
              <tr {...rowProps(r)}>
                {nameCell(r)}
                {/* The sentence over the table counts the entities with no legal record; a row says it with a dash. */}
                <td className="ent-muted">{loc ? '' : r.typeLine || <span title="Not set yet">-</span>}</td>
                <td>{[r.formedState, r.formedOn ? formatDate(r.formedOn) : ''].filter(Boolean).join(' ')}</td>
                <td>{r.ownedBy}</td>
                <td>{r.deal ? <span className="ent-green">{r.deal.name}</span> : ''}</td>
                {figCells(r)}
              </tr>
            );
          })}
          {!shownCompanies.length && <tr><td colSpan={COLS.length} className="ent-muted" style={{ padding: 16 }}>{q ? 'No company matches that search.' : 'No companies.'}</td></tr>}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="ent-page">
      <div className="ent-toolbar">
        <input className="form-input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, entity, state, EIN ending"
          aria-label="Search entities" style={{ maxWidth: 300 }} />
        <div className="ent-seg" role="group" aria-label="Show as">
          <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}>List</button>
          <button type="button" aria-pressed={view === 'structure'} onClick={() => setView('structure')}>Structure</button>
        </div>
        {view === 'list' ? (
          <>
            <label className="ent-check"><input type="checkbox" checked={showLocations} onChange={(e) => setShowLocations(e.target.checked)} /> Show Locations</label>
            {ended > 0 && <label className="ent-check"><input type="checkbox" checked={showEnded} onChange={(e) => setShowEnded(e.target.checked)} /> Show Dissolved and Sold</label>}
          </>
        ) : (
          <label className="ent-check">Start From
            <select className="form-input" value={top} onChange={(e) => setTop(e.target.value)} style={{ marginLeft: 8, width: 'auto', maxWidth: 260 }}>
              <option value="">Every entity</option>
              {legal.map((r) => <option key={r.code} value={r.code}>{r.name} ({r.code})</option>)}
            </select>
          </label>
        )}
        {/* The ledger search docks at the right end of this row (12/06/2026, One Page Frame). */}
        <span style={{ marginLeft: 'auto', display: 'inline-flex' }}><BarSearchSlot /></span>
      </div>
      <p className="ent-summary">
        {people.length > 0
          ? [plural(legal.length - people.length, 'company', 'companies'), people.length - couples ? plural(people.length - couples, 'person', 'people') : '',
            couples ? plural(couples, 'married couple', 'married couples') : ''].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1')
          : plural(legal.length, 'legal entity', 'legal entities')}
        {locCount > 0 && `, with ${plural(locCount, 'location', 'locations')} under them`}
        {deals > 0 && ` - ${deals} ${deals === 1 ? 'is a deal' : 'are deals'} in Investor Relations`}
        {notRecorded > 0 && ` - ${notRecorded} without a legal record yet`}
        {data.limited && ' - only the entities your accounting access includes'}
      </p>
      {maybePeople.length > 0 && data.canEdit && (
        <p className="ent-summary" style={{ marginTop: -4 }}>
          <span style={{ color: 'var(--text-primary)' }}>{plural(maybePeople.length, 'entity looks', 'entities look')} like {maybePeople.length === 1 ? 'a person' : 'people'}</span>
          {' '}- {maybePeople.slice(0, 4).map((r) => r.name).join(', ')}{maybePeople.length > 4 ? ` and ${maybePeople.length - 4} more` : ''}.{' '}
          <button type="button" className="ent-link" onClick={() => setReviewing(true)}>Review Them</button>
        </p>
      )}

      {view === 'list' ? (
        shownPeople.length > 0 ? (
          <>
            <h3 className="ent-section">People</h3>
            {peopleTable}
            <h3 className="ent-section" style={{ marginTop: 26 }}>Companies</h3>
            {companyTable}
          </>
        ) : companyTable
      ) : !graph ? <SkeletonBlocks count={3} /> : graph.error ? <p role="alert" className="ent-muted">{graph.error}</p> : (
        <>
          <p className="ent-muted" style={{ fontSize: FS.body, margin: '0 0 8px' }}>
            Owners above what they own, the membership or ownership percentage on each line. Dashed lines are management agreements.
            {!graph.seesInvestors && ' Investor names need Investor Relations access, so a deal\'s members are counted together.'}
          </p>
          <StructureChart graph={chart} title="Structure of every entity" fileName={top ? `structure-${top}` : 'structure'}
            onOpen={(n) => {
              if (n.kind === 'entity') open(n.code);
              else if (n.kind === 'property') window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'property-asset', sub: `a:${encodeURIComponent(n.assetId)}:property` } }));
            }}
            empty={<p className="ent-muted">No ownership is recorded yet. Open an entity and add its owners, or link its deal in Investor Relations.</p>} />
          {chart?.loose?.length > 0 && (
            <p className="ent-muted" style={{ fontSize: FS.body, marginTop: 12 }}>
              No owners recorded yet: {chart.loose.map((n, i) => (
                <span key={n.id}>{i > 0 && ', '}<button type="button" className="ent-link" onClick={() => open(n.code)}>{n.label}</button></span>
              ))}
            </p>
          )}
        </>
      )}
      {reviewing && <PeopleReviewSheet rows={maybePeople} entities={legal} onClose={() => setReviewing(false)} onSaved={() => { setReviewing(false); setTick((t) => t + 1); }} />}
    </div>
  );
}
