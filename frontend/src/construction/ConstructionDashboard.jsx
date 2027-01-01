// Construction - Project Dashboard, backed by /construction/*.
//
// Replaces the hardcoded INIT_PROJECTS / "156 / 12 / 0 / 94%" block that used to
// live inline in views/Operations.jsx. Its own file because the construction
// module is going to grow (daily log capture, manager review, weekly reports).
//
// Every number shown here is derived server-side in /construction/overview. The
// old "Productivity 94%" card is gone rather than reimplemented: nothing in the
// data model measures productivity, and a KPI with no source is worse than no
// KPI - somebody eventually puts it in a board deck.
//
// 11/03/2026 (Neil, plan https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr):
// the projects come first, worst first, each with its health row (Late / At
// Risk / On Track - construction_health.py) above the KPIs; progress is the
// house ProgressTrack (red past the target finish); an open project is a URL
// (/construction/project:<id>, Operations.jsx) so Back works and a bell or a
// pasted link lands on it; Edit Job is a sheet with the team pickers.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useRole } from '../contexts/RoleContext';
import { Folder, ArrowLeft, Plus, ExternalLink } from 'lucide-react';
import { api } from '../api';
import NewButton from '../components/NewButton';
import { readThrough } from '../lib/offline/store';
// Shared rather than local copies: AsyncState is the codebase's one loading /
// error idiom, and a fourth hand-rolled banner is a fourth thing to restyle.
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { useIsMobile } from '../lib/useIsMobile';
import { formatDate, formatDateTime } from '../lib/datetime';
import LoadingButton from '../ui/LoadingButton';
// Shared with SiteActivity, which draws the same cards and status chips.
import { LINE, PROJECT_STATUS, tagLabel } from './ui';
import Empty from './Empty';
import ReviewQueue from './ReviewQueue';
import { useNexusPeople, useProperties } from './lib/jobForm';
import { JOB_TYPE, clientId } from './lib/job';
import ChoicePills from '../components/ChoicePills';
import { Modal, PersonMultiSelect } from '../tasks/components';
import WorkSiteLinkPanel from '../components/WorkSiteLinkPanel';
import WorkSiteAddressMap from '../components/WorkSiteAddressMap';
import { googleMapsUrl } from '../lib/addressSearch';
import { useTableValue } from '../tasks/tableCols';
import ProgramTable from './ProgramTable';
import JobsList from './JobsList';
import './construction.css';
import ViewSizeButtons from '../components/ViewSizeButtons';

// The Job page (11/03/2026, plan phase 2): its own lazy chunk.
const JobPage = lazy(() => import('./job/JobPage'));

// ── New project modal ───────────────────────────────────────────────────────
// The jobsite is placed the way a work site is (Pranshu, 11/02/2026): its
// Google Maps link gives the exact point - the one the weather is read at -
// and the address, shown on the map where the pin can be fine-tuned. A typed
// address with no link is still looked up on the server, less exactly.
// The crew and the managers are picked here too (11/03/2026), so a new job
// is usable the moment it exists.
const GEOFENCE_M = 500;   // a new project's default (routers/construction.py)

// New Job (11/03/2026, plan phase 2) asks the type (a Work Order or a
// Project - size decides which sections the Job page shows), the property,
// the crew and managers, and the Tasks template its schedule is stamped from
// (blank = the job type's own: "Work Order" or "Construction Project").
const TYPE_LABELS = { [JOB_TYPE.work_order.label]: 'work_order', [JOB_TYPE.project.label]: 'project' };

function useTemplates() {
  const [list, setList] = useState([]);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getTaskProjectTemplates?.())
      .then((r) => { if (live) setList((Array.isArray(r) ? r : []).filter((t) => !t.archived)); })
      .catch(() => { if (live) setList([]); });
    return () => { live = false; };
  }, []);
  return list;
}

