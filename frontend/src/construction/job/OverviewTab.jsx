// A job's Overview (the 12/27/2026 pass): what the job needs, what is next,
// who has been on site - then the job's facts down the side. It replaces
// twelve boxes that mostly said "None yet": a part with nothing in it is not
// drawn, and what can be started is one short list of links.
import { lazy, Suspense, useEffect, useState } from 'react';
import { api } from '../../api';
import { ErrorBanner, ModalLoading, SkeletonBlocks } from '../../components/AsyncState';
import MentionedIn from '../../components/MentionedIn';
import PapersLink from '../../components/PapersLink';
import PersonLink from '../../components/PersonLink';
import ProgressTrack from '../../ui/ProgressTrack';
import { dialog } from '../../ui/dialog';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { openNotificationTarget } from '../../lib/openTarget';
import { openTaskAnywhere } from '../../tasks/openTask';
import { formatDate } from '../../lib/datetime';
import { formatHoursWords } from '../../lib/hoursText';
import { LOG_STATUS, personName } from '../ui';
import { healthFacts, trackStateFor } from '../lib/health';
import { clientId, needTab, useLoad } from '../lib/job';
import { activitySub } from '../lib/navigation';
import { SiteWeatherRow } from '../SiteWeather';
import MoneyLine from './MoneyLine';
import StageOffer from './StageOffer';
import FactsOffer from './FactsOffer';
import '../construction.css';

const FillForm = lazy(() => import('../../forms/FillForm'));
const PropertyTicketComposer = lazy(() => import('../../asset/components/maintenance/ticketMounts.jsx')
  .then((m) => ({ default: m.PropertyTicketComposer })));
const go = (view, sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view, sub } }));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const DO = { schedule: 'Open Schedule', permits: 'Open Permits', subs: 'Open Subs', rfis: 'Open RFIs', punch: 'Open Punch List', closeout: 'Open Closeout', log: "Start Today's Log", edit: 'Edit Job' };
// The days a log is owed for, offered by name (12/29/2026) - the newest three.
const OWED_SHOWN = 3;

function Row({ main, end, tone, onClick, ...rest }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag className="cj-row" {...(onClick ? { type: 'button', onClick } : {})} {...rest}>
      <span className={`cj-row-main${tone === 'bad' ? ' cj-bad' : ''}`}>{main}</span>
      {end && <span className="cj-row-end">{end}</span>}
    </Tag>
  );
}
const Part = ({ title, children, ...rest }) => <section className="cj-sec" aria-label={title} {...rest}><h3 className="cj-h">{title}</h3>{children}</section>;

