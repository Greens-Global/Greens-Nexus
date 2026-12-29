// Asset Management > Maintenance (Neil, 11/17/2026): the portfolio's view of the tickets, by
// property (GET /maintenance/portfolio - walled like the preventive roll-up). Tickets stay the
// work orders: a ticket opens on its property's Maintenance, "Open These in Tickets" goes to the
// desk. The work itself is on the page (12/27/2026): each property, then its open tickets, the
// one waiting longest first - it used to be five numbers and no way to see what they were.

import { useMemo, useState } from 'react';
import { SkeletonBlocks, ErrorBanner } from '../../../components/AsyncState';
import { formatDate, daysUntil } from '../../lib/format.js';
import { useMaintenancePortfolio } from '../../lib/tabSignals.js';
import { plural, longDays } from '../../lib/datesModel.js';
import { TICKET_STATUS } from '../../lib/propertyTickets.js';
import { TONE_COLOR } from '../shared/StatusBadge.jsx';
import { C, Sentence, FirstLine, Toolbar, SearchBox, LinkButton, Quiet, toneColor } from './tabParts.jsx';

const TICKETS_SHOWN = 6;

export const openTickets = () => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'tickets' } }));

/** How a ticket's wait reads: past its due day in red, else when it is due. */
export function dueWords(t) {
  const d = daysUntil(t.dueOn);
  if (d == null) return { text: '', tone: 'quiet' };
  if (d < 0) return { text: `${longDays(-d)} overdue`, tone: 'red' };
  return { text: d === 0 ? 'Due today' : `Due ${formatDate(t.dueOn)}`, tone: d === 0 ? 'live' : 'quiet' };
}

function preventiveWords(r) {
  if (!r.preventiveSchedules) return null;
  return (
    <span>
      {plural(r.preventiveSchedules, 'preventive schedule')}
      {r.preventiveOverdue > 0 && <span style={{ color: C.red, fontWeight: 600 }}>{` - ${r.preventiveOverdue} overdue`}</span>}
    </span>
  );
}

/** The tab's sentence from the endpoint's totals. */
export function maintenanceSentence(totals, onSetUp) {
  const t = totals || {};
  const parts = [];
  if (t.open) parts.push(<span key="o">{plural(t.open, 'open ticket')} at {plural(t.openProperties || 0, 'property', 'properties')}</span>);
  if (!t.preventiveSchedules) {
    parts.push(<span key="pm"><span style={{ color: C.muted, fontWeight: 400 }}>no preventive schedules yet</span>{onSetUp && <> - <LinkButton onClick={onSetUp}>Set Up the First</LinkButton></>}</span>);
  } else {
    parts.push(<span key="pm">{plural(t.preventiveSchedules, 'preventive schedule')}{t.preventiveOverdue > 0 && <span style={{ color: C.red }}>{` - ${t.preventiveOverdue} overdue`}</span>}</span>);
  }
  if (!t.open && t.total) parts.unshift(<span key="none">No open tickets</span>);
  return parts;
}

