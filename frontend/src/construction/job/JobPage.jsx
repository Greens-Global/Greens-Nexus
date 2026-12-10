// The Job page (Neil, 11/03/2026, plan https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr,
// phase 2 "The Job, Connected"). One record - a Work Order or a Project -
// and the place people look; the work itself stays in the module that owns
// it (Tasks holds the schedule and the punch list, Tickets the request,
// Shifts and the Time Clock the crew and hours, Forms the inspections, Items
// the equipment, Asset Management the property). Size decides what shows: a
// Work Order has Overview, Tasks, Field and Closeout; a Project every tab.
// The tab is in the URL (/construction/project:<id>:<tab>) so Back works and
// an Approvals row lands on RFIs And Submittals. Lazy: its own chunk, and the
// Schedule tab (the Tasks timeline) a chunk of its own beyond that.
import { lazy, Suspense, useEffect, useState } from 'react';
import { Pencil, Megaphone, Flag, ClipboardList, CheckSquare, Users, Ticket, Building2, Inbox, ExternalLink, NotebookPen, ShieldCheck } from 'lucide-react';
import { api } from '../../api';
import { ErrorBanner, ModalLoading, SkeletonBlocks } from '../../components/AsyncState';
import { dialog } from '../../ui/dialog';
import { StatusLabel } from '../../components/StatusLabel';
import ProgressTrack from '../../ui/ProgressTrack';
import ViewErrorBoundary from '../../components/ViewErrorBoundary';
import { openNotificationTarget } from '../../lib/openTarget';
import { formatDate } from '../../lib/datetime';
import { CARD, LOG_STATUS, PROJECT_STATUS, personName } from '../ui';
import PersonLink from '../../components/PersonLink';
import HealthRow from '../HealthRow';
import EditJobSheet from '../EditJobSheet';
import Registers from '../Registers';
import { SiteWeatherCard } from '../SiteWeather';
import { daysWords, trackStateFor } from '../lib/health';
import { JOB_TYPE, PUNCH_STATE, jobTabs, tabFor, useLoad } from '../lib/job';
import PunchTab from './PunchTab';
import FieldTab from './FieldTab';
import MoneyLine from './MoneyLine';
import StageOffer from './StageOffer';
import FactsOffer from './FactsOffer';
import { useJobMoney } from '../lib/money';
import { prefetchJob } from '../constructionOffline';
import PageTrail, { useTrailCrumbs } from '../../components/PageTrail';
import { formatHoursWords } from '../../lib/hoursText';
import MentionedIn from '../../components/MentionedIn';
import PapersLink from '../../components/PapersLink';

const ScheduleTab = lazy(() => import('./ScheduleTab'));
// A known issue on the job's site, told to its people (Nexus Status, 12/10/2026).
const StatusSheet = lazy(() => import('../../status/StatusSheet'));
// Field and Closeout (11/03/2026, phase 3): each its own chunk, beyond the
// Job page's - a manager opening Overview never downloads the field tickets.
const PhotosTab = lazy(() => import('./PhotosTab'));
const ChangesTab = lazy(() => import('./ChangesTab'));
const CloseoutTab = lazy(() => import('./CloseoutTab'));
const PermitsTab = lazy(() => import('./PermitsTab'));
const SubsTab = lazy(() => import('./SubsTab'));
const DrawingsTab = lazy(() => import('./DrawingsTab'));
// Money (phase 4): its own chunk with the Accounting side panel.
const MoneyTab = lazy(() => import('./MoneyTab'));
// Meetings and Safety (Round Two item 10): the ONE fill screen, the job pre-linked.
const FillForm = lazy(() => import('../../forms/FillForm'));
const tabWait = <SkeletonBlocks count={3} height={120} borderRadius={12} />;

const PropertyTicketComposer = lazy(() => import('../../asset/components/maintenance/ticketMounts.jsx')
  .then((m) => ({ default: m.PropertyTicketComposer })));
