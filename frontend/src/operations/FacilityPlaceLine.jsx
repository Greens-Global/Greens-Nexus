// One line under the Operations filters while one facility is picked (One
// Place, Neil, 12/05/2026, merge 3): the way out to the same place in the
// rest of Nexus - Open Property, its open tickets, tasks, the job, who is on
// site, Report a Problem. Words and separators only; a part the server left
// null (this person could not open it in its own module) is not drawn.
import { lazy, Suspense, useState } from 'react';
import ViewErrorBoundary from '../components/ViewErrorBoundary';
import { hasPlace, onSiteWords, openJob, openProperty, openPropertyTickets, openTasks, taskWords, ticketWords } from './facilityPlaces';

// The ticket form reads the Tasks store; it is loaded only when asked for.
const Composer = lazy(() => import('../asset/components/maintenance/ticketMounts.jsx').then((m) => ({ default: m.PropertyTicketComposer })));

const red = { color: 'hsl(var(--color-red))', fontWeight: 600 };

export default function FacilityPlaceLine({ place }) {
  const [reporting, setReporting] = useState(false);
  if (!hasPlace(place)) return null;
  const { property, tickets, jobs, tasks, onSite } = place;
  const parts = [];
  if (property) parts.push(<button key="p" type="button" className="ops-place-link" onClick={() => openProperty(property.id)}>Open Property</button>);
  const tw = ticketWords(tickets);
  if (tickets && property) {
    parts.push(
      <span key="t">
        {tw.text
          ? <button type="button" className="ops-place-link" onClick={() => openPropertyTickets(property.id)}>{tw.text}</button>
          : 'No open tickets'}
        {tw.flag && <>, <span style={red}>{tw.flag}</span></>}
      </span>,
    );
  }
  const kw = taskWords(tasks);
  if (tasks) {
    parts.push(
      <span key="k">
        {kw.text ? <button type="button" className="ops-place-link" onClick={() => openTasks(place)}>{kw.text}</button> : 'No open tasks'}
        {kw.flag && <>, <span style={red}>{kw.flag}</span></>}
      </span>,
    );
  }
  (jobs?.items || []).forEach((j) => parts.push(
    <span key={`j-${j.id}`}>Job <button type="button" className="ops-place-link" onClick={() => openJob(j.id)}>{j.name}</button></span>,
  ));
  if (jobs && jobs.open > (jobs.items || []).length) parts.push(<span key="jm">{jobs.open - jobs.items.length} more {jobs.open - jobs.items.length === 1 ? 'job' : 'jobs'}</span>);
  if (onSite) parts.push(<span key="o" title={(onSite.people || []).map((x) => x.name).join(', ') || undefined}>{onSiteWords(onSite)}</span>);
  if (property) parts.push(<button key="r" type="button" className="ops-place-link" onClick={() => setReporting(true)}>Report a Problem</button>);
  if (!parts.length) return null;
  return (
    <>
      <p className="ops-place" aria-label="This Place in Nexus">
        {property && <span className="ops-place-name">{property.name}</span>}
        {parts.map((node, i) => <span key={node.key}>{(i > 0 || property) && <span className="ops-place-sep" aria-hidden="true">·</span>}{node}</span>)}
      </p>
      {reporting && property && (
        <ViewErrorBoundary>
          <Suspense fallback={null}>
            <Composer property={{ id: property.id, name: property.name }}
              onClose={() => { setReporting(false); window.dispatchEvent(new CustomEvent('nexus:tickets-changed', { detail: { propertyId: property.id } })); }} />
          </Suspense>
        </ViewErrorBoundary>
      )}
    </>
  );
}
