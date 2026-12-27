// Operations tabs. Each answers one question:
//   Overview    - how are the facilities doing, and which one needs a look
//   Collections - who owes what, how old is it, is money coming in
//   Units       - where is the empty space and the pricing room
//   Worklist    - what does someone on site need to do ("Facility Tasks" in the menu, Cubby's name)
// `data` is one block from model.combine (a single facility or several);
// `facilities` is always the full list, for the side-by-side pieces.
//
// Every figure leads somewhere: a KPI opens the list behind it (`go(tab,
// section, filter)` - another tab if that is where the list lives), a chart
// bar filters or narrows, and a tenant's name opens them in Cubby.
import { useEffect } from 'react';
import { ExternalLink, X } from 'lucide-react';
import OpsGrid from './OpsGrid';
import { formatDate } from '../lib/datetime';
import { mergeAttention } from './facilityPlaces';
import { AGING, LEAD_STATUS, OFF_MARKET_REASON, agingLabel, attentionItems, collectionSeries, count, historyWindow, money, pastDueTrend, pct, periodStats, tidy } from './model';
import { mailboxOccupancy, rentedAll, storageOccupancy, storageRent } from './occupancy';
import { storeHoursCell } from './storeHours';
import { isThirdParty } from './thirdParty';
import { AgingChart, CollectionsChart, Legend, MovesChart, PastDueTrendChart, RentedTrendChart, UnitMixChart } from './charts';

// "12.4% of a month's rent" - or nothing when there is no whole to take a
// share of, never "- of a month's rent" (phone review, 11/13/2026).
const share = (p, words) => (p === '-' ? '' : `${p} ${words}`);

// The page's figures read as words (Neil, 11/17/2026: no stat tiles): one lead
// sentence, one quiet line under it. A part is plain text or [text, where it
// goes, onClick] - a figure that opens the list behind it.
function Said({ part }) {
  if (!Array.isArray(part)) return part;
  const [text, to, onClick] = part;
  return <button type="button" className="ops-said" onClick={onClick} aria-label={`${text}. ${to}`} title={to}>{text}</button>;
}
function Headline({ lead, rest = [] }) {
  const quiet = rest.filter(Boolean);
  return (
    <div className="ops-headline">
      <p className="ops-headline-lead">{lead.filter(Boolean).map((x, i) => <span key={i}><Said part={x} /></span>)}</p>
      {quiet.length > 0 && (
        <p className="ops-headline-rest">{quiet.map((x, i) => <span key={i}>{i > 0 && <span aria-hidden="true"> - </span>}<Said part={x} /></span>)}</p>
      )}
    </div>
  );
}

const Head = ({ title, sub, right }) => (
  <div className="ops-sec-head">
    <h3 className="ops-sec-title">{title}</h3>
    {sub && <span className="ops-sec-sub">{sub}</span>}
    {right}
  </div>
);

// `id` is what a figure scrolls to; the section it lands on is lit for a moment.
// A section is a title over a hairline, never a box (Neil, 11/17/2026).
function Card({ id, focus, title, sub, right, children }) {
  const lit = focus && focus.section === id;
  return (
    <section className={`ops-sec${lit ? ' ops-lit' : ''}`} id={id ? `ops-${id}` : undefined} key={lit ? focus.n : undefined}>
      <Head title={title} sub={sub} right={right} />
      {children}
    </section>
  );
}

// A section that is one table: its title shares the line with the table's own
// search, Columns and Export. With no rows it is one quiet line.
function TableCard({ id, focus, title, sub, right, rows, empty, ...table }) {
  const lit = focus && focus.section === id;
  return (
    <section className={`ops-sec${lit ? ' ops-lit' : ''}`} id={id ? `ops-${id}` : undefined} key={lit ? focus.n : undefined}>
      {rows.length
        ? <Rows id={id} title={title} rows={rows} head={<Head title={title} sub={sub} right={right} />} {...table} />
        : <p className="ops-sec-none"><span className="ops-sec-title">{title}</span> {empty}{right}</p>}
    </section>
  );
}

