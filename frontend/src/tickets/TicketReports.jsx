// Tickets > Reports (Oct 2026). Every number comes from the server
// (GET /task-tickets/reports - backend/ticket_reports.py build_report, the
// same builder the CSV and the Monday Weekly Ticket Report email use), so the
// report sees every ticket the caller may see over the chosen dates, with the
// honest-SLA pauses, instead of whatever the list happened to have loaded.
// Nothing is computed here beyond formatting and sorting.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, ArrowUp, ArrowDown, ArrowUpDown, Mail } from 'lucide-react';
import { api } from '../api';
import { dialog as appDialog } from '../ui/dialog';
import { NX, FONT, btn, input as inputStyle, PRIORITY_META } from '../tasks/theme';
import { FS } from '../lib/typeScale';
import { SECTION_RULE, SECTION_TITLE } from '../lib/sectionLook';
import AsyncSection, { SkeletonBlocks } from '../components/AsyncState';
import { formatDate, formatMonthDay } from '../lib/datetime';
import { presetRange, fmtHours, weeklyHint, reportWords } from './ticketReportRange';
import { DateInput } from '../ui/DateInput';

const PRESETS = [
  ['this_week', 'This Week'], ['last_week', 'Last Week'], ['last_30', 'Last 30 Days'],
  ['this_quarter', 'This Quarter'], ['custom', 'Custom'],
];
const PRIORITIES = ['urgent', 'high', 'medium', 'low'];
const PRIORITY_LABEL = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };
const SERIES = [
  { key: 'created', label: 'Created', color: NX.blue },
  { key: 'resolved', label: 'Resolved', color: NX.green },
  { key: 'breached', label: 'Breached', color: NX.red },
];
const BREAKDOWNS = [
  ['type', 'By Type'], ['priority', 'By Priority'], ['department', 'By Department'],
  ['helpTopic', 'By Help Topic'], ['serviceArea', 'By Service Area'], ['company', 'By Company'],
  ['source', 'By Source'],
];

const fmtPct = (p) => (p == null ? '-' : `${p}%`);
const fmtCsat = (c) => (c == null ? '-' : `${c.toFixed(1)}/5`);