export default function OverviewTab({ project, onTab, money, onStartLog, onEdit, refresh = 0, tabOpts }) {
  const { data, error, reload } = useLoad(() => api.getJobConnected(project.id), project.id);
  // Edit Job saved, or a log was filed: read again, the rows staying on screen meanwhile.
  useEffect(() => { if (refresh) reload(); }, [refresh, reload]);
  const [filling, setFilling] = useState('');
  const [filing, setFiling] = useState(false);
  const names = { ...(project.names || {}), ...(data?.names || {}) };
  const pct = Math.round(project.percentComplete || 0);
  const h = project.health || {};
  const isProject = project.jobType !== 'work_order';
  const needs = data?.needsYou || {};
  const mine = [
    ['logsToReview', 'daily log', 'to review', () => go('ops', `activity:${project.id}`)],
    ['rfisToAnswer', 'RFI', 'to answer', () => onTab('rfis')],
    ['submittalsToDecide', 'submittal', 'to decide', () => onTab('rfis')],
    ['myPunch', 'punch item', 'assigned to you', () => onTab('punch')],
  ].filter(([k]) => needs[k] > 0);
  // A need opens the place that fixes it ON THIS JOB: a work order's overdue
  // steps are on Tasks and its permits on Closeout (it has no Schedule or
  // Permits tab, and the row used to open nothing). With no place to go, or
  // for someone who may not do it, the row is words and offers nothing. A
  // daily log that is owed names its days, each one filed from here.
  const need = (n) => {
    const tab = needTab(project.jobType, n.tab, tabOpts);
    const owed = n.key === 'log' && onStartLog ? (n.days || []).slice(0, OWED_SHOWN) : [];
    const fn = owed.length ? undefined : tab === 'log' ? onStartLog : tab === 'edit' ? onEdit : tab ? () => onTab(tab) : undefined;
    const word = tab === 'punch' && !isProject ? 'Open Tasks' : DO[tab];
    return { fn, end: fn ? word : '', owed };
  };
  const newMeeting = async () => {
    // One key per press (the Idempotency-Key): a press sent twice starts one meeting.
    try { const n = await api.newJobMeeting(project.id, { headers: { 'Idempotency-Key': clientId('mtg') } }); go('dashboard', `notes:${n.id}`); }
    catch (e) { dialog.alert(e?.message || 'Could not start the meeting.'); }
  };
  if (error) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <SkeletonBlocks count={4} height={64} borderRadius={8} />;
  const { onSite = { people: [] }, ahead = [], safety, property } = data;
  const site = data.siteTickets || { tickets: [], total: 0 };
  const more = (site.total || 0) - (site.tickets || []).length;
  const scheduled = data.crew?.people || [];
  const facts = healthFacts(h, { targetMoves: project.targetMoves }).filter((f) => ['moved', 'next'].includes(f.key));
  const punch = data.punch || {};
  // Addresses reach a job's managers only (12/29/2026): everyone else gets
  // the names the server sends, with nothing to click through to.
  const people = (emails, listed) => (project.canEdit || !listed ? (emails || []).map((e) => ({ key: e, email: e, name: personName(e, names) }))
    : listed.map((n, i) => ({ key: `${n}:${i}`, name: n })));
  const team = [
    ['Superintendent', people(project.superintendentEmail ? [project.superintendentEmail] : [], project.superintendentName != null ? [project.superintendentName].filter(Boolean) : null)],
    ['Managers', people(project.managerEmails, project.managerNames)], ['Crew', people(project.workerEmails, project.workerNames)],
    ['Executives', project.canEdit || !project.managerNames ? people(project.executiveEmails, null) : []],
  ];
  return (
    <div className="cj-over">
      <div>
        <div className="cj-sec">
          <ProgressTrack value={pct / 100} state={trackStateFor(project)} label={`${project.name} progress`}
            start={project.startOn ? `Started ${formatDate(project.startOn, project.startOn)}` : undefined}
            end={project.targetFinishOn ? `Target ${formatDate(project.targetFinishOn, project.targetFinishOn)}` : undefined}
            note={<><b>{pct}% done</b>{h.expectedPercent != null && h.state !== 'complete' ? ` - the schedule expects ${h.expectedPercent}%` : ''}</>} />
          {facts.map((f) => <div key={f.key} className="cj-quiet" title={f.title} data-job-fact={f.key}>{f.key === 'next' ? `Next milestone: ${f.text}` : f.text}</div>)}
          <MoneyLine money={money} onOpen={() => onTab('money')} />
          {isProject && project.propertyId && <StageOffer jobId={project.id} closedOut={!!project.closeout?.closedOutAt} />}
          {isProject && project.propertyId && <FactsOffer jobId={project.id} closedOut={!!project.closeout?.closedOutAt} />}
        </div>
        <Part title="What It Needs" data-job-part="needs">
          {mine.map(([k, w, tail, fn]) => <Row key={k} main={<b>{plural(needs[k], w)} {tail}</b>} end="Open" onClick={fn} />)}
          {(data.attention || []).map((n) => {
            const { fn, end, owed } = need(n);
            return (
              <div key={n.key}>
                <Row main={n.text} tone={n.tone} end={end} onClick={fn} data-need={n.key} />
                {owed.length > 0 && (
                  <div data-need-days="" style={{ display: 'flex', gap: '4px 18px', flexWrap: 'wrap', padding: '0 0 9px' }}>
                    {owed.map((d) => <button key={d} type="button" className="cj-link" style={{ fontSize: 13 }} onClick={() => go('ops', activitySub(project.id, { day: d }))}>File {formatDate(d, d)}</button>)}
                  </div>
                )}
              </div>
            );
          })}
          {!mine.length && !(data.attention || []).length && <div className="cj-quiet">Nothing needs a look today.</div>}
        </Part>
        {ahead.length > 0 && (
          <Part title="Next Two Weeks" data-job-part="ahead">
            {ahead.slice(0, 8).map((t) => (
              <Row key={t.id} onClick={() => openTaskAnywhere(t.id)}
                main={<>{t.title}{(t.assigneeIds || []).length > 0 && <span className="cj-quiet"> · {t.assigneeIds.slice(0, 2).map((e) => (t.assigneeNames || {})[e] || personName(e, names)).join(', ')}{t.assigneeIds.length > 2 ? ` and ${t.assigneeIds.length - 2} more` : ''}</span>}</>}
                end={t.dueOn ? formatDate(t.dueOn, t.dueOn) : ''} />
            ))}
            {(data.aheadTotal || 0) > 8 && <div className="cj-row"><button type="button" className="cj-link" onClick={() => onTab('schedule')}>See All {data.aheadTotal} on the Schedule</button></div>}
          </Part>
        )}
        <Part title="On Site" data-job-part="site">
          <div className="cj-quiet" style={{ marginBottom: 8 }}>
            {onSite.people.length ? `${plural(onSite.people.length, 'person').replace('persons', 'people')} clocked in here in the last 7 days${onSite.hours ? `, ${formatHoursWords(onSite.hours, { compact: true })}` : ''}.` : 'No one has clocked in here in the last 7 days.'}
            {data.lastLog ? ` Last daily log ${formatDate(data.lastLog.logDate, data.lastLog.logDate)}${data.lastLog.authorName ? ` by ${data.lastLog.authorName}` : ''}, ${(LOG_STATUS[data.lastLog.status] || LOG_STATUS.submitted).label.toLowerCase()}.` : ' No daily log has been filed yet.'}
          </div>
          {scheduled.length > 0 && <div className="cj-quiet" style={{ marginBottom: 8 }} data-job-scheduled="">Scheduled this week: {scheduled.slice(0, 8).map((c) => `${c.name || personName(c.email, names)} (${plural(c.days.length, 'day')})`).join(', ')}{scheduled.length > 8 ? ` and ${scheduled.length - 8} more` : ''}.</div>}
          {onSite.people.slice(0, 8).map((x) => <Row key={x.email} main={x.name || personName(x.email, names)} end={x.hours ? formatHoursWords(x.hours, { compact: true }) : ''} />)}
          <SiteWeatherRow project={project} />
        </Part>
        <MentionedIn refKey={`job:${project.id}`} nameOf={(e) => personName(e, names)} frame={(title, body) => <Part title="Mentioned In" data-job-mentions="">{body}</Part>} />
      </div>
      <aside>
        <Part title="People">
          {team.filter(([, l]) => l.length).map(([label, list]) => (
            <div key={label} className="cj-row" style={{ display: 'block' }}>
              <span className="cj-quiet">{label}</span>
              <div>{list.map((x, i) => <span key={x.key}>{i > 0 && ', '}{x.email ? <PersonLink email={x.email}>{x.name}</PersonLink> : x.name}</span>)}</div>
            </div>
          ))}
        </Part>
        {(data.tickets || []).length > 0 && (
          <Part title={data.tickets.length > 1 ? 'Source Tickets' : 'Source Ticket'} data-job-part="source">
            {data.tickets.map((t) => (
              <div key={t.id} data-source-ticket={t.id}>
                <Row onClick={() => { go('tickets'); openNotificationTarget({ ticketId: t.id }); }} end="Open"
                  main={<>{t.code ? `${t.code} · ` : ''}{t.subject}{t.requesterEmail && <span className="cj-quiet"> · Requested by {personName(t.requesterEmail, names)}</span>}</>} />
                {/* A ticket linked by mistake comes off the job (12/29/2026, a job manager): the ticket itself stays as it is. */}
                {project.canEdit && (
                  <div style={{ padding: '0 0 8px' }}>
                    <HoldButton label="Take Off This Job" ariaLabel={`Take ${t.code || 'this ticket'} off this job`} doneLabel="Taken Off" holdMs={HOLD_RECORD_MS} size="sm"
                      onConfirm={() => api.unlinkJobTicket(project.id, t.id).then(reload)}
                      fallbackMessage={`Take ${t.code || 'this ticket'} off this job? The ticket itself stays as it is.`} />
                  </div>
                )}
              </div>
            ))}
          </Part>
        )}
        {(property || project.propertyId) && (
          <Part title="Property" data-job-part="property">
            {property ? <Row main={<b>{property.name}</b>} end="Open" onClick={() => go('property-asset', `a:${encodeURIComponent(property.id)}:property`)} />
              : <Row main={<span className="cj-quiet">A property you cannot open</span>} />}
            {(site.tickets || []).map((t) => (
              <Row key={t.id} onClick={() => { go(site.desk ? 'tickets' : 'support'); openNotificationTarget({ ticketId: t.id }); }}
                main={<>{t.code ? `${t.code} · ` : ''}{t.subject}</>}
                end={<>{['urgent', 'high'].includes(t.priority) ? <span className="cj-bad">{t.priority === 'urgent' ? 'Urgent' : 'High'}</span> : null}{['urgent', 'high'].includes(t.priority) ? ' · ' : ''}{t.assigneeEmail ? personName(t.assigneeEmail, names) : 'Unassigned'}</>} />
            ))}
            {more > 0 && <Row main={<span className="cj-quiet">and {more} more open {more === 1 ? 'ticket' : 'tickets'}</span>} />}
          </Part>
        )}
        <Part title="So Far" data-job-part="sofar">
          {punch.total > 0 && <Row main="Punch list" end={`${punch.open || 0} open, ${(punch.done || 0) + (punch.verified || 0)} done`} onClick={() => onTab('punch')} />}
          {data.inspections?.next && <Row main="Next inspection" end={formatDate(data.inspections.next.dueOn, '')} onClick={() => onTab('permits')} />}
          {safety && <Row main="Last toolbox talk" end={safety.lastToolboxTalk ? formatDate(safety.lastToolboxTalk, '') : 'None yet'} />}
          {safety?.daysSinceIncident != null && <Row main="Days since a near miss or incident" end={String(safety.daysSinceIncident)} />}
          {safety?.openSafetyTags > 0 && <Row main="Open safety tags on logs" end={String(safety.openSafetyTags)} />}
          {(data.meetings || []).map((m) => <Row key={m.id} main={m.title} end="Meeting" onClick={() => go('dashboard', `notes:${m.id}`)} />)}
          <div className="cj-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <button type="button" className="cj-link" onClick={newMeeting}>Start a Meeting</button>
            {safety && <button type="button" className="cj-link" onClick={() => setFilling(safety.toolboxFormId)}>Fill a Toolbox Talk</button>}
            {safety && <button type="button" className="cj-link" onClick={() => setFilling(safety.incidentFormId)}>Report a Near Miss</button>}
            {property && <button type="button" className="cj-link" onClick={() => setFiling(true)}>File a Ticket Here</button>}
            <PapersLink refKey={`job:${project.id}`} />
          </div>
        </Part>
      </aside>
      {filing && property && <Suspense fallback={<ModalLoading zIndex={4100} />}><PropertyTicketComposer property={{ id: property.id, name: property.name }} onClose={() => { setFiling(false); reload(); }} /></Suspense>}
      {filling && <Suspense fallback={<ModalLoading zIndex={4100} />}><FillForm templateId={filling} projectId={project.id} onClose={() => setFilling('')} onSent={() => reload()} /></Suspense>}
    </div>
  );
}