const PRIORITY_WORDS = { urgent: ['Urgent', 'hsl(var(--color-red))'], high: ['High', 'hsl(var(--color-red))'], medium: ['Medium', 'var(--text-secondary)'], low: ['Low', 'var(--text-secondary)'] };
const go = (view, sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view, sub } }));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

const head = { display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' };
const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };
const linkBtn = {
  background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
  fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)', display: 'inline-flex', alignItems: 'center', gap: 4,
};

function Card({ icon: Icon, title, count, children, testId }) {
  return (
    <section data-job-card={testId} aria-label={title} style={{
      background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 12,
      boxShadow: 'var(--shadow-sm)', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0,
    }}>
      <div style={head}>
        <Icon size={16} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
        <span>{title}</span>
        {count != null && <span style={{ marginLeft: 'auto', fontSize: 13, color: 'var(--text-secondary)', fontWeight: 600 }}>{count}</span>}
      </div>
      {children}
    </section>
  );
}

function Line({ left, right, onClick }) {
  const body = (
    <>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{left}</span>
      {right != null && <span style={{ flexShrink: 0, color: 'var(--text-secondary)', fontSize: 13 }}>{right}</span>}
    </>
  );
  const style = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, fontSize: 13, padding: '4px 0', color: 'var(--text-primary)' };
  return onClick
    ? <button type="button" onClick={onClick} style={{ ...style, width: '100%', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left' }}>{body}</button>
    : <div style={style}>{body}</div>;
}

// ── Overview ────────────────────────────────────────────────────────────────
function Overview({ project, onTab, money }) {
  const { data, error, reload } = useLoad(() => api.getJobConnected(project.id), project.id);
  const [filling, setFilling] = useState('');
  const [starting, setStarting] = useState(false);
  const [filing, setFiling] = useState(false);
  const newMeeting = async () => {
    setStarting(true);
    try {
      const n = await api.newJobMeeting(project.id);
      go('dashboard', `notes:${n.id}`);
    } catch (e) {
      dialog.alert(e?.message || 'Could not start the meeting.');
    } finally { setStarting(false); }
  };
  const safety = data?.safety;
  const isProject = project.jobType !== 'work_order';
  const names = { ...(project.names || {}), ...(data?.names || {}) };
  const pct = Math.round(project.percentComplete || 0);
  const needs = data?.needsYou || {};
  const needRows = [
    ['logsToReview', 'daily log', 'to review', () => go('ops', `activity:${project.id}`)],
    ['rfisToAnswer', 'RFI', 'to answer', () => onTab('rfis')],
    ['submittalsToDecide', 'submittal', 'to decide', () => onTab('rfis')],
    ['myPunch', 'punch item', 'assigned to you', () => onTab('punch')],
  ].filter(([k]) => needs[k] > 0);
  const team = [['Crew', project.workerEmails], ['Managers', project.managerEmails], ['Executives', project.executiveEmails]];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ ...CARD, marginBottom: 0, display: 'flex', flexDirection: 'column', gap: 14 }}>
        <HealthRow health={project.health} targetMoves={project.targetMoves} />
        <ProgressTrack value={pct / 100} state={trackStateFor(project)} label={`${project.name} progress`}
          start={project.startOn ? `Started ${formatDate(project.startOn, project.startOn)}` : undefined}
          end={project.targetFinishOn ? `Target ${formatDate(project.targetFinishOn, project.targetFinishOn)}` : undefined}
          note={<><b>{pct}% complete</b>{project.phase ? ` - ${project.phase}` : ''}</>} />
        <MoneyLine money={money} onOpen={() => onTab('money')} />
        {isProject && project.propertyId && <StageOffer jobId={project.id} closedOut={!!project.closeout?.closedOutAt} />}
        {isProject && project.propertyId && <FactsOffer jobId={project.id} closedOut={!!project.closeout?.closedOutAt} />}
      </div>
      {error && <ErrorBanner message={error} onRetry={reload} />}
      {!data && !error ? <SkeletonBlocks count={3} height={120} borderRadius={12} /> : data && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14 }}>
          <Card icon={Inbox} title="Needs You" testId="needs">
            {needRows.length === 0 ? <div style={quiet}>Nothing on this job is waiting on you.</div>
              : needRows.map(([k, w, tail, onClick]) => (
                <Line key={k} left={<b>{plural(needs[k], w)} {tail}</b>} right="Open" onClick={onClick} />
              ))}
          </Card>
          {isProject && (
            <Card icon={Flag} title="Next Milestones" testId="milestones">
              {(data.nextMilestones || []).length === 0
                ? <div style={quiet}>No milestones ahead. They live on the job's schedule.</div>
                : data.nextMilestones.map((m) => (
                  <Line key={m.id} left={m.title}
                    right={m.dueOn ? `${formatDate(m.dueOn, m.dueOn)} (${daysWords(dayGap(project.today, m.dueOn))})` : ''} />
                ))}
              <div><button type="button" style={linkBtn} onClick={() => onTab('schedule')}>Open Schedule</button></div>
            </Card>
          )}
          {isProject && (
            <Card icon={ClipboardList} title="Permits And Inspections" testId="inspections">
              {data.inspections?.next
                ? <Line left={<b>{data.inspections.next.title}</b>} right={`${formatDate(data.inspections.next.dueOn, data.inspections.next.dueOn)} (${daysWords(dayGap(project.today, data.inspections.next.dueOn))})`} />
                : <div style={quiet}>No inspection scheduled.</div>}
              {data.inspections?.failed > 0 && <div style={{ ...quiet, color: 'hsl(var(--color-red))', fontWeight: 600 }}>{plural(data.inspections.failed, 'inspection')} failed - schedule the re-inspection.</div>}
              <div><button type="button" style={linkBtn} onClick={() => onTab('permits')}>Open Permits And Inspections</button></div>
            </Card>
          )}
          <Card icon={CheckSquare} title="Punch List" testId="punch">
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {['open', 'done', 'verified'].map((k) => (
                <StatusLabel key={k} size="sm" label={`${data.punch?.[k] || 0} ${PUNCH_STATE[k].label}`} color={PUNCH_STATE[k].color} />
              ))}
            </div>
            <div><button type="button" style={linkBtn} onClick={() => onTab('punch')}>{isProject ? 'Open Punch List' : 'Open Tasks'}</button></div>
          </Card>
          <Card icon={ClipboardList} title="Last Daily Log" testId="log">
            {data.lastLog ? (
              <>
                <Line left={<>{formatDate(data.lastLog.logDate, data.lastLog.logDate)}{data.lastLog.authorName ? ` - ${data.lastLog.authorName}` : ''}</>}
                  right={<StatusLabel size="sm" label={(LOG_STATUS[data.lastLog.status] || LOG_STATUS.submitted).label} color={(LOG_STATUS[data.lastLog.status] || LOG_STATUS.submitted).color} />} />
                {(data.lastLog.crewSize > 0 || data.lastLog.hoursWorked > 0) && (
                  <div style={quiet}>{[data.lastLog.crewSize ? `${data.lastLog.crewSize} ${data.lastLog.crewSize === 1 ? 'person' : 'people'}` : '', data.lastLog.hoursWorked ? formatHoursWords(data.lastLog.hoursWorked, { compact: true }) : ''].filter(Boolean).join(' · ')}</div>
                )}
              </>
            ) : <div style={quiet}>No daily log filed yet.</div>}
            <div><button type="button" style={linkBtn} onClick={() => go('ops', `activity:${project.id}`)}>Open Site Activity</button></div>
          </Card>
          <Card icon={Users} title="This Week's Crew" count={(data.crew?.people || []).length || null} testId="crew">
            {(data.crew?.people || []).length === 0
              ? <div style={quiet}>No one is scheduled on this jobsite this week. Place the crew here in Shifts.</div>
              : data.crew.people.slice(0, 8).map((c) => (
                <Line key={c.email} left={c.name || personName(c.email, names)}
                  right={`${plural(c.days.length, 'day')} · ${formatHoursWords(c.plannedHours, { compact: true })}`} />
              ))}
          </Card>
          {(data.tickets || []).length > 0 && (
            <Card icon={Ticket} title={data.tickets.length > 1 ? 'Source Tickets' : 'Source Ticket'} testId="tickets">
              {data.tickets.map((t) => (
                <Line key={t.id} left={<>{t.code ? `${t.code} · ` : ''}{t.subject}</>}
                  right="Open Ticket" onClick={() => { go('tickets'); openNotificationTarget({ ticketId: t.id }); }} />
              ))}
              {data.tickets[0].requesterEmail && (
                <div style={quiet}>Requested by {personName(data.tickets[0].requesterEmail, names)}</div>
              )}
            </Card>
          )}
          {project.propertyId && data.siteTickets && (
            // Open tickets at the jobsite (Round Two, Tickets - 12/04/2026):
            // the desk's own walls, so only tickets the caller could open.
            <Card icon={Ticket} title="Open Tickets Here" count={data.siteTickets.total || null} testId="site-tickets">
              {(data.siteTickets.tickets || []).length === 0
                ? <div style={quiet}>No open tickets at this property that you can see.</div>
                : data.siteTickets.tickets.map((t) => {
                  const pr = PRIORITY_WORDS[t.priority];
                  return (
                    <Line key={t.id} left={<>{t.code ? `${t.code} · ` : ''}{t.subject}</>}
                      right={<>{pr && <span style={{ color: pr[1], fontWeight: pr[1].includes('red') ? 600 : 400 }}>{pr[0]}</span>}{t.assigneeEmail ? ` · ${personName(t.assigneeEmail, names)}` : ' · Unassigned'}</>}
                      onClick={() => { go(data.siteTickets.desk ? 'tickets' : 'support'); openNotificationTarget({ ticketId: t.id }); }} />
                  );
                })}
              {data.siteTickets.total > (data.siteTickets.tickets || []).length && (
                <div style={quiet}>and {data.siteTickets.total - data.siteTickets.tickets.length} more</div>
              )}
              {data.property && (
                <div><button type="button" style={linkBtn} onClick={() => setFiling(true)}>New Ticket Here</button></div>
              )}
            </Card>
          )}
          <Card icon={Building2} title="Property" testId="property">
            {data.property ? (
              <>
                <Line left={<b>{data.property.name}</b>} />
                {(data.property.address || data.property.city) && (
                  <div style={quiet}>{[data.property.address, [data.property.city, data.property.state].filter(Boolean).join(', ')].filter(Boolean).join(' - ')}</div>
                )}
                <div>
                  <button type="button" style={linkBtn}
                    onClick={() => go('property-asset', `a:${encodeURIComponent(data.property.id)}:property`)}>
                    Open in Asset Management <ExternalLink size={11} />
                  </button>
                </div>
              </>
            ) : <div style={quiet}>{project.propertyId ? 'A property you cannot open.' : 'Not linked to a property. Edit Job to link one.'}</div>}
          </Card>
          <Card icon={NotebookPen} title="Meetings" testId="meetings">
            {(data.meetings || []).length === 0
              ? <div style={quiet}>No meeting notes yet. New Meeting starts the minutes, shared with the job's people.</div>
              : data.meetings.map((m) => (
                <Line key={m.id} left={m.title} right="Open" onClick={() => go('dashboard', `notes:${m.id}`)} />
              ))}
            <div><button type="button" style={linkBtn} onClick={newMeeting} disabled={starting}>{starting ? 'Starting…' : 'New Meeting'}</button></div>
          </Card>
          {safety && (
            <Card icon={ShieldCheck} title="Safety" testId="safety">
              <Line left="Last Toolbox Talk" right={safety.lastToolboxTalk ? formatDate(safety.lastToolboxTalk, safety.lastToolboxTalk) : 'None recorded'} />
              <Line left="Days Since a Near Miss or Incident" right={safety.daysSinceIncident == null ? 'None recorded' : String(safety.daysSinceIncident)} />
              <Line left="Open Safety Tags on Logs" right={String(safety.openSafetyTags || 0)} />
              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                <button type="button" style={linkBtn} onClick={() => setFilling(safety.toolboxFormId)}>Fill Toolbox Talk</button>
                <button type="button" style={linkBtn} onClick={() => setFilling(safety.incidentFormId)}>Report a Near Miss</button>
              </div>
            </Card>
          )}
          <Card icon={Users} title="Team" testId="team">
            {team.map(([label, list]) => (
              <div key={label} style={{ fontSize: 13 }}>
                <span style={{ fontWeight: 600, color: 'var(--text-secondary)', marginRight: 6 }}>{label}</span>
                {(list || []).length ? list.map((e, i) => <span key={e}>{i > 0 && ', '}<PersonLink email={e}>{personName(e, names)}</PersonLink></span>)
                  : <span style={{ color: 'var(--text-secondary)' }}>{label === 'Managers' ? "None named - the company's managers review" : 'None yet'}</span>}
              </div>
            ))}
          </Card>
        </div>
      )}
      <SiteWeatherCard project={project} />
      {/* One Record Reference (12/05/2026): the notes, tasks and tickets that link to this
          job with [[ - only the ones this person may open, and nothing at all when none do. */}
      <MentionedIn refKey={`job:${project.id}`} nameOf={(e) => personName(e, names)}
        frame={(title, body) => (
          <section aria-label="Mentioned In" data-job-mentions style={{ borderTop: '1px solid var(--border-color)', paddingTop: 14 }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{title}</h3>
            {body}
          </section>
        )} />
      {/* Filing that follows the record (12/05/2026): the signed change orders, documents and
          form entries about this job, in Documents - for someone who has Documents. */}
      <div data-job-papers style={{ fontSize: 13 }}><PapersLink refKey={`job:${project.id}`} /></div>
      {filing && data?.property && (
        <Suspense fallback={<ModalLoading zIndex={4100} />}>
          <PropertyTicketComposer property={{ id: data.property.id, name: data.property.name }} onClose={() => { setFiling(false); reload(); }} />
        </Suspense>
      )}
      {filling && (
        <Suspense fallback={<ModalLoading zIndex={4100} />}>
          <FillForm templateId={filling} projectId={project.id} onClose={() => setFilling('')} onSent={() => reload()} />
        </Suspense>
      )}
    </div>
  );
}

