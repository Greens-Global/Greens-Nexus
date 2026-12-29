// Operations > Portfolio (Neil, Oct 20 2026): CubeSmart's "Daily Flash", for
// every property we run and any set of them a person picks - "I want this
// property and this property, but I don't want this one."
//
// Layout follows the Daily Flash: move-in, move-out and square-foot occupancy
// trends (this year against last), occupancy by status, revenue, allowances,
// net rentals and net revenue. Every figure opens the list behind it, and the
// tables expand by property. A figure the data cannot support shows a dash
// and says why - nothing is estimated. Figures come from
// GET /facility-ops/portfolio (backend/ops_portfolio.py).
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import { api } from '../api';
import { ErrorBanner, LoadingState } from '../components/AsyncState';
import { Modal } from '../tasks/components';
import { formatDate } from '../lib/datetime';
import { count, money } from './model';
import { monthChoices, net, pctText, signed } from './portfolioModel';
import PropertyPicker from './PropertyPicker';
import { Legend } from './charts';
import { Head, Headline } from './Headline';
import './portfolio.css';

const CY = 'var(--ops-s1)';
const PY = 'var(--ops-s2)';
const AXIS = { fontSize: 12, fill: 'var(--muted)' };

// The property picker is its own file now (the Dashboard filter bar uses it too, Oct 28 2026).

// ── Pieces ────────────────────────────────────────────────────────────────────

function Card({ title, sub, right, children }) {
  return (
    <section className="ops-sec pf-card">
      <Head title={title} sub={sub} right={right} />
      {children}
    </section>
  );
}

// A figure that opens its list; a dash (with the reason on hover) when there is none.
function Fig({ value, text, onOpen, why, label }) {
  if (value == null) return <span className="pf-na" title={why || 'Not available'}>-</span>;
  if (!onOpen) return <span>{text ?? value}</span>;
  return <button type="button" className="ops-cell" onClick={onOpen} aria-label={label ? `${label}: ${text ?? value}. Show the list` : undefined}>{text ?? value}</button>;
}

function Tip({ active, payload, fmt }) {
  if (!active || !payload?.length) return null;
  const d = payload[0].payload;
  return (
    <div className="ops-tip">
      <div className="ops-tip-title">{d.label}</div>
      <div className="ops-tip-row"><span><i style={{ background: CY }} />This Year</span><b>{d.cy == null ? 'No data' : fmt(d.cy)}</b></div>
      <div className="ops-tip-row"><span><i style={{ background: PY }} />Prior Year</span><b>{d.py == null ? 'No data before cutover' : fmt(d.py)}</b></div>
    </div>
  );
}