const th = { padding: '8px 10px', fontSize: 12, fontWeight: 700, color: NX.dim, textAlign: 'left', borderBottom: `1px solid ${NX.border}`, whiteSpace: 'nowrap' };
const td = { padding: '8px 10px', fontSize: 13, color: NX.ink, borderBottom: `1px solid ${NX.border2}`, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' };
const num = { textAlign: 'right' };

// A table that scrolls sideways inside its card on a phone, never the page.
function ScrollTable({ minWidth = 480, children }) {
  return (
    <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch', maxWidth: '100%' }}>
      <table style={{ width: '100%', minWidth, borderCollapse: 'collapse', fontFamily: FONT }}>{children}</table>
    </div>
  );
}

// The 11/17 look: a section is a title over a hairline, never a box - and
// since 12/12/2026 Tasks Home's section look (lib/sectionLook): the title a
// step up from what is under it, the darker rule under the title, room
// between sections (--tk-sec-gap, tighter on a phone).
function Section({ title, children }) {
  return (
    <section style={{ minWidth: 0 }}>
      <h3 style={{ margin: '0 0 14px', padding: '0 0 9px', fontSize: SECTION_TITLE, fontWeight: 700, color: NX.ink, letterSpacing: '-0.01em', borderBottom: SECTION_RULE }}>{title}</h3>
      {children}
    </section>
  );
}

const TONE = { late: NX.red, good: NX.green };

// The period in words, then the four measures as plain rows - the figure in
// ink, what it is measured against in a quiet tail. No tiles.
function Summary({ k }) {
  const { lead, lines } = reportWords(k);
  const met = (pct) => (pct == null ? NX.ink : pct < 80 ? NX.red : NX.ink);
  const rows = [
    ['First Reply', fmtHours(k.firstResponseMedianHours), `at the median, ${fmtHours(k.firstResponseAvgHours)} on average`,
      fmtPct(k.firstResponseMetPct), `within target, ${k.firstResponseMeasured} measured`, met(k.firstResponseMetPct)],
    ['Resolution', fmtHours(k.resolutionMedianHours), 'at the median, paused time left out',
      fmtPct(k.slaMetPct), `within SLA, ${k.slaMeasured} resolved with a target`, met(k.slaMetPct)],
    ['Reopened', String(k.reopened ?? 0), k.reopened ? 'came back after being resolved' : 'none came back', '', '', NX.ink],
    ['Satisfaction', fmtCsat(k.csatAvg), `${k.csatCount} rated`, '', '', NX.ink],
  ];
  const fig = { fontWeight: 650, color: NX.ink, fontVariantNumeric: 'tabular-nums' };
  return (
    <div data-testid="ticket-report-summary" style={{ marginTop: 10 }}>
      <h2 style={{ margin: 0, fontSize: FS.page, fontWeight: 700, color: NX.ink, letterSpacing: '-0.02em', lineHeight: 1.2 }}>{lead}</h2>
      <p style={{ margin: '8px 0 0', fontSize: FS.read, color: NX.dim, lineHeight: 1.5 }}>
        {lines.map((l, i) => (
          <span key={l.text} style={TONE[l.tone] ? { color: TONE[l.tone], fontWeight: 600 } : undefined}>{i ? ' ' : ''}{l.text}</span>
        ))}
      </p>
      <dl style={{ margin: '20px 0 0', maxWidth: 860 }}>
        {rows.map(([label, a, aTail, b, bTail, bColor]) => (
          <div key={label} style={{ display: 'grid', gridTemplateColumns: 'minmax(96px, 150px) minmax(0, 1fr)', columnGap: 16, padding: '10px 0', borderTop: `1px solid ${NX.border2}`, fontSize: FS.read, lineHeight: 1.5 }}>
            <dt style={{ color: NX.dim }}>{label}</dt>
            <dd style={{ margin: 0, color: NX.dim, display: 'flex', flexWrap: 'wrap', columnGap: 28, rowGap: 2 }}>
              <span><span style={fig}>{a}</span> {aTail}</span>
              {b && <span><span style={{ ...fig, color: bColor }}>{b}</span> {bTail}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function TrendChart({ trend, granularity }) {
  const max = Math.max(1, ...trend.flatMap((b) => SERIES.map((s) => b[s.key])));
  const H = 140;
  return (
    <div>
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 10 }}>
        {SERIES.map((s) => (
          <span key={s.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: NX.dim }}>
            <span style={{ width: 9, height: 9, borderRadius: 3, background: s.color }} /> {s.label}
          </span>
        ))}
      </div>
      <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
        <div role="img" aria-label="Created, resolved and breached tickets over time"
          style={{ display: 'flex', alignItems: 'flex-end', gap: 6, minWidth: trend.length * 34, height: H + 22 }}>
          {trend.map((b) => (
            <div key={b.key} title={`${granularity === 'week' ? 'Week of ' : ''}${formatDate(b.key)}: ${b.created} created, ${b.resolved} resolved, ${b.breached} breached`}
              style={{ flex: '1 0 28px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: H }}>
                {SERIES.map((s) => (
                  <div key={s.key} style={{ width: 7, borderRadius: 3, background: s.color, height: b[s.key] ? Math.max(3, (b[s.key] / max) * H) : 0 }} />
                ))}
              </div>
              <span style={{ fontSize: 11, color: NX.faint, whiteSpace: 'nowrap' }}>{formatMonthDay(b.key)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function AgingTable({ aging }) {
  const rows = [...aging.buckets, { key: 'paused', label: 'Paused', ...aging.paused }];
  return (
    <>
      <ScrollTable minWidth={460}>
        <thead><tr>
          <th style={th}>Age</th><th style={{ ...th, ...num }}>Total</th>
          {PRIORITIES.map((p) => <th key={p} style={{ ...th, ...num }}>{PRIORITY_LABEL[p]}</th>)}
        </tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td style={{ ...td, fontWeight: r.key === 'paused' ? 700 : 500 }}>{r.label}</td>
              <td style={{ ...td, ...num, fontWeight: 700 }}>{r.total}</td>
              {PRIORITIES.map((p) => <td key={p} style={{ ...td, ...num, color: r.byPriority[p] ? (PRIORITY_META[p]?.color || NX.ink) : NX.faint }}>{r.byPriority[p]}</td>)}
            </tr>
          ))}
        </tbody>
      </ScrollTable>
      <div style={{ fontSize: 12, color: NX.faint, marginTop: 8 }}>
        Age counts only the time the SLA clock ran. Paused tickets ({aging.paused.waitingOnRequester} waiting on the requester, {aging.paused.pendingApproval} pending approval) are not aging.
      </div>
    </>
  );
}

const AGENT_COLS = [
  { key: 'name', label: 'Agent' },
  { key: 'open', label: 'Open', num: true },
  { key: 'resolved', label: 'Resolved', num: true },
  { key: 'firstResponseMedianHours', label: 'Median First Response', num: true, fmt: fmtHours },
  { key: 'resolutionMedianHours', label: 'Median Resolution', num: true, fmt: fmtHours },
  { key: 'slaMetPct', label: 'SLA Met', num: true, fmt: fmtPct },
  { key: 'csatAvg', label: 'CSAT', num: true, fmt: fmtCsat },
  { key: 'oldestOpenDays', label: 'Oldest Open', num: true, fmt: (d) => (d == null ? '-' : `${d} days`) },
];

function sortAgents(agents, sort) {
  const col = AGENT_COLS.find((c) => c.key === sort.key) || AGENT_COLS[1];
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...agents].sort((a, b) => {
    const av = a[col.key]; const bv = b[col.key];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;        // no value always last
    if (bv == null) return -1;
    if (typeof av === 'string') return av.localeCompare(bv) * dir;
    return (av - bv) * dir;
  });
}

function AgentTable({ agents }) {
  const [sort, setSort] = useState({ key: 'open', dir: 'desc' });
  const rows = useMemo(() => sortAgents(agents, sort), [agents, sort]);
  const onSort = (key) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  if (!agents.length) return <div style={{ fontSize: 13, color: NX.faint, padding: '12px 0' }}>No tickets in this range.</div>;
  return (
    <ScrollTable minWidth={760}>
      <thead><tr>
        {AGENT_COLS.map((c) => {
          const Icon = sort.key !== c.key ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
          return (
            <th key={c.key} style={{ ...th, ...(c.num ? num : {}) }} aria-sort={sort.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
              <button type="button" onClick={() => onSort(c.key)} style={{ ...btn('ghost'), padding: 0, fontSize: 12, fontWeight: 700, color: sort.key === c.key ? NX.ink : NX.dim }}>
                {c.label} <Icon size={11} />
              </button>
            </th>
          );
        })}
      </tr></thead>
      <tbody>
        {rows.map((a) => (
          <tr key={`${a.kind}:${a.email || a.name}`}>
            {AGENT_COLS.map((c) => (
              <td key={c.key} style={{ ...td, ...(c.num ? num : {}), ...(c.key === 'name' ? { fontWeight: 600, color: a.kind === 'agent' ? NX.ink : NX.dim } : {}) }}>
                {c.fmt ? c.fmt(a[c.key]) : a[c.key]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </ScrollTable>
  );
}

function BreakdownTable({ rows }) {
  if (!rows.length) return <div style={{ fontSize: 13, color: NX.faint, padding: '12px 0' }}>Nothing to show.</div>;
  const max = Math.max(1, ...rows.map((r) => r.created));
  return (
    <ScrollTable minWidth={340}>
      <thead><tr>
        <th style={th}>Name</th><th style={{ ...th, ...num }}>Created</th><th style={{ ...th, ...num }}>Resolved</th><th style={{ ...th, ...num }}>Open</th>
      </tr></thead>
      <tbody>
        {rows.slice(0, 10).map((r) => (
          <tr key={r.key || '-'}>
            <td style={{ ...td, maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' }} title={r.label}>
              {r.label}
              <div style={{ height: 4, marginTop: 4, borderRadius: 4, background: NX.surface2, overflow: 'hidden' }}>
                <div style={{ height: '100%', width: `${(r.created / max) * 100}%`, background: NX.blue, borderRadius: 4 }} />
              </div>
            </td>
            <td style={{ ...td, ...num, fontWeight: 700 }}>{r.created}</td>
            <td style={{ ...td, ...num }}>{r.resolved}</td>
            <td style={{ ...td, ...num }}>{r.open}</td>
          </tr>
        ))}
      </tbody>
    </ScrollTable>
  );
}

function WeeklyEmailSwitch({ pref, onChange }) {
  const [busy, setBusy] = useState(false);
  if (!pref?.eligible) return null;
  const off = !pref.deskEnabled;
  const on = !off && pref.on;
  const toggle = async () => {
    setBusy(true);
    try { onChange(await api.setTicketWeeklyEmail(!pref.on)); }
    catch (e) { appDialog.alert(`Could not change the weekly email: ${e?.message || 'please try again.'}`, { title: 'Not Saved' }); }
    finally { setBusy(false); }
  };
  return (
    <button type="button" onClick={toggle} disabled={busy || off} title={weeklyHint(pref)} aria-pressed={on}
      style={{ ...btn('outline'), padding: '7px 11px', fontSize: 13, opacity: busy || off ? 0.6 : 1, cursor: off ? 'not-allowed' : 'pointer' }}>
      <Mail size={14} /> Weekly Email: {on ? 'On' : 'Off'}
    </button>
  );
}

// "YYYY-MM-DD" -> that local day as a Date (the presets count from it).
const dayOf = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
};

// `listFilters`: the list's current filters that the server understands -
// { priority, type, department, assignee, service_area } ('' = any,
// 'none' = the field is blank).
// `filterLabels`: their human labels for the chips.
// `toolbar`: { start, end } - two places in the desk's toolbar (Tickets'
// own row, after Filters and before + New). Given both, the range presets
// stand right after Filters and Export CSV just before + New, on the one
// toolbar line (Neil, 12/09/2026); without them (a phone, a test) the
// controls keep their own row at the top of the report.
export default function TicketReports({ listFilters = {}, filterLabels = [], companies = [], toolbar = null, initialPreset = 'last_30' }) {
  // The viewer's zone and today there, from the server: the presets count
  // days the way the server buckets them, not the way this browser does.
  const [meta, setMeta] = useState(null);
  const [preset, setPreset] = useState(initialPreset);
  const [customRange, setCustom] = useState(null);
  const [company, setCompany] = useState('');
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let alive = true;
    Promise.resolve().then(() => api.getTicketReportMeta())
      .then((m) => { if (alive) setMeta(m || {}); })
      .catch(() => { if (alive) setMeta({}); });   // fall back to this browser's date
    return () => { alive = false; };
  }, []);
  const today = useMemo(() => dayOf(meta?.today), [meta]);
  const custom = customRange || presetRange('last_30', today);

  const [start, end] = preset === 'custom' ? custom : presetRange(preset, today);
  const params = useMemo(() => {
    const p = { start, end, company };
    for (const [k, v] of Object.entries(listFilters)) if (v) p[k] = v;
    return Object.fromEntries(Object.entries(p).filter(([, v]) => v));
  }, [start, end, company, listFilters]);
  const key = JSON.stringify(params);
  const ready = meta !== null;

  const load = useCallback(() => {
    let alive = true;
    if (!ready) return () => { alive = false; };
    Promise.resolve()
      .then(() => {
        if (alive) setState((s) => ({ loading: true, error: null, data: s.data }));
        return api.getTicketReport(params);
      })
      .then((data) => { if (alive) setState({ loading: false, error: null, data }); })
      .catch((error) => { if (alive) setState({ loading: false, error, data: null }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready]);
  useEffect(() => load(), [load]);

  const exportCsv = async () => {
    setExporting(true);
    try {
      const { blob, filename } = await api.ticketReportCsv(params);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename || 'ticket-report.csv';
      a.click();
      // Revoked a beat later, as TicketsView's export does - an immediate
      // revoke can cancel the download in some browsers.
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      appDialog.alert(`The CSV couldn't be exported: ${e?.message || 'please try again.'}`, { title: 'Export Failed' });
    } finally { setExporting(false); }
  };

  const data = state.data;
  const k = data?.kpis;
  const customBad = preset === 'custom' && (!custom[0] || !custom[1] || custom[1] < custom[0]);
  const inToolbar = !!(toolbar?.start && toolbar?.end);

  const rangeControls = (
    <>
      <div className="scroll-tabs" role="tablist" aria-label="Date range"
        style={{ display: 'flex', gap: 2, background: NX.border2, borderRadius: 9, padding: 2, maxWidth: '100%' }}>
        {PRESETS.map(([kk, lab]) => (
          <button key={kk} type="button" role="tab" aria-selected={preset === kk} onClick={() => setPreset(kk)} style={{
            ...btn('ghost'), padding: '6px 10px', borderRadius: 7, whiteSpace: 'nowrap', fontSize: 13,
            background: preset === kk ? NX.surface : 'transparent', color: preset === kk ? NX.ink : NX.dim,
            boxShadow: preset === kk ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
          }}>{lab}</button>
        ))}
      </div>
      {preset === 'custom' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <DateInput ariaLabel="Start date" className="" value={custom[0]} max={custom[1]} onChange={(v) => setCustom([v, custom[1]])} style={{ ...inputStyle, width: 150, padding: '6px 8px', fontSize: 13 }} />
          <span style={{ color: NX.faint, fontSize: 12 }}>to</span>
          <DateInput ariaLabel="End date" className="" value={custom[1]} min={custom[0]} onChange={(v) => setCustom([custom[0], v])} style={{ ...inputStyle, width: 150, padding: '6px 8px', fontSize: 13 }} />
        </div>
      )}
      {companies.length > 1 && (
        <select aria-label="Company" value={company} onChange={(e) => setCompany(e.target.value)} style={{ ...inputStyle, width: 'auto', minWidth: 150, padding: '6px 8px', fontSize: 13 }}>
          <option value="">All Companies</option>
          {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      )}
    </>
  );
  const outControls = (
    <>
      <WeeklyEmailSwitch pref={meta?.weeklyEmail} onChange={(p) => setMeta((m) => ({ ...m, weeklyEmail: p }))} />
      <button type="button" onClick={exportCsv} disabled={exporting || customBad} style={{ ...btn('outline'), padding: '7px 11px', fontSize: 13, opacity: exporting ? 0.6 : 1 }}>
        <Download size={14} /> {exporting ? 'Exporting…' : 'Export CSV'}
      </button>
    </>
  );

  return (
    <div className="tk-report" style={{ display: 'flex', flexDirection: 'column', gap: 14, fontFamily: FONT, minWidth: 0, maxWidth: 1160 }} data-testid="ticket-reports">
      {inToolbar ? (
        <>
          {createPortal(rangeControls, toolbar.start)}
          {createPortal(outControls, toolbar.end)}
        </>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {rangeControls}
          <div style={{ display: 'flex', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>{outControls}</div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 12, color: NX.dim }}>
        <span>{data?.range?.label || `${formatDate(start)} - ${formatDate(end)}`}</span>
        {filterLabels.map((l) => <span key={l} style={{ color: NX.ink, fontWeight: 600 }}>{l}</span>)}
        {filterLabels.length > 0 && <span style={{ color: NX.faint }}>from the list&apos;s filters</span>}
      </div>
      {meta?.weeklyEmail?.eligible && (
        // Says what it is about: on its own line the hint read as a stray sentence.
        <div data-testid="ticket-weekly-hint" style={{ fontSize: 12, color: NX.faint, marginTop: -8 }}>
          <span style={{ fontWeight: 600, color: NX.dim }}>Weekly Email:</span> {weeklyHint(meta.weeklyEmail)}
        </div>
      )}

      {customBad ? (
        <div style={{ fontSize: 13, color: NX.dim, padding: 12 }}>Pick a start date on or before the end date.</div>
      ) : (
        <AsyncSection loading={!ready || (state.loading && !data)} error={state.error} onRetry={load}
          errorMessage="The report couldn't be loaded right now - please try again."
          isEmpty={!!data && !data.hasTickets}
          emptyContent={<div style={{ fontSize: 13, color: NX.faint, textAlign: 'center', padding: 32 }}>No tickets in this range.</div>}
          skeleton={<SkeletonBlocks count={6} height={28} />}>
          {/* Only a report with tickets is drawn: an empty one shows the line above, and nothing below is read from it. */}
          {data?.hasTickets && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--tk-sec-gap)', opacity: state.loading ? 0.6 : 1, transition: 'opacity 0.15s' }}>
              <Summary k={k} />

              <Section title={data.range.granularity === 'week' ? 'Trend by Week' : 'Trend by Day'}>
                <TrendChart trend={data.trend} granularity={data.range.granularity} />
              </Section>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 'var(--tk-sec-gap) 40px' }}>
                <Section title="Open Tickets by Age"><AgingTable aging={data.aging} /></Section>
                <Section title="Recurring Subjects">
                  {data.recurring.length === 0
                    ? <div style={{ fontSize: 13, color: NX.faint }}>No repeats in this range - every subject is unique.</div>
                    : (
                      <div>
                        {data.recurring.map((g) => (
                          <div key={g.label} style={{ display: 'flex', alignItems: 'baseline', gap: 16, minWidth: 0, padding: '8px 0', borderBottom: `1px solid ${NX.border2}` }}>
                            <span style={{ flex: 1, minWidth: 0, fontSize: 13, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{g.label}</span>
                            <span style={{ flexShrink: 0, fontSize: 13, fontWeight: 600, color: NX.dim, fontVariantNumeric: 'tabular-nums' }}>{g.count} times</span>
                          </div>
                        ))}
                        <div style={{ fontSize: 12, color: NX.faint, marginTop: 8 }}>Repeats often signal a fix-once or replacement opportunity, not more repairs.</div>
                      </div>
                    )}
                </Section>
              </div>

              <Section title="By Agent"><AgentTable agents={data.agents} /></Section>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', gap: 'var(--tk-sec-gap) 40px' }}>
                {BREAKDOWNS.map(([dim, title]) => (
                  <Section key={dim} title={title}><BreakdownTable rows={data.breakdowns[dim] || []} /></Section>
                ))}
              </div>
            </div>
          )}
        </AsyncSection>
      )}
    </div>
  );
}