// Bring the section a KPI pointed at into view - on arrival at a tab, and
// again each time something on the same tab points somewhere new.
function useScrollTo(focus) {
  useEffect(() => {
    if (!focus?.section) return;
    document.getElementById(`ops-${focus.section}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [focus?.section, focus?.n]);
}

const CubbyLink = ({ url }) => (url
  ? <a className="ops-link" href={url} target="_blank" rel="noopener noreferrer">Open in Cubby <ExternalLink size={12} aria-hidden="true" /></a>
  : null);

// A tenant's name is itself the way into Cubby.
const Tenant = ({ row, fallback = '-' }) => (row.url && row.tenant
  ? <a className="ops-name" href={row.url} target="_blank" rel="noopener noreferrer" title="Open this tenant in Cubby">{row.tenant}</a>
  : (row.tenant || fallback));

// A state is words in its own color, never a pill (Neil, 11/17/2026).
const badge = (tone, text) => <span className={`ops-tone${tone ? ` is-${tone}` : ''}`}>{text}</span>;

// Everything typed on a row that a person might search for: unit, tenant,
// facility, unit type, task title, reason. Links and ids are left out.
const SEARCH_KEYS = ['unit', 'tenant', 'facility', 'type', 'name', 'shortName', 'title', 'reason', 'note', 'source', 'status'];
const haystack = (r) => SEARCH_KEYS.map((k) => (typeof r[k] === 'string' ? r[k] : '')).join(' ').toLowerCase();

// A table that never makes the page longer: `limit` rows at a time with a
// pager, and a search box once there is more than one page (402 off-market
// units are found by typing the unit, not by scrolling). `columns` is
// [{ head, cell, num }]; a column with `when: false` is left out. Since the
// Oct 28 2026 call (B5 / B6 / B8) it is OpsGrid: the same Columns, sort,
// filters, frozen header and Export as every table in the module, kept per
// person under `id`.
function Rows({ id, title, columns, rows, empty, limit = 8, label = 'rows', head = null, tableKey }) {
  return <OpsGrid tableKey={tableKey || `tabs:${id || label}`} head={head} title={title || label} columns={columns} rows={rows} empty={empty} limit={limit} label={label}
    searchText={haystack} />;
}

// Rented / vacant / off-market as one thin bar, sized for a table cell.
function MixBar({ rented, vacant, off }) {
  const parts = [[rented, 'var(--ops-s1)'], [vacant, 'var(--ops-s2)'], [off, 'var(--ops-neutral)']].filter(([n]) => n > 0);
  return (
    <div className="ops-bar" role="img" aria-label={`${rented} rented, ${vacant} vacant, ${off} off market`}>
      {parts.map(([n, color]) => <span key={color} style={{ flex: n, background: color }} />)}
    </div>
  );
}

// The saved daily history is Cubby's; a store another operator runs has none, and must not blank the line.
const cubbyIds = (list) => list.filter((f) => !isThirdParty(f)).map((f) => f.id);
const strong = (text) => <span style={{ fontWeight: 600 }}>{text}</span>;
const facilityCol = (many) => ({ head: 'Facility', cell: (r) => r.facility, when: many });

// ── Overview ──────────────────────────────────────────────────────────────────

// Needs Attention, one row a facility (in the list's own order) with everything
// about it on that row - so nothing is left off the end of a long list.
export function attentionByFacility(rows) {
  const by = new Map();
  for (const r of rows) by.set(r.facility, [...(by.get(r.facility) || []), r]);
  return [...by.entries()];
}

// The Dashboard is the person's own (Oct 28 2026 call with Neil, B2): every
// card has a key, the person picks which show and in what order (Customize,
// opsDashboard.jsx), and the choice is kept in their profile. DASH_CARDS is
// the library; DEFAULT_CARDS is the board before anyone customizes it - the
// same Overview as before. A full card spans the row, a half card shares it.
export const DASH_CARDS = [
  { key: 'kpis', label: 'Headline Figures', about: 'Occupancy, rent roll, past due, autopay and net move-ins.', size: 'full' },
  { key: 'tpm', label: 'TPM Stores', about: 'The stores another operator runs, from their reports.', size: 'full' },
  { key: 'units-by-facility', label: 'Units by Facility', about: 'Rented, vacant and off-market storage units per facility.', size: 'half' },
  { key: 'attention', label: 'Needs Attention', about: 'What is worth a look today.', size: 'full' },
  { key: 'rented-trend', label: 'Rented Units', about: 'Units rented at each month end.', size: 'half' },
  { key: 'moves-trend', label: 'Move-Ins and Move-Outs', about: 'By month.', size: 'half' },
  { key: 'scorecard', label: 'Facility Scorecard', about: 'One line per facility.', size: 'full' },
  // Cards from the other screens a person may add.
  { key: 'aging', label: 'Past Due by Age', about: 'The past-due balance in 30-day buckets.', size: 'half' },
  { key: 'collected', label: 'Collected', about: 'Successful payments over the period.', size: 'half' },
  { key: 'past-due-trend', label: 'Past-Due Balance Over Time', about: 'One point per day.', size: 'half' },
  { key: 'past-due', label: 'Tenants Past Due', about: 'Who owes, largest balance first.', size: 'full' },
  { key: 'failed', label: 'Failed Payments', about: 'Declined or returned payments.', size: 'half' },
  { key: 'unit-types', label: 'Unit Types', about: 'Occupancy and empty rent by unit type.', size: 'full' },
  { key: 'below-street', label: 'Tenants Under Street Rate', about: 'Rent-increase candidates.', size: 'half' },
  { key: 'tasks', label: 'Open Tasks', about: 'From Cubby, earliest due first.', size: 'half' },
  { key: 'move-outs', label: 'Scheduled Move-Outs', about: 'Units about to come back on the market.', size: 'half' },
  { key: 'leads', label: 'Open Leads', about: 'Longest wait first.', size: 'half' },
];
export const DEFAULT_CARDS = ['kpis', 'attention', 'scorecard', 'rented-trend', 'moves-trend', 'past-due-trend', 'collected', 'tpm'];

export function Overview({ data, scope, many, range, focus, go, onPick, onJump, hours = null, trend = null, cards = DEFAULT_CARDS, tpm = null, attentionExtra = null }) {
  useScrollTo(focus);
  const occ = storageOccupancy(data.units);
  const boxes = mailboxOccupancy(data.mailboxes);
  // Autopay is Cubby's: a store another operator runs reports none, so it is in neither side of the share.
  const cubbyRenters = scope.filter((f) => !isThirdParty(f)).reduce((a, f) => a + rentedAll(f), 0);
  const stats = periodStats(data, range);
  const net = stats.moveIns - stats.moveOuts;
  const months = historyWindow(data.history, range);
  // Cubby's own flags, plus the facility's work in Nexus (tickets, tasks - operations/facilityPlaces.js).
  const attention = mergeAttention(attentionItems(scope), attentionExtra);
  const known = new Set(DASH_CARDS.map((c) => c.key));
  const list = cards.filter((k) => known.has(k));

  const render = (key) => {
    switch (key) {
      case 'kpis': return (
        <Headline
          lead={[
            [`${pct(occ.rented, occ.rentable)} full`, 'Show occupancy by unit type', () => go('units', 'unit-types')], ', ',
            [`${money(data.rent.rentRoll, { compact: true })} a month in rent`, 'Show rent by unit type', () => go('units', 'unit-types')], ', ',
            [`${money(data.pastDue.total, { compact: true })} past due`, 'Show tenants past due', () => go('collections', 'past-due')], '.',
          ]}
          rest={[
            `${count(occ.rented)} of ${count(occ.rentable)} rentable units rented`,
            [`${count(data.units.vacant)} vacant`, 'Show vacant units by type', () => go('units', 'unit-types')],
            occ.offMarket ? [`${count(occ.offMarket)} off market`, 'Show the off-market units and why', () => go('units', 'off-market')] : null,
            boxes ? `${count(boxes.rented)} of ${count(boxes.total)} mailboxes` : null,
            [`${count(data.pastDue.tenants)} tenants owe${share(pct(data.pastDue.total, data.rent.rentRoll), "of a month's rent") ? `, ${pct(data.pastDue.total, data.rent.rentRoll)} of a month's rent` : ''}`, 'Show tenants past due', () => go('collections', 'past-due')],
            [`${pct(data.autoPay, cubbyRenters, 0)} on autopay`, 'Show past-due tenants who are not on autopay', () => go('collections', 'past-due', 'no-autopay')],
            [`${count(stats.moveIns)} moved in and ${count(stats.moveOuts)} out ${range.label.toLowerCase()} (${net > 0 ? '+' : ''}${net})`, 'Show scheduled move-outs and move-ins', () => go('worklist', 'move-outs')],
          ]} />
      );
      case 'tpm': return tpm;
      case 'units-by-facility': return (
        <Card title="Units by Facility" sub={`${many ? 'Storage units. Select a bar to see only that facility' : 'Rented, vacant and off-market storage units'}${boxes ? '. Mailboxes are counted apart.' : ''}`}
          right={<Legend items={[['Rented', 'var(--ops-s1)'], ['Vacant', 'var(--ops-s2)'], ['Off Market', 'var(--ops-neutral)']]} />}>
          <UnitMixChart facilities={scope} onPick={many ? onPick : undefined} />
        </Card>
      );
      case 'attention': return (
        <Card title="Needs Attention" sub="Most pressing facility first">
          {attention.length ? (
            <div className="ops-attn2">
              {attentionByFacility(attention).map(([facility, items]) => (
                <div key={facility} className="ops-attn2-row">
                  <span className="ops-attn-fac">{facility}</span>
                  <span>{items.map((a, i) => (
                    <span key={i}>{i > 0 && <span className="ops-attn2-sep" aria-hidden="true"> - </span>}
                      <button type="button" className="ops-said" onClick={() => (a.open ? a.open() : onJump(a.tab, a.facility, a.section))}>{a.text}</button>
                    </span>
                  ))}</span>
                </div>
              ))}
            </div>
          ) : <div className="ops-empty">Nothing is flagged right now.</div>}
        </Card>
      );
      case 'rented-trend': return (
        <Card title="Rented Units" sub={`Units rented at each month end, ${months.length} months`}>
          <RentedTrendChart history={months} />
        </Card>
      );
      case 'moves-trend': return (
        <Card title="Move-Ins and Move-Outs" sub={`By month, ${months.length} months`}
          right={<Legend items={[['Move-Ins', 'var(--ops-s1)'], ['Move-Outs', 'var(--ops-s2)']]} />}>
          <MovesChart history={months} />
        </Card>
      );
      case 'scorecard': return many ? (
        <TableCard tableKey="tabs:scorecard" title="Facility Scorecard" sub="Select a facility for its figures, or a number for the list behind it" limit={20} label="facilities" empty="No facilities." rows={scope.filter((f) => !isThirdParty(f) || f.units.total)}
          right={<Legend items={[['Rented', 'var(--ops-s1)'], ['Vacant', 'var(--ops-s2)'], ['Off Market', 'var(--ops-neutral)']]} />} columns={[
            { head: 'Facility', cell: (f) => <button type="button" className="ops-cell" onClick={() => onPick(f.id)}>{f.shortName}</button> },
            { head: 'Units', num: true, cell: (f) => count(f.units.total) },
            { head: 'Mix', sortable: false, filterable: false, cell: (f) => <MixBar rented={f.units.rented} vacant={f.units.vacant} off={f.units.unavailable} /> },
            { head: 'Occupancy', num: true, cell: (f) => { const o = storageOccupancy(f.units); return <button type="button" className="ops-cell" onClick={() => onJump('units', f.shortName, 'unit-types')}>{pct(o.rented, o.rentable)}</button>; } },
            { head: 'Mailboxes', num: true, when: scope.some((f) => f.mailboxes?.total), cell: (f) => { const b = mailboxOccupancy(f.mailboxes); return b ? `${pct(b.rented, b.total, 0)} of ${count(b.total)}` : '-'; } },
            { head: 'Off Market', num: true, cell: (f) => <button type="button" className="ops-cell" onClick={() => onJump('units', f.shortName, 'off-market')}>{count(f.units.unavailable)}</button> },
            { head: 'Rent Roll', num: true, cell: (f) => money(f.rent.rentRoll) },
            { head: 'Past Due', num: true, cell: (f) => <button type="button" className="ops-cell" onClick={() => onJump('collections', f.shortName, 'past-due')}>{money(f.pastDue.total)}</button> },
            { head: '% of Rent', num: true, cell: (f) => pct(f.pastDue.total, f.rent.rentRoll) },
            { head: 'Autopay', num: true, cell: (f) => pct(f.autoPay, rentedAll(f), 0) },
            { head: 'Net Moves', num: true, cell: (f) => { const m = periodStats(f, range); const n = m.moveIns - m.moveOuts; return `${n > 0 ? '+' : ''}${n}`; } },
            { head: `Hours, ${hours?.days || 7} Days`, num: true, when: Object.keys(hours?.stores || {}).length > 0,
              cell: (f) => { const c = storeHoursCell(hours, f.id); return <span title={c.title}>{c.text}</span>; } },
          ]} />
      ) : null;
      case 'aging': return (
        <Card title="Past Due by Age" sub="Days past due. Select a bar to list its tenants.">
          <AgingChart buckets={data.pastDue.buckets} onPick={(k) => go('collections', 'past-due', k)} />
        </Card>
      );
      case 'collected': {
        const series = collectionSeries(data.payments.daily, range);
        return (
          <Card title={series.length && series[0].date.length === 7 ? 'Collected per Month' : 'Collected per Day'} sub={`Successful payments, ${range.label.toLowerCase()}`}>
            <CollectionsChart daily={series} />
          </Card>
        );
      }
      case 'past-due-trend': return (
        <Card title="Past-Due Balance Over Time" sub="One point per day, saved by Nexus">
          <PastDueTrendChart points={pastDueTrend(trend, cubbyIds(scope))} />
        </Card>
      );
      case 'past-due': return (
        <TableCard tableKey="tabs:dash-past-due" title="Tenants Past Due" sub="Largest balance first. Select a name to open the tenant in Cubby." label="tenants" empty="Nobody is past due." rows={data.pastDue.rows} columns={[
            { head: 'Unit', cell: (r) => strong(r.unit) },
            { head: 'Tenant', cell: (r) => <Tenant row={r} /> },
            facilityCol(many),
            { head: 'Amount', num: true, cell: (r) => money(r.amount, { exact: true }) },
            { head: 'Oldest Balance', cell: (r) => agingLabel(r.oldest) },
            { head: 'Paid Through', cell: (r) => formatDate(r.paidThrough, '-') },
            { head: 'Autopay', cell: (r) => (r.autoPay ? 'On' : 'Off') },
          ]} />
      );
      case 'failed': return (
        <TableCard tableKey="tabs:dash-failed" title="Failed Payments" sub="Declined or returned, most recent first (the last 31 days at most)." limit={6} label="payments" empty="No failed payments listed for this period." rows={stats.failedRows} columns={[
            { head: 'Date', cell: (r) => formatDate(r.date) },
            { head: 'Tenant', cell: (r) => <Tenant row={r} fallback="Former tenant" /> },
            facilityCol(many),
            { head: 'Amount', num: true, cell: (r) => money(r.amount, { exact: true }) },
            { head: 'Reason', cell: (r) => tidy(r.reason) || '-' },
          ]} />
      );
      case 'unit-types': return (
        <TableCard tableKey="tabs:dash-unit-types" title="Unit Types" sub="Most empty rent first." label="unit types" empty="No units." rows={data.unitTypes} columns={[
            { head: 'Unit Type', cell: (t) => strong(t.name) },
            { head: 'Units', num: true, cell: (t) => count(t.total) },
            { head: 'Occupancy', num: true, cell: (t) => pct(t.rented, t.kind === 'mailbox' ? t.total : t.rented + t.vacant, 0) },
            { head: 'Vacant', num: true, cell: (t) => count(t.vacant) },
            { head: 'Street Rate', num: true, cell: (t) => money(t.street) },
            { head: 'Empty Rent / Month', num: true, cell: (t) => (t.vacantPotential ? money(t.vacantPotential) : '-') },
          ]} />
      );
      case 'below-street': return (
        <TableCard tableKey="tabs:dash-below-street" title="Tenants Under Street Rate" sub="Rent-increase candidates, largest gap first" limit={6} label="tenants" empty="Every tenant is at or above the street rate." rows={data.belowStreet} columns={[
            { head: 'Unit', cell: (r) => strong(r.unit) },
            { head: 'Tenant', cell: (r) => <Tenant row={r} /> },
            facilityCol(many),
            { head: 'Rent', num: true, cell: (r) => money(r.rent) },
            { head: 'Street', num: true, cell: (r) => money(r.street) },
            { head: 'Gap', num: true, cell: (r) => money(r.street - r.rent) },
          ]} />
      );
      case 'tasks': return (
        <TableCard tableKey="tabs:dash-tasks" title="Open Tasks" sub="From Cubby, earliest due date first" limit={6} label="tasks" empty="No open tasks." rows={data.tasks.rows} columns={[
            { head: 'Task', cell: (r) => strong(r.title) },
            { head: 'Unit', cell: (r) => r.unit || '-' },
            facilityCol(many),
            { head: 'Due', cell: (r) => formatDate(r.dueDate, '-') },
            { head: 'Status', cell: (r) => (r.overdue ? <span style={{ color: 'var(--bad-fg)' }}>Overdue</span> : 'Open') },
          ]} />
      );
      case 'move-outs': return (
        <TableCard tableKey="tabs:dash-move-outs" title="Scheduled Move-Outs" sub="Units about to come back on the market" limit={6} label="move-outs" empty="No move-outs scheduled." rows={data.moves.movingOut} columns={[
            { head: 'Unit', cell: (r) => strong(r.unit) },
            { head: 'Tenant', cell: (r) => <Tenant row={r} /> },
            facilityCol(many),
            { head: 'Moving Out', cell: (r) => formatDate(r.date, '-') },
          ]} />
      );
      case 'leads': return (
        <TableCard tableKey="tabs:dash-leads" title="Open Leads" sub="Longest wait first" limit={6} label="leads" empty="No open leads." rows={data.leads.rows} columns={[
            { head: 'Name', cell: (r) => <Tenant row={r} /> },
            facilityCol(many),
            { head: 'Status', cell: (r) => LEAD_STATUS[r.status] || 'Open' },
            { head: 'Waiting', num: true, cell: (r) => (r.ageDays === 1 ? '1 day' : `${count(r.ageDays)} days`) },
          ]} />
      );
      default: return null;
    }
  };

  const size = Object.fromEntries(DASH_CARDS.map((c) => [c.key, c.size]));
  const drawn = list.map((k) => [k, render(k)]).filter(([, node]) => node);
  if (!drawn.length) return <div className="ops-empty">Every card is hidden. Customize to put some back.</div>;
  return (
    <div className="ops-dash-board">
      {drawn.map(([k, node]) => <div key={k} className={`ops-dash-cell is-${size[k] || 'full'}`} data-card={k}>{node}</div>)}
    </div>
  );
}

// ── Collections ───────────────────────────────────────────────────────────────

// What the Tenants Past Due table can be narrowed to, and what to call it.
const PAST_DUE_FILTERS = {
  older: { label: 'Older Than 30 Days', keep: (r) => r.oldest !== 'd0_30' },
  'no-autopay': { label: 'Not on Autopay', keep: (r) => !r.autoPay },
  ...Object.fromEntries(AGING.map((a) => [a.key, { label: a.label, keep: (r) => (r.buckets?.[a.key] || 0) > 0 }])),
};

export function Collections({ data, scope, trend, many, range, focus, go }) {
  useScrollTo(focus);
  const stats = periodStats(data, range);
  const series = collectionSeries(data.payments.daily, range);
  const oneMonth = range.key === 'this-month' || range.key === 'last-month';
  const older = data.pastDue.total - (data.pastDue.buckets.d0_30 || 0);
  const points = pastDueTrend(trend, cubbyIds(scope));
  const filter = PAST_DUE_FILTERS[focus?.filter] ? focus.filter : null;
  const rows = filter ? data.pastDue.rows.filter(PAST_DUE_FILTERS[filter].keep) : data.pastDue.rows;
  return (
    <>
      <Headline
        lead={[
          [`${money(data.pastDue.total, { compact: true })} past due`, 'Show every tenant past due', () => go('collections', 'past-due')], ' from ',
          `${count(data.pastDue.tenants)} ${data.pastDue.tenants === 1 ? 'tenant' : 'tenants'}, `,
          [`${money(stats.collected, { compact: true })} collected`, 'Show money collected per day', () => go('collections', 'collected')], ` ${range.label.toLowerCase()}.`,
        ]}
        rest={[
          older > 0 ? [`${money(older, { compact: true })} is older than 30 days`, 'Show tenants with a balance older than 30 days', () => go('collections', 'past-due', 'older')] : null,
          share(pct(data.pastDue.total, data.rent.rentRoll), "of a month's rent is past due"),
          oneMonth ? share(pct(stats.collected, data.rent.rentRoll, 0), 'of the rent roll collected') : null,
          [`${count(stats.failed)} failed payments`, 'Show the failed payments', () => go('collections', 'failed')],
        ]} />

      <div className="ops-grid-2">
        <Card title="Past Due by Age" sub="Days past due. Select a bar to list its tenants.">
          <AgingChart buckets={data.pastDue.buckets} onPick={(key) => go('collections', 'past-due', key)} />
        </Card>
        <Card id="collected" focus={focus} title={series.length && series[0].date.length === 7 ? 'Collected per Month' : 'Collected per Day'}
          sub={`Successful payments, ${range.label.toLowerCase()}`}>
          <CollectionsChart daily={series} />
        </Card>
      </div>

      <TableCard id="past-due" focus={focus} tableKey="tabs:past-due" title="Tenants Past Due" sub="Largest balance first. Select a name to open the tenant in Cubby."
        right={filter && (
          <button type="button" className="ops-chip" onClick={() => go('collections', 'past-due')}>
            {PAST_DUE_FILTERS[filter].label} - {count(rows.length)} of {count(data.pastDue.rows.length)}
            <X size={13} aria-hidden="true" /><span className="sr-only">Clear filter</span>
          </button>
        )} key={filter || 'all'} label="tenants" empty={filter ? 'No tenants match this filter.' : 'Nobody is past due.'} rows={rows} columns={[
          { head: 'Unit', cell: (r) => strong(r.unit) },
          { head: 'Tenant', cell: (r) => <Tenant row={r} /> },
          facilityCol(many),
          { head: 'Amount', num: true, cell: (r) => money(r.amount, { exact: true }) },
          { head: 'Oldest Balance', cell: (r) => badge(r.oldest === 'd0_30' ? '' : r.oldest === 'd30_60' ? 'warn' : 'bad', agingLabel(r.oldest)) },
          { head: 'Paid Through', cell: (r) => formatDate(r.paidThrough, '-') },
          { head: 'Autopay', cell: (r) => (r.autoPay ? 'On' : 'Off') },
          { head: 'Overlocked', cell: (r) => (r.overlocked ? 'Yes' : 'No') },
          { head: '', num: true, cell: (r) => <CubbyLink url={r.url} /> },
        ]} />

      <TableCard id="failed" focus={focus} tableKey="tabs:failed" title="Failed Payments" sub="Declined or returned in the last 31 days, most recent first" limit={6} label="payments" empty="No failed payments listed for this period." rows={stats.failedRows} columns={[
          { head: 'Date', cell: (r) => formatDate(r.date) },
          { head: 'Tenant', cell: (r) => <Tenant row={r} fallback="Former tenant" /> },
          { head: 'Units Rented', cell: (r) => r.unit || '-' },
          facilityCol(many),
          { head: 'Amount', num: true, cell: (r) => money(r.amount, { exact: true }) },
          { head: 'Reason', cell: (r) => tidy(r.reason) || '-' },
          { head: '', num: true, cell: (r) => <CubbyLink url={r.url} /> },
        ]} />
      <Card title="Past-Due Balance Over Time" sub="One point per day, saved by Nexus">
        <PastDueTrendChart points={points} />
      </Card>
    </>
  );
}

// ── Units & Pricing ───────────────────────────────────────────────────────────

export function Units({ data, many, focus, go }) {
  useScrollTo(focus);
  return (
    <>
      <Headline
        lead={[
          [`${count(data.units.vacant)} units are empty`, 'Show vacant units by type', () => go('units', 'unit-types')],
          `, worth ${money(data.rent.vacantPotential, { compact: true })} a month at today's street rates.`,
        ]}
        rest={[
          `${pct(data.units.vacant, data.units.rented + data.units.vacant)} of rentable units`,
          [`${count(data.units.unavailable)} off market`, 'Show the off-market units and why', () => go('units', 'off-market')],
          [`${count(data.rent.belowStreetCount)} tenants pay ${money(data.rent.belowStreetGap, { compact: true })} a month under street rate`, 'Show tenants paying under the street rate', () => go('units', 'below-street')],
          data.area.rented ? `${money(storageRent(data) / data.area.rented, { exact: true })} rent per rented sq ft` : null,
        ]} />

      <TableCard id="unit-types" focus={focus} tableKey="tabs:unit-types" title="Unit Types" sub="Most empty rent first. The bar shows each type's rented, vacant and off-market units."
        right={<Legend items={[['Rented', 'var(--ops-s1)'], ['Vacant', 'var(--ops-s2)'], ['Off Market', 'var(--ops-neutral)']]} />} label="unit types" empty="No units." rows={data.unitTypes} columns={[
          { head: 'Unit Type', cell: (t) => strong(t.name) },
          { head: 'Units', num: true, cell: (t) => count(t.total) },
          { head: 'Mix', cell: (t) => <MixBar rented={t.rented} vacant={t.vacant} off={t.unavailable} /> },
          { head: 'Occupancy', num: true, cell: (t) => pct(t.rented, t.kind === 'mailbox' ? t.total : t.rented + t.vacant, 0) },
          { head: 'Vacant', num: true, cell: (t) => count(t.vacant) },
          { head: 'Off Market', num: true, cell: (t) => count(t.unavailable) },
          { head: 'Street Rate', num: true, cell: (t) => money(t.street) },
          { head: 'Average Rent', num: true, cell: (t) => (t.rented ? money(t.rentSum / t.rented) : '-') },
          { head: 'Empty Rent / Month', num: true, cell: (t) => (t.vacantPotential ? strong(money(t.vacantPotential)) : '-') },
        ]} />

      <TableCard id="below-street" focus={focus} tableKey="tabs:below-street" title="Tenants Under Street Rate" sub="Rent-increase candidates, largest gap first" limit={6} label="tenants" empty="Every tenant is at or above the street rate." rows={data.belowStreet} columns={[
          { head: 'Unit', cell: (r) => strong(r.unit) },
          { head: 'Tenant', cell: (r) => <Tenant row={r} /> },
          facilityCol(many),
          { head: 'Rent', num: true, cell: (r) => money(r.rent) },
          { head: 'Street', num: true, cell: (r) => money(r.street) },
          { head: 'Gap', num: true, cell: (r) => money(r.street - r.rent) },
          { head: 'Moved In', cell: (r) => formatDate(r.moveIn, '-') },
        ]} />
      <TableCard id="off-market" focus={focus} tableKey="tabs:off-market" title="Off-Market Units" sub="Storage units that cannot be rented, and why. Mailboxes are not listed." limit={6} label="units" empty="Every unit can be rented." rows={data.offMarket} columns={[
          { head: 'Unit', cell: (r) => strong(r.unit) },
          facilityCol(many),
          { head: 'Unit Type', cell: (r) => r.type },
          { head: 'Reason', cell: (r) => OFF_MARKET_REASON[r.reason] || 'Other' },
          { head: 'Note', cell: (r) => r.note || '-' },
          { head: 'Street Rate', num: true, cell: (r) => money(r.street) },
        ]} />

      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>Which units count as mailboxes or switched off is set in Settings &gt; Operations &gt; Unit Rules.</div>
    </>
  );
}

