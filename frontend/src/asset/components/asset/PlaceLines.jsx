// The whole place on a property's page (One Place, Neil, 12/05/2026, merge 2).
// What the property is connected to, said once under its name, and one quiet
// block per module on the Overview's rail: Operations, On Site Today, the
// tasks filed at the place, Marketing and the Underwriting deals about it.
// Words and hairlines only (Neil,
// 11/17/2026): no tiles, no pills, a state as plain colored text in its own
// line. The server sends null for a section this person may not see
// (backend/place_view.py) and the page draws nothing for it. Every line opens
// the module that owns it - nothing here is a second copy of a module's screen.
import { openFacility } from '../../../operations/facilityChoice.js';
import { openTaskAnywhere, openTaskProject } from '../../../tasks/openTask.js';
import {
  adsOver, adsWords, hasConnections, listingWords, onSiteState, onSiteSummary, operationsWords, siteWords, taskDue,
} from '../../lib/propertyPlace.js';

const link = { border: 'none', background: 'none', padding: 0, fontFamily: 'inherit', fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-green))', cursor: 'pointer', textDecoration: 'none' };
const line = { fontSize: 13, color: 'var(--text-primary)', lineHeight: 1.5, margin: 0 };
const dim = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5, margin: 0 };
const small = { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5, margin: '6px 0 0' };
const red = { color: 'hsl(var(--color-red))', fontWeight: 600 };
const go = (view, sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: sub ? { view, sub } : { view } }));

/** Under the property's name: "Connected to Cubby facility X · Ledger entity 61000 · Work site Y · Deal Z". */
export function ConnectedTo({ connected, mayOpenOperations = false }) {
  if (!hasConnections(connected)) return null;
  const { facility, entity, workSites = [], deals } = connected;
  const parts = [];
  if (facility) {
    parts.push(
      <span key="f">
        Cubby facility{' '}
        {mayOpenOperations
          ? <button type="button" className="at-place-link" onClick={() => openFacility(facility.id)}>{facility.name}</button>
          : <b>{facility.name}</b>}
        {!facility.confirmed && <span className="pt-dim"> (matched by name)</span>}
      </span>,
    );
  }
  if (entity) parts.push(<span key="e">Ledger entity <b>{entity.code}</b>{!entity.own && <span className="pt-dim"> (its lead property&apos;s)</span>}</span>);
  if (workSites.length) parts.push(<span key="w">{workSites.length === 1 ? 'Work site' : 'Work sites'} <b>{siteWords(workSites.map((s) => s.name))}</b></span>);
  (deals || []).forEach((d) => parts.push(
    <span key={`d-${d.id}`}>Deal <button type="button" className="at-place-link" onClick={() => go('investor-relations', 'investor-funds')}>{d.name}</button></span>,
  ));
  return (
    <div className="at-place" aria-label="Connected To">
      <span className="pt-dim">Connected to</span>
      {parts.map((node, i) => <span key={node.key}>{i > 0 && <span className="pt-sep" aria-hidden="true">·</span>}{node}</span>)}
    </div>
  );
}

export const OpenOperations = ({ operations }) => (
  <button type="button" style={link} onClick={() => openFacility(operations.facilityId)}>Open Operations</button>
);

/** Operations, from Cubby: units rented, what is left, who is past due. Counts only. */
export function OperationsLines({ operations }) {
  const w = operationsWords(operations);
  if (!w.rented) return <p style={dim}>No figures from Cubby yet for {operations.name}.</p>;
  return (
    <div>
      <p style={line}>{w.rented}</p>
      {w.rest && <p style={dim}>{w.rest}</p>}
      {w.pastDue && <p style={{ ...line, ...red }}>{w.pastDue}</p>}
      {w.asOf && <p style={small}>{w.asOf}</p>}
    </div>
  );
}

/** Who is clocked in or on today's shared schedule at the property's work sites. */
export function OnSiteLines({ onSite }) {
  const people = onSite.people || [];
  const where = siteWords(onSite.sites || []);
  if (!people.length) return <p style={dim}>Nobody is clocked in or scheduled at {where || 'this place'} today.</p>;
  const summary = onSiteSummary(onSite);
  return (
    <div>
      {summary && <p style={{ ...dim, marginBottom: 6 }}>{summary}</p>}
      {people.map((p) => (
        <div key={p.email} style={{ padding: '5px 0' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
            {p.name}
            {p.state === 'in' && <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--wk-live)', flex: 'none' }} />}
          </span>
          <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)' }}>{onSiteState(p)}</span>
        </div>
      ))}
      {onSite.more > 0 && <p style={small}>and {onSite.more} more</p>}
    </div>
  );
}

/** The open tasks in the facility's Tasks project - rows inside the page's Work block. */
export function PlaceTasks({ tasks }) {
  if (!tasks || !tasks.open) return null;
  const items = tasks.items || [];
  const rest = tasks.open - items.length;
  return (
    <div aria-label="Tasks at This Place">
      {items.map((t) => {
        const due = taskDue(t);
        return (
          <button key={t.id} type="button" onClick={() => openTaskAnywhere(t.id)}
            style={{ display: 'block', width: '100%', textAlign: 'left', padding: '6px 0', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>
            <span style={{ display: 'block', fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>{t.title || 'Untitled task'}</span>
            <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)' }}>
              Task{t.code ? ` ${t.code}` : ''}{' · '}<span style={due.overdue ? red : undefined}>{due.text}</span>
            </span>
          </button>
        );
      })}
      {rest > 0 && (
        <p style={small}>
          and {rest} more open {rest === 1 ? 'task' : 'tasks'} in{' '}
          <button type="button" style={{ ...link, fontSize: 12 }} onClick={() => openTaskProject(tasks.projectId)}>{tasks.projectName || 'its project'}</button>
          {tasks.overdue > items.filter((t) => t.overdue).length ? <>{' - '}<span style={red}>{tasks.overdue} overdue in all</span></> : null}
        </p>
      )}
    </div>
  );
}

export const OpenMarketing = () => <button type="button" style={link} onClick={() => go('marketing')}>Open Marketing</button>;

/** The place's Google listing and this month's ads - only what is connected, never a sample. */
export function MarketingLines({ marketing }) {
  const listings = marketing.listings || [];
  if (!listings.length && !marketing.ads) return <p style={dim}>No Google listing or ads campaign is matched to {marketing.site || 'this place'} yet.</p>;
  return (
    <div>
      {listings.map((l) => (
        <div key={l.title} style={{ padding: '2px 0' }}>
          <p style={line}>{listings.length > 1 ? `${l.title}: ` : 'Google listing: '}{listingWords(l)}</p>
        </div>
      ))}
      {marketing.ads && (
        <p style={{ ...line, marginTop: listings.length ? 4 : 0 }}>
          Google Ads: <span style={adsOver(marketing.ads) ? red : undefined}>{adsWords(marketing.ads)}</span>
        </p>
      )}
    </div>
  );
}

/** The Underwriting deals about this place: a name, its kind and its stage - never a figure. */
export function UnderwritingLines({ underwriting }) {
  const deals = underwriting?.deals || [];
  if (!deals.length) return null;
  return (
    <div aria-label="Deals About This Place">
      {deals.map((d) => (
        <button key={d.id} type="button" onClick={() => go('underwriting', `d:${d.id}`)}
          style={{ display: 'block', width: '100%', textAlign: 'left', padding: '5px 0', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>
          <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-green))' }}>{d.name}</span>
          <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)' }}>{[d.kind, d.stage].filter(Boolean).join(' - ')}</span>
        </button>
      ))}
    </div>
  );
}
