// The Program table (Round Two, 11/05/2026): every job the person may see,
// one row each - the owner-builder's view, the same facility built many times,
// compared. It reads what the dashboard already holds (the overview rows with
// their health, and the money flags for managers with Accounting access) - no
// second read. Columns resize and the widths are kept per person; a row opens
// its job. Computers only - phones keep the cards.
//
// Fits the card, never scrolls sideways (Neil, 12/03/2026): the columns used
// to be fixed pixel widths adding up to 1,960px (1,370px without money), wider
// than the Jobs card on any computer. Now the table is the card's width
// (table-layout: fixed) and each column takes its share by weight; text wraps
// to a second line instead of pushing the table wider, and money shows whole
// dollars (the cents on hover). A resized column still keeps its size per
// person - it takes the room from the other columns.
import { useEffect, useRef, useState } from 'react';
import { StatusLabel } from './StateWord';
import { ColumnResizer } from '../components/accounting/reportControls';
import { useTableValue } from '../tasks/tableCols';
import { formatDate } from '../lib/datetime';
import { HEALTH, daysWords, lastLogWords } from './lib/health';
import { dayDiff } from './lib/registers';
import { JOB_TYPE } from './lib/job';
import { usd } from './lib/money';

// `width` is a weight: the share of the card's width the column takes.
// Ten columns at most (12/03/2026): the job's type sits under its name, the
// overdue RFIs and the last daily log under its health label (as on the
// cards), and cost per square foot and per unit share one column.
const COLS = [
  { key: 'name', label: 'Job', width: 160 },
  { key: 'health', label: 'Health', width: 120 },
  { key: 'pct', label: '% Complete', width: 86, num: true },
  { key: 'target', label: 'Target Finish', width: 104 },
  { key: 'milestone', label: 'Next Milestone', width: 120 },
  { key: 'inspection', label: 'Next Inspection', width: 120 },
];
// Money shows only when the server gave this reader figures (managers with
// Accounting access to the job's entity, /construction/money/flags).
const MONEY = [
  { key: 'budget', label: 'Budget', width: 100, num: true },
  { key: 'actual', label: 'Actual to Date', width: 100, num: true },
  { key: 'forecast', label: 'Forecast', width: 100, num: true },
  { key: 'unitCost', label: 'Unit Cost', width: 108, num: true },
];
const MIN = 48;
const clamp = (w) => Math.min(1200, Math.max(MIN, Math.round(Number(w) || 0)));