// ── Worklist ("Facility Tasks", Oct 21) ──────────────────────────────────────────────────────────────

export function Worklist({ data, many, focus, go }) {
  useScrollTo(focus);
  const lockCols = [
    { head: 'Unit', cell: (r) => strong(r.unit) },
    { head: 'Tenant', cell: (r) => <Tenant row={r} /> },
    facilityCol(many),
    { head: 'Paid Through', cell: (r) => formatDate(r.paidThrough, '-') },
    { head: '', num: true, cell: (r) => <CubbyLink url={r.url} /> },
  ];
  const moveCols = (head) => [
    { head: 'Unit', cell: (r) => strong(r.unit) },
    { head: 'Tenant', cell: (r) => <Tenant row={r} /> },
    facilityCol(many),
    { head, cell: (r) => formatDate(r.date, '-') },
    { head: '', num: true, cell: (r) => <CubbyLink url={r.url} /> },
  ];
  return (
    <>
      <Headline
        lead={[
          [`${count(data.tasks.open)} open tasks`, 'Show the open tasks', () => go('worklist', 'tasks')], data.tasks.overdue ? `, ${count(data.tasks.overdue)} overdue. ` : '. ',
          [`${count(data.locks.toPlace.length)} units need an overlock`, 'Show units that need an overlock', () => go('worklist', 'locks-place')], '.',
        ]}
        rest={[
          [`${count(data.locks.toRemove.length)} locks to take off`, 'Show locks waiting to come off', () => go('worklist', 'locks-remove')],
          `${count(data.locks.applied)} units overlocked now`,
          [`${count(data.leads.open)} open leads`, 'Show the open leads', () => go('worklist', 'leads')],
          [`${count(data.moves.movingOut.length)} move-outs scheduled`, 'Show scheduled move-outs', () => go('worklist', 'move-outs')],
          `${count(data.moves.movingIn.length)} move-ins booked`,
        ]} />

      <TableCard id="locks-place" focus={focus} tableKey="tabs:locks-place" title="Overlocks to Place" sub="Cubby flags these units as needing a lock" limit={6} label="units" empty="No units need an overlock." rows={data.locks.toPlace} columns={lockCols} />
      <TableCard id="locks-remove" focus={focus} tableKey="tabs:locks-remove" title="Locks to Remove" sub="Paid up, lock still on" limit={6} label="units" empty="No locks waiting to come off." rows={data.locks.toRemove} columns={lockCols} />

      <TableCard id="tasks" focus={focus} tableKey="tabs:tasks" title="Open Tasks" sub="From Cubby, earliest due date first" limit={6} label="tasks" empty="No open tasks." rows={data.tasks.rows} columns={[
          { head: 'Task', cell: (r) => strong(r.title) },
          { head: 'Unit', cell: (r) => r.unit || '-' },
          facilityCol(many),
          { head: 'Due', cell: (r) => formatDate(r.dueDate, '-') },
          { head: 'Status', cell: (r) => (r.overdue ? badge('bad', 'Overdue') : badge('', 'Open')) },
        ]} />
      <TableCard id="leads" focus={focus} tableKey="tabs:leads" title="Open Leads" sub="Longest wait first" limit={6} label="leads" empty="No open leads." rows={data.leads.rows} columns={[
          { head: 'Status', cell: (r) => badge(r.status === 'NEW' ? 'warn' : r.status === 'RESERVATION' ? 'good' : '', LEAD_STATUS[r.status] || 'Open') },
          { head: 'Name', cell: (r) => <Tenant row={r} /> },
          { head: 'Source', cell: (r) => tidy(r.source) || '-' },
          facilityCol(many),
          { head: 'Waiting', num: true, cell: (r) => (r.ageDays === 1 ? '1 day' : `${count(r.ageDays)} days`) },
          { head: 'Wants to Move In', cell: (r) => formatDate(r.targetMoveIn, '-') },
          { head: '', num: true, cell: (r) => <CubbyLink url={r.url} /> },
        ]} />

      <TableCard id="move-outs" focus={focus} tableKey="tabs:move-outs" title="Scheduled Move-Outs" sub="Units about to come back on the market" limit={6} label="move-outs" empty="No move-outs scheduled." rows={data.moves.movingOut} columns={moveCols('Moving Out')} />
      <TableCard tableKey="tabs:move-ins" title="Upcoming Move-Ins" sub="Leases signed with a future start date" limit={6} label="move-ins" empty="No move-ins booked ahead." rows={data.moves.movingIn} columns={moveCols('Moving In')} />
    </>
  );
}