function NewProjectModal({ onClose, onCreated, initialPropertyId = '' }) {
  const [form, setForm] = useState({ name: '', address: '', phase: '' });
  const [jobType, setJobType] = useState('project');
  // Opened from a property in Asset Management (12/04/2026): that property picked.
  const [propertyId, setPropertyId] = useState(initialPropertyId || '');
  const [templateId, setTemplateId] = useState('');
  const [newId] = useState(() => clientId('job'));
  const properties = useProperties();
  const templates = useTemplates();
  const [crew, setCrew] = useState([]);
  const [managers, setManagers] = useState([]);
  const [loc, setLoc] = useState({ lat: '', lng: '', point: null, link: '', manual: false, adjusted: false });
  const [focus, setFocus] = useState(null);
  const [error, setError] = useState('');
  const people = useNexusPeople();
  const hasPoint = loc.lat !== '' && loc.lng !== '';

  // For the Create button: what it gets back opens the job once its check has
  // been seen. The id is made here, so a second press never makes a second job.
  const create = async () => {
    if (!form.name.trim()) return false;
    setError('');
    try {
      const made = await api.createConstructionProject({ ...form, id: newId, job_type: jobType,
        ...(propertyId ? { property_id: propertyId } : {}),
        ...(templateId ? { task_template_id: templateId } : {}),
        ...(crew.length ? { worker_emails: crew } : {}),
        ...(managers.length ? { manager_emails: managers } : {}),
        ...(hasPoint ? { latitude: Number(loc.lat), longitude: Number(loc.lng) } : {}) });
      return () => onCreated(made);
    } catch (err) {
      setError(err.message || 'Could not create the job.');
      throw err;
    }
  };
  const createNow = () => create().then((done) => { if (done) done(); }).catch(() => {});

  const dirty = !!(form.name.trim() || form.address.trim() || form.phase.trim() || hasPoint || crew.length || managers.length
    || templateId || propertyId !== (initialPropertyId || '') || jobType !== 'project');
  const status = hasPoint
    ? `${loc.adjusted ? 'Pin fine-tuned on the map.' : 'Placed from the Google Maps link.'} The weather is read at this exact point.`
    : form.address.trim() ? 'No exact point yet - Nexus will look this address up for its weather. A Google Maps link is exact.'
    : propertyId ? "Left empty, the job stands at its property's address and map point. Paste a link only for a jobsite somewhere else."
    : 'Not placed yet. Paste the Google Maps link of the jobsite.';

  // The shared sheet (12/29/2026): a dialog with its focus kept inside, and
  // the one question about unsaved work every other sheet asks.
  return (
    <Modal title="New Job" onClose={onClose} width={980} isDirty={dirty} onSave={form.name.trim() ? createNow : undefined} saveText="Create Job"
      footer={(
        <>
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <LoadingButton onClick={create} disabled={!form.name.trim()} busyLabel="Creating…" doneLabel="Created">Create Job</LoadingButton>
        </>
      )}>
        <form onSubmit={(e) => { e.preventDefault(); createNow(); }} style={{ flexShrink: 0 }}>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: '0 0 20px' }}>
            A work order or a project at a jobsite. With no managers picked you are its manager, so you can review logs straight away.
          </p>
          {error && <ErrorBanner message={error} onRetry={() => setError('')} />}
          <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            {/* Left: the inputs, in the order they are filled in. */}
            <div style={{ flex: '1 1 340px', minWidth: 0 }}>
              <label className="form-label cj-label" id="new-job-type">Job Type</label>
              <ChoicePills label="Job Type" options={Object.keys(TYPE_LABELS)}
                value={jobType === 'work_order' ? JOB_TYPE.work_order.label : JOB_TYPE.project.label}
                onChange={(label) => setJobType(TYPE_LABELS[label])} />
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '6px 0 14px' }}>
                {jobType === 'work_order'
                  ? 'A repair or a short job: its steps, a punch list, the field record and closeout.'
                  : 'A build: a full schedule with milestones, punch list, RFIs and submittals.'}
              </div>
              <label className="form-label cj-label">Job Name</label>
              <input className="form-input" autoFocus value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Valley Center Phase 2" />
              <label className="form-label cj-label" style={{ marginTop: 14 }}>Google Maps Link</label>
              <WorkSiteLinkPanel link={loc.link} point={loc.point} resolve={api.resolveProjectLink} what="jobsite" searchFor={loc.link ? '' : form.address}
                onResolved={({ link, point }) => {
                  setLoc({ lat: point.lat.toFixed(6), lng: point.lng.toFixed(6), point, link, manual: !point.address, adjusted: false });
                  setForm((f) => ({ ...f, address: point.address || f.address, name: f.name.trim() ? f.name : (point.placeName || '') }));
                  setFocus({ lat: point.lat, lng: point.lng, key: Date.now() });
                }} />
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, marginTop: 6 }}>
                <label className="form-label cj-label" htmlFor="project-address">Address</label>
                <button type="button" onClick={() => setLoc((l) => ({ ...l, manual: !l.manual }))}
                  style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>
                  {loc.manual ? 'Done' : 'Enter Manually'}
                </button>
              </div>
              <input id="project-address" className="form-input" value={form.address} readOnly={!loc.manual}
                onChange={(e) => setForm({ ...form, address: e.target.value })}
                placeholder={loc.manual ? 'e.g. 25260 N Centre City Pkwy, Escondido, CA 92026' : 'Filled in from the Google Maps link'}
                style={loc.manual ? undefined : { background: 'var(--mist)' }} />
              <div data-project-place="" style={{ fontSize: 12, marginTop: 6, lineHeight: 1.45, color: hasPoint ? 'hsl(var(--color-green))' : 'var(--text-secondary)' }}>
                {status}
                {hasPoint && (
                  <> <a href={/^https?:/i.test(loc.link) ? loc.link : googleMapsUrl(loc.lat, loc.lng)} target="_blank" rel="noreferrer"
                    style={{ color: 'var(--wk-brand-ink, #2b45e1)', fontWeight: 600, whiteSpace: 'nowrap' }}>Open in Google Maps <ExternalLink size={10} /></a></>
                )}
              </div>
              {/* Round Three (11/11/2026): the client is an Intacct customer, picked on Edit Job once the job exists. */}
              <div style={{ marginTop: 14 }}>
                <label className="form-label cj-label">Phase</label>
                <input className="form-input" value={form.phase}
                  onChange={(e) => setForm({ ...form, phase: e.target.value })} placeholder="Foundation" />
              </div>
              <label className="form-label cj-label" style={{ marginTop: 14 }} htmlFor="new-job-property">Property</label>
              <select id="new-job-property" className="form-input" value={propertyId} disabled={properties === null}
                onChange={(e) => setPropertyId(e.target.value)} style={{ width: '100%' }}>
                <option value="">{properties === null ? 'Loading…' : 'No Property'}</option>
                {(properties || []).map((o) => (
                  <option key={o.id} value={o.id}>{o.parentName ? `${o.parentName} - ${o.name}` : o.name}{[o.city, o.state].filter(Boolean).length ? ` (${[o.city, o.state].filter(Boolean).join(', ')})` : ''}</option>
                ))}
              </select>
              <label className="form-label cj-label" style={{ marginTop: 14 }} htmlFor="new-job-template">Schedule Template</label>
              <select id="new-job-template" className="form-input" value={templateId}
                onChange={(e) => setTemplateId(e.target.value)} style={{ width: '100%' }}>
                <option value="">{jobType === 'work_order' ? 'Work Order (the default)' : 'Construction Project (the default)'}</option>
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              <label className="form-label cj-label" style={{ marginTop: 14 }}>Crew</label>
              <div data-new-project="crew">
                <PersonMultiSelect value={crew} people={people} onChange={setCrew} placeholder="Who files daily logs" addTitle="Add crew" />
              </div>
              <label className="form-label cj-label" style={{ marginTop: 14 }}>Managers</label>
              <div data-new-project="managers">
                <PersonMultiSelect value={managers} people={people} onChange={setManagers} placeholder="Who reviews the logs" addTitle="Add managers" />
              </div>
            </div>
            {/* Right: the map, satellite by default, the pin draggable once placed. */}
            <div style={{ flex: '1 1 340px', minWidth: 280 }}>
              <WorkSiteAddressMap lat={loc.lat} lng={loc.lng} radiusM={GEOFENCE_M} showSearch={false} focus={focus}
                anchorLabel="the Google Maps point" adjustable={hasPoint}
                onAdjust={({ lat, lng }) => setLoc((l) => ({ ...l, lat: lat.toFixed(6), lng: lng.toFixed(6), adjusted: true }))} />
            </div>
          </div>
          {/* Enter in a box creates the job, as before. */}
          <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        </form>
    </Modal>
  );
}