// The card's inner width, kept current as the window or the sidebar changes.
function useBoxWidth(ref) {
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const read = () => setW(el.clientWidth || 0);
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

// Weights kept per person with the shared table preferences (tasks/tableCols).
// A width saved before 12/03/2026 was pixels; it reads as a weight, so a
// column someone widened is still the wider one.
function useWidths(cols, box) {
  const [saved, setSaved] = useTableValue('construction-program', 'colWidths', {});
  const [live, setLive] = useState(null);
  const liveRef = useRef(null);
  // The widths as last set: Shift + double-click fits every column in one go,
  // and each one started from the widths before any of them.
  const now = useRef(saved);
  useEffect(() => { now.current = saved; }, [saved]);
  const keep = (next) => { now.current = next; setSaved(next); };
  const weight = (k) => (live?.key === k ? live.w : Number(saved?.[k]) || cols.find((c) => c.key === k)?.width);
  const total = cols.reduce((a, c) => a + weight(c.key), 0) || 1;
  const width = (k) => `${((weight(k) / total) * 100).toFixed(3)}%`;
  // The pointer asks for `px` on screen; the weight that gives it, with the
  // other columns sharing what is left of the card.
  const toWeight = (k, px) => {
    if (!box) return clamp(px);
    const others = total - weight(k);
    const want = Math.min(Math.max(MIN, px), box - MIN * (cols.length - 1));
    return clamp((want * others) / Math.max(1, box - want));
  };
  const resizer = (c) => ({
    label: `Resize the ${c.label} column`,
    onDrag: (w) => { liveRef.current = { key: c.key, w: toWeight(c.key, w) }; setLive(liveRef.current); },
    onEnd: () => {
      const l = liveRef.current;
      liveRef.current = null;
      setLive(null);
      if (l) keep({ ...(now.current || {}), [l.key]: l.w });
    },
    onFit: (w) => {
      const next = { ...(now.current || {}) };
      if (w > 0) next[c.key] = toWeight(c.key, w); else delete next[c.key];
      keep(next);
    },
  });
  return { width, resizer };
}

// Whole dollars in the table; the exact figure is the cell's hover.
const whole = (v) => {
  const n = Math.round(Number(v) || 0);
  return n < 0 ? `($${(-n).toLocaleString('en-US')})` : `$${n.toLocaleString('en-US')}`;
};
const money = (v) => (v == null ? '-' : <span title={usd(v)}>{whole(v)}</span>);
const red = { color: 'hsl(var(--color-red))', fontWeight: 600 };
const SUB = { display: 'block', fontSize: 12, fontWeight: 400, color: 'var(--text-secondary)' };
// A cell's main line and, under it, its smaller second line.
const Two = ({ top, sub }) => (<>{top}{sub && <span style={SUB}>{sub}</span>}</>);
// Text wraps inside its column; figures stay on one line.
const HEAD = { position: 'relative', whiteSpace: 'normal', verticalAlign: 'bottom', lineHeight: 1.3, paddingLeft: 8, paddingRight: 8 };
const BODY = { whiteSpace: 'normal', overflowWrap: 'anywhere', verticalAlign: 'top', paddingLeft: 8, paddingRight: 8, paddingTop: 8, paddingBottom: 8 };
const FIG = { ...BODY, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', overflowWrap: 'normal' };

export default function ProgramTable({ projects, flags = {}, onOpen }) {
  const withMoney = Object.values(flags || {}).some((f) => f && f.budget != null);
  const cols = withMoney ? [...COLS, ...MONEY] : COLS;
  const boxRef = useRef(null);
  const box = useBoxWidth(boxRef);
  const { width, resizer } = useWidths(cols, box);
  return (
    <div className="acct-module">
      <div ref={boxRef} className="acct-report-wrap" style={{ background: 'var(--bg-card)', maxHeight: 'none', overflowX: 'hidden' }}>
        <table className="acct-report" aria-label="Program" data-program-table="" style={{ width: '100%', minWidth: 0, tableLayout: 'fixed' }}>
          <colgroup>
            {cols.map((c) => <col key={c.key} style={{ width: width(c.key) }} />)}
          </colgroup>
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c.key} scope="col" className={c.num ? 'acct-num' : undefined} style={HEAD}>
                  {c.label}<ColumnResizer {...resizer(c)} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => {
              const h = p.health || {};
              const f = flags?.[p.id] || {};
              const meta = HEALTH[h.state] || HEALTH.on_track;
              const days = p.targetFinishOn ? dayDiff(p.today, p.targetFinishOn) : null;
              const moves = (p.targetMoves || []).length;
              const cell = (k, body, extra = null) => (
                <td key={k} className={cols.find((c) => c.key === k)?.num ? 'acct-num' : undefined} style={{ ...(cols.find((c) => c.key === k)?.num ? FIG : BODY), ...(extra || {}) }}>{body}</td>
              );
              const unitCost = [
                f.forecast != null && p.squareFeet > 0 ? `${usd(Math.round((f.forecast / p.squareFeet) * 100) / 100)} / sq ft` : '',
                f.forecast != null && p.units > 0 ? `${whole(f.forecast / p.units)} / unit` : '',
              ].filter(Boolean);
              const cells = {
                // The job's name is the row's button: a keyboard or a screen
                // reader opens the job from it (a focusable row said nothing).
                name: <Two top={<button type="button" className="cj-link" style={{ color: 'inherit' }} onClick={(e) => { e.stopPropagation(); onOpen(p.id); }}>{p.name}</button>} sub={(JOB_TYPE[p.jobType] || JOB_TYPE.project).label} />,
                health: p.reportsOnly ? <span style={{ ...SUB, marginTop: 0 }}>Weekly report only</span> : (
                  <>
                    <StatusLabel size="sm" label={meta.label} color={meta.color} />
                    {h.noProperty && <span title="Link a property on Edit Job" style={{ ...SUB, ...red, marginTop: 4 }}>No Property</span>}
                    {h.overdueRfis > 0 && <span style={{ ...SUB, ...red, marginTop: 4 }}>{h.overdueRfis} overdue RFI{h.overdueRfis === 1 ? '' : 's'}</span>}
                    <span style={{ ...SUB, marginTop: 4 }}>{lastLogWords(h)}</span>
                  </>
                ),
                pct: `${Math.round(p.percentComplete || 0)}%`,
                target: p.targetFinishOn ? (
                  <>
                    <span style={{ whiteSpace: 'nowrap' }}>{formatDate(p.targetFinishOn, p.targetFinishOn)}</span>
                    {days != null && h.state !== 'complete' && <span style={days < 0 ? { ...SUB, ...red } : SUB}>{days < 0 ? `${-days} day${days === -1 ? '' : 's'} past` : daysWords(days)}</span>}
                    {moves > 0 && <span title={(p.targetMoves || []).map((m) => `${formatDate(m.at, m.at)}: ${m.reason}`).join('\n')} style={SUB}>moved {moves}x</span>}
                  </>
                ) : '-',
                milestone: h.nextMilestone ? <Two top={h.nextMilestone.name || 'Milestone'} sub={formatDate(h.nextMilestone.targetDate, h.nextMilestone.targetDate)} /> : '-',
                inspection: p.nextInspection ? <Two top={p.nextInspection.title} sub={formatDate(p.nextInspection.dueOn, p.nextInspection.dueOn)} /> : '-',
                budget: money(f.budget),
                actual: money(f.actual),
                forecast: money(f.forecast),
                unitCost: unitCost.length ? unitCost.map((t) => <span key={t} style={{ display: 'block' }}>{t}</span>) : '-',
              };
              return (
                <tr key={p.id} data-program-row={p.id} style={{ cursor: 'pointer' }} onClick={() => onOpen(p.id)}>
                  {cols.map((c) => cell(c.key, cells[c.key]))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {withMoney && <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 8 }}>Budget is the contract value plus approved changes; Actual is posted to the job's Project-Job in the books; Forecast and Unit Cost (per square foot and per unit) are worked out. Open a job's Money tab for the ledger lines.</div>}
    </div>
  );
}