// This year against last, one month per point. Missing months are gaps, not zeros.
function TrendChart({ trend, field, fmt, onMonth }) {
  const data = trend.map((r) => ({ month: r.month, label: r.label, cy: r.cy ? r.cy[field] : null, py: r.py ? r.py[field] : null }));
  const has = data.some((d) => d.cy != null || d.py != null);
  if (!has) return <div className="ops-empty" style={{ height: 210, display: 'grid', placeItems: 'center' }}>No history for these months yet.</div>;
  const click = (s) => {
    const i = s?.activeTooltipIndex ?? s?.activeIndex;
    const row = data[Number(i)];
    if (row && row.cy != null) onMonth?.(row.month, row.label);
  };
  return (
    <div className="pf-chart-scroll">
      <div style={{ minWidth: 420, height: 210 }}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 14, bottom: 0, left: 0 }} onClick={click} style={{ cursor: onMonth ? 'pointer' : undefined }}>
            <CartesianGrid vertical={false} stroke="var(--ops-grid)" />
            <XAxis dataKey="label" tick={AXIS} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={14} />
            <YAxis tick={AXIS} axisLine={false} tickLine={false} width={46} tickFormatter={fmt} domain={['auto', 'auto']} allowDecimals={false} />
            <Tooltip content={<Tip fmt={fmt} />} cursor={{ stroke: 'var(--muted)', strokeDasharray: '3 3' }} />
            <Line type="monotone" dataKey="cy" stroke={CY} strokeWidth={2} dot={{ r: 3 }} activeDot={{ r: 5 }} isAnimationActive={false} />
            <Line type="monotone" dataKey="py" stroke={PY} strokeWidth={2} dot={{ r: 3 }} activeDot={{ r: 5 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

// A row that opens to one line per property.
function Expand({ open, onToggle, label }) {
  return (
    <button type="button" className="pf-expand" aria-expanded={open} onClick={onToggle} aria-label={`${open ? 'Hide' : 'Show'} ${label} by property`}>
      {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}{label}
    </button>
  );
}

// ── Drill-down ────────────────────────────────────────────────────────────────

const STATUS_LABEL = { occupied: 'Occupied', vacant: 'Vacant', reserved: 'Reserved', damaged: 'Damaged', unrentable: 'Unrentable' };

function DrillList({ drill, onClose }) {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const PER = 25;
  const query = q.trim().toLowerCase();
  const rows = query ? drill.rows.filter((r) => drill.columns.some((c) => String(c.text(r)).toLowerCase().includes(query))) : drill.rows;
  const pages = Math.max(1, Math.ceil(rows.length / PER));
  const at = Math.min(page, pages - 1);
  return (
    <Modal title={drill.title} onClose={onClose}>
      <p className="ops-note" style={{ margin: '0 0 10px' }}>{count(drill.rows.length)} {drill.rows.length === 1 ? 'row' : 'rows'}{drill.sub ? ` - ${drill.sub}` : ''}</p>
      {drill.rows.length > PER && (
        <label className="ops-search">
          <Search size={14} aria-hidden="true" />
          <input type="search" value={q} placeholder="Search this list" aria-label="Search this list" onChange={(e) => { setQ(e.target.value); setPage(0); }} />
        </label>
      )}
      {rows.length ? (
        <div className="req-table-wrapper">
          <table className="req-table stack-table">
            <thead><tr>{drill.columns.map((c) => <th key={c.head} className={c.num ? 'num' : undefined}>{c.head}</th>)}</tr></thead>
            <tbody>
              {rows.slice(at * PER, at * PER + PER).map((r, i) => (
                <tr key={at * PER + i}>{drill.columns.map((c) => <td key={c.head} data-th={c.head} className={c.num ? 'num' : undefined}>{c.text(r)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <div className="ops-empty">{drill.rows.length ? 'Nothing matches.' : 'Nothing to list.'}</div>}
      {pages > 1 && (
        <div className="ops-pager">
          <span>{`Page ${at + 1} of ${pages}`}</span>
          <span className="ops-pager-btns">
            <button type="button" className="secondary-btn" disabled={at === 0} onClick={() => setPage(at - 1)}>Previous</button>
            <button type="button" className="secondary-btn" disabled={at >= pages - 1} onClick={() => setPage(at + 1)}>Next</button>
          </span>
        </div>
      )}
    </Modal>
  );
}

const UNIT_COLS = [
  { head: 'Property', text: (r) => r.facility },
  { head: 'Unit', text: (r) => r.name },
  { head: 'Unit Type', text: (r) => r.type },
  { head: 'Status', text: (r) => STATUS_LABEL[r.status] || r.status },
  { head: 'Sq Ft', num: true, text: (r) => count(r.sqft) },
  { head: 'Tenant', text: (r) => r.tenant || '-' },
  { head: 'Rent', num: true, text: (r) => (r.rent ? money(r.rent) : '-') },
];
const MOVE_COLS = [
  { head: 'Date', text: (r) => formatDate(r.date) },
  { head: 'Property', text: (r) => r.facility },
  { head: 'Unit', text: (r) => r.unit },
  { head: 'Tenant', text: (r) => r.tenant || '-' },
  { head: 'Move', text: (r) => (r.kind === 'in' ? 'Move-In' : 'Move-Out') },
];
const PAY_COLS = [
  { head: 'Date', text: (r) => formatDate(r.date) },
  { head: 'Property', text: (r) => r.facility },
  { head: 'Tenant', text: (r) => r.tenant || '-' },
  { head: 'Amount', num: true, text: (r) => money(r.amount, { exact: true }) },
];

// ── The board ─────────────────────────────────────────────────────────────────

// `ids` / `onIds` are the one choice of properties every Operations tab follows
// ([] = all); `barEnd` is the right end of the filter line.
const NONE = [];
export default function Portfolio({ ids = NONE, onIds, barEnd = null }) {
  const asked = useRef(0);
  const [month, setMonth] = useState('');
  const [state, setState] = useState({ status: 'loading', data: null, error: null });
  const [drill, setDrill] = useState(null);
  const [open, setOpen] = useState({});
  const flip = (k) => setOpen((o) => ({ ...o, [k]: !o[k] }));

  const load = useCallback(async () => {
    const mine = ++asked.current;   // an answer a newer pick has overtaken is dropped
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const data = await api.getOpsPortfolio(ids, month);
      if (mine === asked.current) setState({ status: 'ready', data, error: null });
    } catch (err) {
      console.error('Portfolio: could not load', err);
      if (mine === asked.current) setState((s) => ({ status: s.data ? 'ready' : 'error', data: s.data, error: err }));
    }
  }, [ids, month]);
  useEffect(() => { load(); }, [load]);

  const d = state.data;

  if (state.status === 'loading' && !d) return <LoadingState size="view" label="Adding up the portfolio" minHeight={320} onRetry={load} />;
  if (!d) return <ErrorBanner message="Couldn't load the portfolio figures." onRetry={load} />;

  const t = d.total;
  const lists = t.lists;
  const by = d.byProperty;
  const showBudget = d.budget.available;
  const occ = Object.fromEntries(t.occupancy.map((r) => [r.key, r]));
  const rentable = t.rentable || { units: t.totalUnits, sqft: t.totalSqft, unitPct: occ.occupied.unitPct, sqftPct: occ.occupied.sqftPct };
  const show = (title, rows, columns, sub) => setDrill({ title, rows, columns, sub });
  const units = (status) => show(`${STATUS_LABEL[status]} Units`, lists.units.filter((u) => u.status === status), UNIT_COLS);
  const moves = (title, from, to, kind) => show(title, lists.moves.filter((m) => m.date >= from && m.date <= to && (!kind || m.kind === kind)), MOVE_COLS,
    from === to ? formatDate(from) : `${formatDate(from)} - ${formatDate(to)}`);
  const monthStart = `${d.month}-01`;
  const monthMoves = (kind) => (ym, label) => {
    const end = ym === d.month ? d.through : `${ym}-31`;
    moves(`${kind === 'in' ? 'Move-Ins' : 'Move-Outs'} - ${label}`, `${ym}-01`, end, kind);
  };
  const nothing = !d.selected.length;

  return (
    <div className="ops-root pf-root" aria-busy={state.status === 'loading'}>
      <div className="ops-bar-top">
        <div className="ops-bar-left">
        <PropertyPicker properties={d.properties} ids={ids} onChange={(next) => onIds?.(next)} note="Every Operations tab follows this choice." />
        <label className="ops-period">
          <span className="sr-only">Month</span>
          <select value={month || d.month} onChange={(e) => setMonth(e.target.value)}>
            {monthChoices(d.asOf).map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
          </select>
        </label>
        <span className="ops-range-words">Through {formatDate(d.through)}</span>
        </div>
        <div className="ops-bar-right">{barEnd}</div>
      </div>
      {state.error && <ErrorBanner message="Couldn't load these figures. The ones below are the last that loaded." onRetry={load} />}

      {nothing ? (
        <div className="ops-sec"><div className="ops-empty">None of the chosen properties is connected yet. Pick another property, or All Properties.</div></div>
      ) : (
        <>
          <Headline
            lead={[
              [`${pctText(rentable.unitPct)} of rentable units rented`, 'Show the rented units', () => units('occupied')], ', ',
              [`${pctText(rentable.sqftPct)} of square feet`, 'Show the rented units', () => units('occupied')], '. ',
              ...(t.collected.mtd == null ? [] : [[`${money(t.collected.mtd, { compact: true })} collected`, 'Show the payments received', () => show('Payments Received, Month to Date', lists.payments, PAY_COLS)], ' this month.']),
            ]}
            rest={[
              `${count(occ.occupied.units)} of ${count(rentable.units)} rentable units`, `${count(occ.occupied.sqft)} of ${count(rentable.sqft)} sq ft`,
              t.totalUnits > rentable.units ? `${count(t.totalUnits - rentable.units)} off market` : null,
              [`${money(t.rentRoll, { compact: true })} a month in scheduled rent`, 'Show the rented units', () => units('occupied')],
              t.netRentals.mtd ? [`${count(t.netRentals.mtd.ins)} moved in and ${count(t.netRentals.mtd.outs)} out (${signed(net(t.netRentals.mtd))})`, 'Show the move-ins and move-outs',
                () => moves('Move-Ins and Move-Outs, Month to Date', monthStart, d.through)] : null,
              t.collected.mtd == null ? 'no payments before Cubby' : null,
            ]} />

          <div className="pf-grid">
            <Card title="Move-In Trend" sub="This year vs prior year, by month" right={<Legend items={[['This Year', CY], ['Prior Year', PY]]} />}>
              <TrendChart trend={t.trend} field="moveIns" fmt={count} onMonth={monthMoves('in')} />
            </Card>
            <Card title="Move-Out Trend" sub="This year vs prior year, by month" right={<Legend items={[['This Year', CY], ['Prior Year', PY]]} />}>
              <TrendChart trend={t.trend} field="moveOuts" fmt={count} onMonth={monthMoves('out')} />
            </Card>
            <Card title="Square Foot Occupancy Trend" sub="Rented out of rentable, at month end" right={<Legend items={[['This Year', CY], ['Prior Year', PY]]} />}>
              <TrendChart trend={t.trend} field="sqftPct" fmt={(v) => `${Number(v).toFixed(1)}%`} />
            </Card>
            <Card title="Occupancy by Status" sub={t.mailboxesExcluded ? `Share of every storage unit - ${count(t.mailboxesExcluded)} mailboxes left out` : 'Share of every storage unit'}>
              <div className="req-table-wrapper">
                <table className="req-table pf-table">
                  <thead><tr><th>Status</th><th className="num">Units</th><th className="num">Unit %</th><th className="num">Sq Ft</th><th className="num">Sq Ft %</th></tr></thead>
                  <tbody>
                    {t.occupancy.map((r) => [
                      <tr key={r.key}>
                        <td><Expand open={!!open[`occ-${r.key}`]} onToggle={() => flip(`occ-${r.key}`)} label={r.label} /></td>
                        <td className="num"><Fig value={r.units} text={count(r.units)} label={`${r.label} units`} onOpen={() => units(r.key)} /></td>
                        <td className="num">{pctText(r.unitPct)}</td>
                        <td className="num"><Fig value={r.sqft} text={count(r.sqft)} label={`${r.label} sq ft`} onOpen={() => units(r.key)} /></td>
                        <td className="num">{pctText(r.sqftPct)}</td>
                      </tr>,
                      ...(open[`occ-${r.key}`] ? by.map((p) => {
                        const pr = p.occupancy.find((x) => x.key === r.key);
                        return (
                          <tr key={`${r.key}-${p.id}`} className="pf-sub">
                            <td>{p.shortName}</td><td className="num">{count(pr.units)}</td><td className="num">{pctText(pr.unitPct)}</td>
                            <td className="num">{count(pr.sqft)}</td><td className="num">{pctText(pr.sqftPct)}</td>
                          </tr>
                        );
                      }) : []),
                    ])}
                    <tr className="pf-total"><td>Totals</td><td className="num">{count(t.totalUnits)}</td><td className="num">100.00%</td><td className="num">{count(t.totalSqft)}</td><td className="num">100.00%</td></tr>
                  </tbody>
                </table>
              </div>
            </Card>
            <Card title="Net Rentals" sub="Move-ins less move-outs">
              <div className="req-table-wrapper">
                <table className="req-table pf-table">
                  <thead><tr><th /><th className="num">Daily</th><th className="num">MTD</th><th className="num">MTD Prior Year</th></tr></thead>
                  <tbody>
                    {[['ins', 'Move-Ins', 'in'], ['outs', 'Move-Outs', 'out']].map(([k, label, kind]) => (
                      <tr key={k}>
                        <td>{label}</td>
                        <td className="num"><Fig value={t.netRentals.daily?.[k]} label={`${label} today`} onOpen={() => moves(`${label} - ${formatDate(d.through)}`, d.through, d.through, kind)} /></td>
                        <td className="num"><Fig value={t.netRentals.mtd?.[k]} label={`${label} month to date`} onOpen={() => moves(`${label}, Month to Date`, monthStart, d.through, kind)} /></td>
                        <td className="num"><Fig value={t.netRentals.priorYear?.[k]} why="No data before cutover" /></td>
                      </tr>
                    ))}
                    <tr className="pf-total">
                      <td><Expand open={!!open.net} onToggle={() => flip('net')} label="Net Rentals" /></td>
                      <td className="num">{signed(net(t.netRentals.daily))}</td>
                      <td className="num">{signed(net(t.netRentals.mtd))}</td>
                      <td className="num"><Fig value={net(t.netRentals.priorYear)} text={signed(net(t.netRentals.priorYear))} why="No data before cutover" /></td>
                    </tr>
                    {open.net && by.map((p) => (
                      <tr key={p.id} className="pf-sub">
                        <td>{p.shortName}</td><td className="num">{signed(net(p.netRentals.daily))}</td>
                        <td className="num">{signed(net(p.netRentals.mtd))}</td><td className="num">{p.netRentals.priorYear ? signed(net(p.netRentals.priorYear)) : '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
            <Card title="Revenue" sub={showBudget ? 'Month to date' : 'Month to date - no Ops budget in Nexus yet, so budget columns are hidden'}>
              <MoneyTable lines={t.revenue} total={{ label: 'Totals', ...t.revenueTotal }} budget={showBudget ? d.budget.figures?.revenue : null} why={d.notes.find((n) => n.includes('ledger'))}
                extra={[{ key: 'collected', label: 'Payments Received', mtd: t.collected.mtd, priorYear: t.collected.priorYear,
                  onOpen: () => show('Payments Received, Month to Date', lists.payments, PAY_COLS) }]} />
            </Card>
            <Card title="Allowances" sub="Discounts and write-offs, month to date">
              <MoneyTable lines={t.allowances} total={{ label: 'Totals', ...t.allowanceTotal }} budget={showBudget ? d.budget.figures?.allowances : null} why={d.notes.find((n) => n.includes('ledger'))} />
            </Card>
            <Card title="Net Revenue" sub="Revenue less allowances, month to date">
              <div className="pf-net">
                <div><span>MTD</span><b><Fig value={t.netRevenue.mtd} text={money(t.netRevenue.mtd)} why={d.notes.find((n) => n.includes('ledger'))} /></b></div>
                <div><span>Prior Year</span><b><Fig value={t.netRevenue.priorYear} text={money(t.netRevenue.priorYear)} why="No data before cutover" /></b></div>
              </div>
              {t.netRevenue.mtd == null && <p className="ops-note" style={{ margin: '10px 0 0' }}>Net revenue needs the accrual figures above. Until then, Payments Received is the money that actually came in.</p>}
            </Card>
          </div>
          <p className="ops-note" style={{ margin: 0 }}>{['Occupancy is as of today.', ...d.notes].join(' ')}</p>
        </>
      )}
      {drill && <DrillList drill={drill} onClose={() => setDrill(null)} />}
    </div>
  );
}

function MoneyTable({ lines, total, budget, why, extra = [] }) {
  const cols = budget ? ['MTD', 'Budget', 'Variance', 'Prior Year'] : ['MTD', 'Prior Year'];
  const row = (l, cls) => (
    <tr key={l.key || l.label} className={cls}>
      <td>{l.label}</td>
      <td className="num"><Fig value={l.mtd} text={l.mtd == null ? null : money(l.mtd)} why={why} onOpen={l.onOpen} label={l.label} /></td>
      {budget && <td className="num">{budget[l.key] == null ? '-' : money(budget[l.key])}</td>}
      {budget && <td className="num">{budget[l.key] == null || l.mtd == null ? '-' : money(l.mtd - budget[l.key])}</td>}
      <td className="num"><Fig value={l.priorYear} text={l.priorYear == null ? null : money(l.priorYear)} why="No data before cutover" /></td>
    </tr>
  );
  return (
    <div className="req-table-wrapper">
      <table className="req-table pf-table">
        <thead><tr><th />{cols.map((c) => <th key={c} className="num">{c}</th>)}</tr></thead>
        <tbody>
          {lines.map((l) => row(l))}
          {row(total, 'pf-total')}
          {extra.map((l) => row(l, 'pf-extra'))}
        </tbody>
      </table>
    </div>
  );
}