// ── Finished jobs ───────────────────────────────────────────────────────────
// Complete and archived jobs leave the list; this is the way back to them
// (01/01/2027 - a job marked complete could only be found by searching). Read
// when asked for, one quiet row each.
function FinishedJobs({ count, openIds, onOpen }) {
  const [rows, setRows] = useState(null);       // null = closed, 'loading', or the jobs
  const [error, setError] = useState('');
  const show = () => {
    setError(''); setRows('loading');
    api.getConstructionProjects()
      .then((all) => setRows((all || []).filter((p) => !openIds.has(p.id))))
      .catch((e) => { setRows(null); setError(e.message || 'Could not load the finished jobs.'); });
  };
  const words = `${count} finished job${count === 1 ? '' : 's'}`;
  return (
    <div style={{ marginTop: 20 }} data-finished-jobs="">
      {error && <ErrorBanner message={error} onRetry={show} />}
      <button type="button" className="cj-link" aria-expanded={Array.isArray(rows)} style={{ fontSize: 13 }} onClick={() => (Array.isArray(rows) ? setRows(null) : show())}>
        {Array.isArray(rows) ? `Hide ${words}` : `Show ${words}`}
      </button>
      {rows === 'loading' && <div style={{ marginTop: 10 }}><SkeletonBlocks count={2} height={40} borderRadius={8} /></div>}
      {Array.isArray(rows) && rows.map((p) => (
        <div key={p.id} style={{ ...LINE, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 16, padding: '10px 0' }}>
          <button type="button" className="cj-link" style={{ color: 'inherit', fontWeight: 600, textAlign: 'left' }} onClick={() => onOpen(p.id)}>{p.name}</button>
          <span className="cj-quiet" style={{ whiteSpace: 'nowrap' }}>{[p.archived ? 'Archived' : PROJECT_STATUS[p.status]?.label, p.targetFinishOn ? `due ${formatDate(p.targetFinishOn, p.targetFinishOn)}` : ''].filter(Boolean).join(' · ')}</span>
        </div>
      ))}
    </div>
  );
}