export function MaintenanceTab({ actions, assets, openAsset, onOpenTicket }) {
  const { data, status, reload } = useMaintenancePortfolio();
  const [query, setQuery] = useState('');
  const [all, setAll] = useState(() => new Set());

  const { open: rows, quiet } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hit = (r) => !q || `${r.propertyName || ''} ${(r.tickets || []).map((t) => `${t.subject} ${t.codeLabel}`).join(' ')}`.toLowerCase().includes(q);
    const list = ((data && data.properties) || []).filter(hit);
    return { open: list.filter((r) => r.open > 0), quiet: list.filter((r) => !(r.open > 0)) };
  }, [data, query]);

  if (status === 'loading') {
    return <div data-tab="maintenance" aria-busy="true"><FirstLine actions={actions} /><SkeletonBlocks count={4} height={36} borderRadius={8} /></div>;
  }
  if (status === 'denied') {
    return <><FirstLine actions={actions} /><Quiet>Maintenance across the portfolio is for the service desk and the Asset Management team. Each property&apos;s own Maintenance tab still shows its tickets.</Quiet></>;
  }
  if (status === 'error') {
    return <><FirstLine actions={actions} /><ErrorBanner message="Couldn't load the tickets right now - please try again." onRetry={reload} /></>;
  }

  const totals = (data && data.totals) || {};
  // "Set Up the First": the property with the most tickets, else the first property listed.
  const first = (data.properties || [])[0] || (assets || []).find((a) => a && !a.deleted && (a.kind || 'property') === 'property');
  const setUp = first ? () => openAsset?.(first.propertyId || first.id, 'maintenance') : null;

  return (
    <div data-tab="maintenance">
      <FirstLine actions={actions}>
        {totals.total || totals.preventiveSchedules
          ? <Sentence parts={maintenanceSentence(totals, setUp)} />
          : <Sentence parts={[<span key="n">No tickets have been filed at any property yet</span>, ...maintenanceSentence(totals, setUp).slice(-1)]} />}
      </FirstLine>
      <Toolbar right={<LinkButton onClick={openTickets} style={{ fontSize: 13 }}>Open These in Tickets</LinkButton>}>
        <SearchBox value={query} onChange={setQuery} placeholder="Search properties and tickets" />
      </Toolbar>
      {rows.map((r) => {
        const list = r.tickets || [];
        const shown = all.has(r.propertyId) ? list : list.slice(0, TICKETS_SHOWN);
        const extra = preventiveWords(r);
        return (
          <section key={r.propertyId} aria-label={r.propertyName} style={{ marginTop: 24 }}>
            <div className="am-prop-head">
              <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, minWidth: 0 }}>
                <button type="button" onClick={() => openAsset?.(r.propertyId, 'maintenance')} className="am-head-link">{r.propertyName}</button>
              </h3>
              <span style={{ fontSize: 13, color: C.muted }}>{plural(r.open, 'open ticket')}{r.total > r.open ? ` of ${r.total}` : ''}{extra ? <>{' · '}{extra}</> : null}</span>
            </div>
            {shown.map((t) => {
              const [label, tone] = TICKET_STATUS[t.status] || [t.status, 'mut'];
              const due = dueWords(t);
              return (
                <button key={t.id} type="button" className="am-ticket" aria-label={`${t.codeLabel}: ${t.subject}`}
                  onClick={() => (onOpenTicket ? onOpenTicket(r.propertyId, t.id) : openAsset?.(r.propertyId, 'maintenance'))}>
                  <span className="am-ticket-what"><b>{t.subject}</b><span> {t.codeLabel}</span></span>
                  <span style={{ color: TONE_COLOR[tone] || TONE_COLOR.mut, fontWeight: 500 }}>{t.assigned || t.status !== 'open' ? label : 'Unassigned'}</span>
                  <span style={{ color: C.muted }}>{t.createdAt ? `Opened ${formatDate(t.createdAt)}` : ''}</span>
                  <span className="am-ticket-due" style={{ color: toneColor(due.tone), fontWeight: due.tone === 'red' ? 600 : 400 }}>{due.text}</span>
                </button>
              );
            })}
            {list.length > TICKETS_SHOWN && (
              <div style={{ paddingTop: 10 }}>
                <LinkButton style={{ fontSize: 13 }} onClick={() => setAll((s) => { const n = new Set(s); if (n.has(r.propertyId)) n.delete(r.propertyId); else n.add(r.propertyId); return n; })}>
                  {all.has(r.propertyId) ? 'Show Fewer' : `Show ${list.length - TICKETS_SHOWN} More`}
                </LinkButton>
              </div>
            )}
          </section>
        );
      })}
      {!rows.length && <Quiet>{query ? 'Nothing matches.' : totals.total || totals.preventiveSchedules ? 'No property has an open ticket.' : 'No property has a ticket or a preventive schedule yet.'}</Quiet>}
      {quiet.length > 0 && (
        <section aria-label="No Open Tickets" style={{ marginTop: 28 }}>
          <h3 style={{ margin: 0, fontSize: 13, fontWeight: 600, paddingBottom: 8, borderBottom: `1px solid ${C.line}` }}>No Open Tickets</h3>
          {quiet.map((r) => (
            <button key={r.propertyId} type="button" className="am-ticket" onClick={() => openAsset?.(r.propertyId, 'maintenance')}>
              <span className="am-ticket-what">{r.propertyName}</span>
              <span style={{ color: C.muted }}>{plural(r.total, 'ticket')} so far</span>
              <span style={{ color: C.muted }}>{r.lastCreatedAt ? `Last on ${formatDate(r.lastCreatedAt)}` : ''}</span>
              <span className="am-ticket-due" style={{ color: C.muted }}>{preventiveWords(r)}</span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}

export default MaintenanceTab;
