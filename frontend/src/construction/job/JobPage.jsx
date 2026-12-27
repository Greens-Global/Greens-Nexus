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
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ChevronDown, Megaphone, MoreHorizontal, Pencil, Plus } from 'lucide-react';
import { ErrorBanner, ModalLoading, SkeletonBlocks } from '../../components/AsyncState';
import AnchoredMenu from '../../components/AnchoredMenu';
import ViewErrorBoundary from '../../components/ViewErrorBoundary';
import { PROJECT_STATUS, personName } from '../ui';
import EditJobSheet from '../EditJobSheet';
import Registers from '../Registers';
import { HEALTH } from '../lib/health';
import { JOB_TYPE, jobTabs, splitTabs, tabFor } from '../lib/job';
import OverviewTab from './OverviewTab';
import DailyLogCapture from '../DailyLogCapture';
import PunchTab from './PunchTab';
import FieldTab from './FieldTab';
import { useJobMoney } from '../lib/money';
import { loadPrefill, prefetchJob, startLog } from '../constructionOffline';
import PageTrail, { useTrailCrumbs } from '../../components/PageTrail';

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
const tabWait = <SkeletonBlocks count={3} height={120} borderRadius={12} />;


const JobTab = ({ on, children, ref, ...rest }) => (
  <button ref={ref} type="button" role="tab" aria-selected={on} {...rest}
    style={{ background: 'none', border: 'none', borderBottom: `2.5px solid ${on ? 'var(--wk-brand, #2b45e1)' : 'transparent'}`, padding: '10px 12px', fontFamily: 'inherit', fontSize: 14, fontWeight: 600,
      whiteSpace: 'nowrap', color: on ? 'var(--text-primary)' : 'var(--text-secondary)', cursor: 'pointer', marginBottom: -1 }}>{children}</button>
);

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
  const { shown, more } = splitTabs(tabs, active);
  const [menu, setMenu] = useState('');          // '' | 'tabs' | 'job'
  const moreRef = useRef(null);
  const jobRef = useRef(null);
  // Today's log starts right here (12/27/2026) - it was two screens away.
  const [log, setLog] = useState(null);
  const [starting, setStarting] = useState(false);
  const [logError, setLogError] = useState('');
  const startToday = async () => {
    if (starting) return;
    setStarting(true); setLogError('');
    try {
      let pre = null;
      try { pre = await loadPrefill(project.id, project.today); } catch { /* none saved */ }
      setLog(await startLog(project, project.today, pre));
    } catch (e) { setLogError(e.message || 'Could not start a daily log.'); }
    setStarting(false);
  };
  const health = HEALTH[project.health?.state];
  const under = [String(project.address || 'No address').replace(/\s+\d{5}(-\d{4})?$/, ''), project.jobType === 'work_order' ? type.label : '', project.phase,
    status && project.status !== 'active' ? status.label : '', project.superintendentEmail ? `${personName(project.superintendentEmail, project.names)} runs the site` : ''].filter(Boolean).join(' · ');
  // Keep what the field needs on the phone while there is signal (the punch
  // list, today's log prefill, the photos, the changes) - offline tomorrow.
  useEffect(() => { prefetchJob(project); }, [project?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // CONSTRUCTION / PROJECT DASHBOARD over the job's name (the page trail).
  useTrailCrumbs([{ label: 'Jobs', onClick: onBack }]);

  return (
    <div style={{ animation: 'fadeIn var(--transition-normal) ease-in-out' }} data-job-page={project.id}>
      <div className="view-header" style={{ marginBottom: 12, gap: 12, flexWrap: 'wrap', borderBottom: 'none', paddingBottom: 0 }}>
        <div className="view-title-group" style={{ minWidth: 0, flex: '1 1 320px' }}>
          <PageTrail title={project.name} />
          <h2 style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ overflowWrap: 'anywhere' }}>{project.name}</span>
            {health && <span data-job-health="" style={{ fontSize: 13, fontWeight: 600, color: health.color, letterSpacing: 0 }}>{health.label}</span>}
          </h2>
          <p style={{ whiteSpace: 'normal' }}>{under}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button type="button" className="primary-btn" onClick={startToday} disabled={starting}><Plus size={15} />{starting ? 'Starting…' : "Start Today's Log"}</button>
          {project.canEdit && <button type="button" className="secondary-btn" onClick={() => setEditing(true)}><Pencil size={14} />Edit Job</button>}
          {project.canEdit && (
            <button ref={jobRef} type="button" className="secondary-btn" aria-label="More" aria-haspopup="menu" aria-expanded={menu === 'job'} style={{ padding: 9 }} onClick={() => setMenu(menu === 'job' ? '' : 'job')}><MoreHorizontal size={16} /></button>
          )}
          <AnchoredMenu anchorRef={jobRef} open={menu === 'job'} onClose={() => setMenu('')} align="end" className="nx-new-menu" aria-label="More">
            <button type="button" role="menuitem" className="nx-new-item" onClick={() => { setMenu(''); setPosting(true); }}>
              <Megaphone size={16} aria-hidden="true" /><span className="nx-new-words"><span className="nx-new-label">Post a Known Issue</span><span className="nx-new-hint">Tell the job's people what is out on site</span></span>
            </button>
          </AnchoredMenu>
        </div>
      </div>
      {logError && <ErrorBanner message={logError} onRetry={startToday} />}

      <div className="scroll-tabs" role="tablist" aria-label="Job sections"
        style={{ display: 'flex', gap: 2, borderBottom: '1px solid var(--border-color)', marginBottom: 20 }}>
        {shown.map((t) => <JobTab key={t.key} on={t.key === active} data-job-tab={t.key} onClick={() => onTab(t.key)}>{t.label}</JobTab>)}
        {more.length > 0 && <JobTab ref={moreRef} on={false} aria-haspopup="menu" aria-expanded={menu === 'tabs'} data-job-more="" onClick={() => setMenu(menu === 'tabs' ? '' : 'tabs')}>More <ChevronDown size={13} style={{ verticalAlign: -2 }} aria-hidden="true" /></JobTab>}
        <AnchoredMenu anchorRef={moreRef} open={menu === 'tabs'} onClose={() => setMenu('')} align="end" className="nx-new-menu" aria-label="More sections">
          {more.map((t) => <button key={t.key} type="button" role="menuitem" className="nx-new-item" data-job-tab={t.key} onClick={() => { setMenu(''); onTab(t.key); }}><span className="nx-new-label">{t.label}</span></button>)}
        </AnchoredMenu>
      </div>

      <div className="cj-tab">
      <ViewErrorBoundary resetKey={`${project.id}:${active}`}>
        {active === 'overview' && <OverviewTab project={project} onTab={onTab} money={money} onStartLog={startToday} onEdit={project.canEdit ? () => setEditing(true) : undefined} />}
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
      </div>

      {log && <DailyLogCapture log={log} project={project} onClose={() => { setLog(null); onChanged?.(); }} onSubmitted={() => { setLog(null); onChanged?.(); }} />}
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