function dayGap(fromISO, toISO) {
  const a = Date.parse(`${String(fromISO || '').slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(toISO || '').slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(a) || Number.isNaN(b) ? 0 : Math.round((b - a) / 86400000);
}

// ── The page ────────────────────────────────────────────────────────────────
export default function JobPage({ project, tab = 'overview', onTab, onBack, onChanged }) {
  const [editing, setEditing] = useState(false);
  const [posting, setPosting] = useState(false);
  // Money shows only when the server says this caller may see it; a link
  // straight to the tab waits for that answer instead of falling to Overview.
  const money = useJobMoney(project);
  const moneyOn = !!money.data?.allowed || (tab === 'money' && !money.data && !money.error);
  const tabs = jobTabs(project.jobType, { money: moneyOn });
  const active = tabFor(project.jobType, tab, { money: moneyOn });
  const type = JOB_TYPE[project.jobType] || JOB_TYPE.project;
  const status = PROJECT_STATUS[project.status];
  // Keep what the field needs on the phone while there is signal (the punch
  // list, today's log prefill, the photos, the changes) - offline tomorrow.
  useEffect(() => { prefetchJob(project); }, [project?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // CONSTRUCTION / PROJECT DASHBOARD over the job's name (the page trail).
  useTrailCrumbs([{ label: 'Project Dashboard', onClick: onBack }]);

  return (
    <div style={{ animation: 'fadeIn var(--transition-normal) ease-in-out' }} data-job-page={project.id}>
      <div className="view-header" style={{ marginBottom: 12, gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: '1 1 320px' }}>
          <div className="view-title-group" style={{ minWidth: 0 }}>
            <PageTrail title={project.name} />
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ overflowWrap: 'anywhere' }}>{project.name}</span>
              <StatusLabel size="sm" label={type.label} color={type.color} />
              {status && project.status !== 'active' && <StatusLabel size="sm" label={status.label} color={status.color} />}
            </h2>
            <p style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {project.address || 'No address'}{project.phase ? ` · ${project.phase}` : ''}
            </p>
          </div>
        </div>
        {project.canEdit && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="secondary-btn" onClick={() => setPosting(true)}
              title="Tell the job's managers, crew and executives what is out on site - power, water, a gate, the internet"><Megaphone size={14} />Post a Known Issue</button>
            <button className="secondary-btn" onClick={() => setEditing(true)}><Pencil size={14} />Edit Job</button>
          </div>
        )}
      </div>

      <div className="scroll-tabs" role="tablist" aria-label="Job sections"
        style={{ display: 'flex', gap: 2, borderBottom: '1px solid var(--border-color)', marginBottom: 16 }}>
        {tabs.map((t) => {
          const on = t.key === active;
          return (
            <button key={t.key} type="button" role="tab" aria-selected={on} data-job-tab={t.key}
              onClick={() => onTab(t.key)}
              style={{
                background: 'none', border: 'none', borderBottom: `2.5px solid ${on ? 'var(--wk-brand, #2b45e1)' : 'transparent'}`,
                padding: '10px 12px', fontFamily: 'inherit', fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap',
                color: on ? 'var(--text-primary)' : 'var(--text-secondary)', cursor: 'pointer', marginBottom: -1,
              }}>
              {t.label}
            </button>
          );
        })}
      </div>

      <ViewErrorBoundary resetKey={`${project.id}:${active}`}>
        {active === 'overview' && <Overview project={project} onTab={onTab} money={money} />}
        {active === 'schedule' && (
          <Suspense fallback={<SkeletonBlocks count={3} height={120} borderRadius={12} />}>
            <ScheduleTab project={project} onChanged={onChanged} />
          </Suspense>
        )}
        {active === 'punch' && <PunchTab project={project} />}
        {active === 'photos' && <Suspense fallback={tabWait}><PhotosTab project={project} /></Suspense>}
        {active === 'changes' && <Suspense fallback={tabWait}><ChangesTab project={project} /></Suspense>}
        {active === 'field' && <FieldTab project={project} />}
        {active === 'rfis' && (
          <Registers project={project} canReview={!!project.canEdit} onChanged={onChanged} onOpenChanges={() => onTab('changes')} />
        )}
        {active === 'permits' && <Suspense fallback={tabWait}><PermitsTab project={project} /></Suspense>}
        {active === 'subs' && <Suspense fallback={tabWait}><SubsTab project={project} /></Suspense>}
        {active === 'drawings' && <Suspense fallback={tabWait}><DrawingsTab project={project} /></Suspense>}
        {active === 'money' && (
          <Suspense fallback={tabWait}>
            <MoneyTab project={project} money={money} onEdit={project.canEdit ? () => setEditing(true) : null} />
          </Suspense>
        )}
        {active === 'closeout' && <Suspense fallback={tabWait}><CloseoutTab project={project} onChanged={onChanged} /></Suspense>}
      </ViewErrorBoundary>

      {posting && (
        <Suspense fallback={<ModalLoading />}>
          <StatusSheet mode="new" kind="incident" scope="job" jobId={project.id} canNexus={false}
            places={{ sites: [], jobs: [{ id: project.id, name: project.name }] }}
            onClose={() => setPosting(false)} />
        </Suspense>
      )}
      {editing && (
        <EditJobSheet project={project} money={money} onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); money.reload(); onChanged?.(); }} />
      )}
    </div>
  );
}