// ── Dashboard ───────────────────────────────────────────────────────────────
export default function ConstructionDashboard({ projectId = '', jobTab = 'overview', onOpenProject, newJobAsk = null }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [savedAt, setSavedAt] = useState('');
  const [localId, setLocalId] = useState('');
  const [localTab, setLocalTab] = useState('overview');
  const [single, setSingle] = useState(null);
  const [showNew, setShowNew] = useState(false);
  const [newForProperty, setNewForProperty] = useState('');
  // New Job on a property (Asset Management, 12/04/2026): each arrival opens the form once.
  const [seenAsk, setSeenAsk] = useState(0);
  if (newJobAsk && newJobAsk.n !== seenAsk) {
    setSeenAsk(newJobAsk.n);
    if (newJobAsk.n > 0) { setNewForProperty(newJobAsk.propertyId || ''); setShowNew(true); }
  }
  const { can } = useRole();
  // Starting a job is a manager's (the server refuses anyone below). Reviewing is not a tier: a job's
  // named manager may be anyone, and the server counts the logs they may decide (`pendingReview`).
  const mayStart = !!can?.('manager');
  const readsMoney = mayStart || (data?.projects || []).some((p) => p.canEdit);
  const isMobile = useIsMobile();
  // Cards or the Program table (Round Two, 11/05/2026) - a computer's choice,
  // kept per person; phones keep the cards.
  const [jobsView, setJobsView] = useTableValue('construction-program', 'view', 'Cards');
  const asTable = !isMobile && jobsView === 'Table';
  // The open project is the URL's (Operations passes it); without a router
  // above (a test, an embed) it is kept here.
  const openId = onOpenProject ? projectId : localId;
  const tab = onOpenProject ? jobTab : localTab;
  const open = (id, t) => {
    if (onOpenProject) return t ? onOpenProject(id, t) : onOpenProject(id);
    setLocalId(id || ''); setLocalTab(t || 'overview');
    return undefined;
  };

  const load = useCallback(() => {
    setError(''); setSavedAt('');
    // Through the phone (field offline, 11/03/2026): with no signal the jobs
    // open from what this phone saved - and the page says so. A read that
    // failed keeps what was on screen (or the loading state) under the error:
    // "No jobs yet" with a New Job button sent people off to make a job that
    // already exists (12/29/2026).
    readThrough('construction:overview', () => api.getConstructionOverview(), { onCache: setSavedAt })
      .then(setData)
      .catch((e) => setError(e.message || 'Could not load construction data.'));
  }, []);

  useEffect(load, [load]);

  // Over Budget on the cards (plan phase 4): managers with Accounting access
  // only - the server answers {} for anyone else, and a failed read shows no flag.
  const [moneyFlags, setMoneyFlags] = useState({});
  useEffect(() => {
    if (!readsMoney) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getJobMoneyFlags?.())
      .then((r) => { if (live) setMoneyFlags(r?.flags || {}); })
      .catch(() => { if (live) setMoneyFlags({}); });
    return () => { live = false; };
  }, [readsMoney, data]);

  // Today's weather at each site, as words in the job's own row.
  const [weather, setWeather] = useState({});
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getConstructionWeather?.())
      .then((d) => { if (live) setWeather(Object.fromEntries(((d && d.sites) || []).map((x) => [x.projectId, x.weather]))); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  // A project URL may name one the list does not carry (complete, archived,
  // or not loaded yet): read it on its own.
  const asked = useRef('');
  const loadSingle = useCallback(() => {
    asked.current = openId;
    if (!openId) { setSingle(null); return; }
    // An answer (or a failure) for a job that is no longer the open one is dropped.
    const mine = (v) => { if (asked.current === openId) setSingle(v); };
    readThrough(`construction:project:${openId}`, () => api.getConstructionProject(openId))
      .then((p) => mine(p || null))
      .catch((e) => mine({ id: openId, error: e.message || 'Could not open this project.' }));
  }, [openId]);
  useEffect(loadSingle, [loadSingle]);

  const projects = data?.projects || [];
  if (openId) {
    const fromList = projects.find((p) => p.id === openId);
    const project = (single && !single.error && single.id === openId) ? single : fromList;
    if (project) {
      return (
        <Suspense fallback={<SkeletonBlocks count={3} height={110} borderRadius={8} />}>
          {/* Keyed by the job: one opened straight from another (the header
              search, a record link) starts clean - it used to keep the first
              job's lists on screen under the second job's name. */}
          <JobPage key={project.id} project={project} tab={tab} onTab={(t) => open(project.id, t)}
            onBack={() => { open(''); load(); }} onChanged={() => { load(); loadSingle(); }} />
        </Suspense>
      );
    }
    if (single?.error && single.id === openId) {
      return (
        <div>
          <ErrorBanner message={single.error} onRetry={loadSingle} />
          <button className="secondary-btn" onClick={() => open('')}><ArrowLeft size={14} />Back to Construction</button>
        </div>
      );
    }
    return <SkeletonBlocks count={3} height={110} borderRadius={8} />;
  }

  const shaky = projects.filter((p) => ['late', 'at_risk'].includes(p.health?.state)).length;
  // A job read only through its weekly report is not judged here, so it is never "on track".
  const reports = projects.filter((p) => p.reportsOnly).length;
  const crew = data?.onSiteCount ?? new Set(projects.flatMap((p) => p.onSite?.people || [])).size;
  const finished = data?.finished || 0;
  const flagged = Object.entries(data?.tagCounts || {}).filter(([, n]) => n).map(([k, n]) => `${n} ${tagLabel(k)}`).join(', ');
  const start = () => { setNewForProperty(''); setShowNew(true); };

  return (
    <>
      {savedAt && <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 12px' }}>Opened from this phone (saved {formatDateTime(savedAt, '')}).</p>}
      {error && <ErrorBanner message={error} onRetry={load} />}
      {(data === null || projects.length > 0) && (
        <div className="cj-line" data-jobs-line="">
          <div className="cj-say">
            {data !== null && <><b>{projects.length} open job{projects.length === 1 ? '' : 's'}</b>{shaky ? <>, <span className="cj-bad" style={{ fontWeight: 600 }}>{shaky} late or at risk</span></> : reports < projects.length ? `, ${reports ? 'the others' : 'all'} on track` : ''}.{reports ? ` You get the weekly report on ${reports === projects.length ? (reports === 1 ? 'it' : 'them') : `${reports} of them`}.` : ''} {crew ? `${crew} ${crew === 1 ? 'person' : 'people'} on site in the last 7 days.` : ''}
            {flagged ? ` The crew flagged ${flagged} this week.` : ''}</>}
          </div>
          {!isMobile && asTable && <ViewSizeButtons module="construction" trail="Construction · Jobs" />}
          {!isMobile && data !== null && <ChoicePills label="Jobs view" options={['List', 'Table']} value={asTable ? 'Table' : 'List'} onChange={(v) => setJobsView(v === 'Table' ? 'Table' : 'Cards')} />}
          {mayStart && <NewButton items={[{ key: 'job', label: 'Job' }]} onPick={start} />}
        </div>
      )}
      {data === null ? (error ? null : <SkeletonBlocks count={3} height={90} borderRadius={8} />)
        : projects.length === 0 ? (
          <Empty icon={Folder} title={finished ? 'No open jobs' : 'No jobs yet'}
            hint={mayStart ? 'Create a job - a work order or a project - to schedule the crew and collect daily logs from the field.'
              : 'A job shows here once its manager puts you on it.'}
            action={mayStart ? <button className="primary-btn" onClick={start}><Plus size={16} />New Job</button> : null} />
        ) : asTable ? <ProgramTable projects={projects} flags={moneyFlags} onOpen={open} />
          : <JobsList projects={projects} flags={moneyFlags} weather={weather} onOpen={open} />}

      {finished > 0 && <FinishedJobs key={finished} count={finished} openIds={new Set(projects.map((p) => p.id))} onOpen={open} />}

      {data?.pendingReview > 0 && <div style={{ marginTop: 36 }}><ReviewQueue /></div>}

      {showNew && mayStart && (
        <NewProjectModal
          initialPropertyId={newForProperty}
          onClose={() => setShowNew(false)}
          onCreated={(p) => { setShowNew(false); load(); open(p.id); }}
        />
      )}
    </>
  );
}
