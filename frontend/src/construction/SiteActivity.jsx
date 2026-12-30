// Construction - Site Activity: what happened on site this day and this week.
//
// The daily logs and the weekly report used to live inside the Project
// Dashboard, two levels down: open the dashboard, open a project, scroll past
// the registers. That is the wrong depth for the two things people touch most -
// a worker filing today's log and a manager reading the week - so they get
// their own tab after Project Dashboard.
//
// The split, in one line: Project Dashboard is the portfolio (which jobsites
// exist, how far along, their milestones and RFIs), this is the timeline (what
// the crew filed, what the week adds up to).
//
// The project picker is one searchable field rather than cards: getting here
// means you already know which site you want, and a second grid of project
// tiles would just be the dashboard again.
//
// 11/03/2026: the jobsite is in the URL (/construction/activity:<id> -
// Operations.jsx), so "Open Site Activity" on a project and a bell land on
// it; the review queue shows only the picked jobsite; "today" is the
// jobsite's own date (the server's clock for it); names, never addresses;
// nothing about AI while AI is off; an approved log reopens only with a reason.
//
// 12/29/2026 (Neil: "do it all as one build"): a log can be filed for a day
// that is OWED, not only today - the missing-log bell and My Work ask for
// yesterday's and their link starts that day's (activity:<id>:<day>); the
// days owed are offered here by date. Weekly Reports stands ABOVE the logs,
// which show the latest ten. Every log opens: a draft in the capture sheet,
// anything else in the read-only view. A draft can be discarded (held). Logs
// that only this phone holds are listed with how far they have got. A
// jobsite switched while its logs were still on their way never shows the
// other jobsite's; a read that failed says so and can be tried again - it no
// longer reads as "No jobs yet".
import { useCallback, useEffect, useRef, useState } from 'react';
import { ClipboardList, Folder, MapPin, Plus, RotateCcw } from 'lucide-react';
import { useRole } from '../contexts/RoleContext';
import { api } from '../api';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { StatusLabel } from './StateWord';
import { dialog } from '../ui/dialog';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';
import LoadingButton from '../ui/LoadingButton';
import SyncState from '../components/offline/SyncState';
import { DateField } from '../tasks/components';
import { CARD, LOG_STATUS, TAG_COLOR, editable, personName, tagLabel } from './ui';
import Empty from './Empty';
import ReviewQueue from './ReviewQueue';
import DailyLogCapture from './DailyLogCapture';
import LogView from './LogView';
import WeeklyReports from './WeeklyReports';
import SearchPicker from './SearchPicker';
import { useConstructionMeta } from './lib/meta';
import { browserTodayISO } from './lib/registers';
import { formatDate, formatDateTime } from '../lib/datetime';
import { loadLogs as loadLogsThroughPhone, prefetchJob, startLog, loadPrefill, localLogs, discardLog } from './constructionOffline';
import { readThrough } from '../lib/offline/store';
import './construction.css';
import { formatHoursWords } from '../lib/hoursText';

const SHOWN = 10;          // the latest logs; the rest are one press away
const OWED_SHOWN = 3;      // the newest days that still owe a log
const EVERYTHING = '2000-01-01';

export default function SiteActivity({ projectId: routeId = '', onProjectChange, startSignal = 0, logDay = '', reportWeek = '' }) {
  const { myEmail } = useRole() || {};
  const me = String(myEmail || '').toLowerCase();
  const { aiEnabled } = useConstructionMeta();

  const [projects, setProjects] = useState(null);
  const [jobsError, setJobsError] = useState('');
  const [pickedId, setPickedId] = useState('');
  // The logs on screen and the jobsite they belong to: an answer for another
  // jobsite (one picked a moment ago, still on its way) is never shown.
  const [logs, setLogs] = useState({ id: '', rows: null, older: false });
  const [onPhone, setOnPhone] = useState([]);
  const [error, setError] = useState('');
  const [busyDay, setBusyDay] = useState('');
  const [capturing, setCapturing] = useState(null);
  const [viewing, setViewing] = useState(null);
  const [queueKey, setQueueKey] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [pickFirst, setPickFirst] = useState(false);
  // "Opened from this phone": true only for the read that is on screen - a
  // later answer from the server clears it.
  const [jobsSaved, setJobsSaved] = useState('');
  const [logsSaved, setLogsSaved] = useState('');

  // Through the phone (field offline, 11/03/2026): with no signal the jobsites
  // and their logs open from what this phone saved.
  const loadJobs = useCallback(() => {
    setJobsError(''); setJobsSaved('');
    readThrough('construction:overview', () => api.getConstructionOverview(), { onCache: setJobsSaved })
      .then((d) => setProjects(d?.projects || []))
      .catch((e) => setJobsError(e.message || 'Could not load the jobs.'));
  }, []);
  useEffect(loadJobs, [loadJobs]);

  // The URL's jobsite wins; else the one picked here; else the first - one
  // jobsite is the common case, and a worker opening this tab wants today's log.
  const list = projects || [];
  const projectId = (routeId && list.some((p) => p.id === routeId) ? routeId : '')
    || (pickedId && list.some((p) => p.id === pickedId) ? pickedId : '') || list[0]?.id || '';
  const project = list.find((p) => p.id === projectId) || null;
  // The server's word on who reviews this job, and who may file on it; an
  // outside executive receives its published reports only (12/29/2026).
  const canReview = !!project?.canEdit;
  const canLog = !!project && project.canLog !== false && !project.reportsOnly;
  const reportsOnly = !!project?.reportsOnly;
  const today = project?.today || browserTodayISO();

  const pick = (id) => {
    setPickedId(id);
    setPickFirst(false);
    if (onProjectChange) onProjectChange(id);
  };

  const asked = useRef(0);
  const loadLogs = useCallback((older = false) => {
    asked.current += 1;
    const mine = asked.current;
    const id = projectId;
    if (!id || reportsOnly) { setLogs({ id, rows: [], older: false }); setOnPhone([]); return; }
    setError(''); setLogsSaved('');
    setLogs((cur) => (cur.id === id ? cur : { id, rows: null, older: false }));
    const read = older ? api.getConstructionLogsFrom(id, EVERYTHING) : loadLogsThroughPhone(id, { onCache: (at) => { if (asked.current === mine) setLogsSaved(at); } });
    Promise.resolve(read)
      .then((rows) => { if (asked.current === mine) setLogs({ id, rows: Array.isArray(rows) ? rows : [], older }); })
      .catch((e) => { if (asked.current === mine) { setLogs((cur) => (cur.id === id && cur.rows ? cur : { id, rows: [], older: false })); setError(e.message || 'Could not load daily logs.'); } });
    // What only this phone holds for the jobsite (started with no signal).
    localLogs(id).then((rows) => { if (asked.current === mine) setOnPhone(rows); }).catch(() => {});
  }, [projectId, reportsOnly]);

  useEffect(() => { setShowAll(false); loadLogs(); }, [loadLogs]);
  // Keep today's prefill and the job's field lists on the phone while there is signal.
  useEffect(() => { if (project && canLog) prefetchJob(project, { logs: false }); }, [project?.id, canLog]); // eslint-disable-line react-hooks/exhaustive-deps

  // Start the log for a day - today, or a day that is owed. The JOBSITE's
  // date (the server's clock for it, construction_company), not UTC and not
  // the phone's: a log filed at 6 PM on a Pacific site must not land on
  // tomorrow. The server is asked first; the phone's saved prefill is read
  // only when it does not answer, and then the log starts on this phone and
  // goes to the server when there is signal (constructionOffline).
  const startDay = async (day) => {
    if (!project || busyDay) return false;
    setBusyDay(day); setError('');
    try {
      setCapturing(await startLog(project, day, () => loadPrefill(project.id, day)));
      return true;
    } catch (e) {
      setError(e.message || 'Could not start a daily log.');
      throw e;
    } finally {
      setBusyDay('');
    }
  };
  const startQuiet = (day) => startDay(day).catch(() => {});

  // Quick Actions > New > Daily Log: once the jobsites are in, start today's
  // log - only when the person is on ONE jobsite; with several they pick the
  // job here first and press Start Today's Log, never a guess.
  const handledSignal = useRef(0);
  useEffect(() => {
    if (!startSignal || handledSignal.current === startSignal || projects === null) return;
    handledSignal.current = startSignal;
    if (projects.length === 1) startQuiet(projects[0].today || browserTodayISO());
    else if (projects.length > 1) setPickFirst(true);
  }, [startSignal, projects]); // eslint-disable-line react-hooks/exhaustive-deps

  // A link that names a day (the missing-log bell, My Work, an owed day on a
  // job's Overview): that day's log starts once per arrival, on that job, and
  // the address goes back to the jobsite.
  const handledDay = useRef('');
  useEffect(() => {
    const key = `${routeId}:${logDay}`;
    if (!logDay || !routeId || projects === null || handledDay.current === key) return;
    handledDay.current = key;
    if (project?.id === routeId && canLog && logDay <= today) startQuiet(logDay);
    onProjectChange?.(routeId);
  }, [logDay, routeId, projects]); // eslint-disable-line react-hooks/exhaustive-deps

  // The one way back from Approved: a manager, with a reason on the record.
  const reopen = async (l) => {
    const reason = await dialog.prompt('Why is this log being reopened? The crew member sees the reason.', {
      title: 'Reopen Daily Log', confirmText: 'Reopen', required: true, placeholder: 'e.g. Crew count is wrong',
    });
    if (!reason) return;
    try {
      await api.reopenConstructionLog(l.id, reason);
      loadLogs(logs.older);
      setQueueKey((k) => k + 1);
    } catch (e) {
      setError(e.message || 'Could not reopen the log.');
    }
  };

  const mine = (l) => !!l.local || (!!me && String(l.authorEmail || '').toLowerCase() === me);
  // A draft or a sent-back log opens where it is finished (its author's, or a
  // reviewer's to help with); everything else opens to be read.
  const openLog = (l) => (editable(l) && (mine(l) || canReview) ? setCapturing(l) : setViewing(l));

  const loaded = logs.id === projectId ? logs.rows : null;
  const rows = loaded === null ? null : [...onPhone.filter((l) => !loaded.some((x) => x.id === l.id)), ...loaded];
  const owed = canLog ? ((project?.attention || []).find((x) => x.key === 'log')?.days || [])
    .filter((d) => d < today).slice().sort().reverse().slice(0, OWED_SHOWN) : [];
  const savedAt = jobsSaved || logsSaved;

  return (
    <div style={{ animation: 'fadeIn var(--transition-normal) ease-in-out' }}>
      {/* No page title (Neil, 11/06/2026): the module bar names the tab; Start
          Today's Log rides its right end. */}
      {savedAt && <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 12px' }}>Opened from this phone (saved {formatDateTime(savedAt, '')}).</p>}

      {jobsError && <ErrorBanner message={jobsError} onRetry={loadJobs} />}
      {error && <ErrorBanner message={error} onRetry={() => loadLogs(logs.older)} />}

      {projects === null ? (
        // Still on their way, or the read failed (said above, with Retry) -
        // never the empty state: "No jobs yet" for a failed read sends people
        // off to create a job that already exists.
        jobsError ? null : <SkeletonBlocks count={2} height={110} borderRadius={8} />
      ) : projects.length === 0 ? (
        <div style={CARD}>
          <Empty
            icon={Folder}
            title="No jobs yet"
            hint="Create a job on Jobs, then its daily logs and weekly reports show up here."
          />
        </div>
      ) : (
        <>
          <div className="cj-line" data-logs-line="">
            {projects.length > 1 && <label htmlFor="site-activity-project" className="dk-sr-only">Jobsite</label>}
            {projects.length > 1 ? (
              <SearchPicker id="site-activity-project" value={projectId} onChange={pick} placeholder="Pick a jobsite" searchPlaceholder="Search jobsites…"
                options={projects.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }))
                  .map((p) => ({ id: p.id, label: p.name, hint: p.phase || '' }))} />
            ) : <b style={{ fontSize: 15 }}>{project?.name}</b>}
            <div className="cj-say">
              {pickFirst && <b role="status">Pick the job, then start its log. </b>}
              {reportsOnly ? 'You receive this job\'s published weekly reports.'
                : rows === null ? '' : `${rows.length || 'No'} daily log${rows.length === 1 ? '' : 's'}${logs.older ? '' : ' in the last 60 days'}. `}
              {!reportsOnly && (project?.attention || []).filter((x) => x.key === 'log').map((x) => <span key="l" className="cj-bad" style={{ fontWeight: 600 }}>{x.text}. </span>)}
              {owed.map((d) => (
                <button key={d} type="button" className="cj-link" data-owed-day={d} disabled={!!busyDay} onClick={() => startQuiet(d)} style={{ marginRight: 12 }}>
                  {busyDay === d ? 'Starting…' : `File ${formatDate(d, d)}`}
                </button>
              ))}
            </div>
            {canLog && (
              <DateField value="" onChange={(d) => { if (d) startQuiet(d); }} placeholder="Another Day" max={today}
                title="File a log for another day" style={{ fontSize: 13 }} disabled={!!busyDay} />
            )}
            {canLog && (
              <LoadingButton onClick={() => startDay(today)} disabled={!!busyDay && busyDay !== today} icon={<Plus size={16} />}
                busyLabel="Starting…" doneLabel="Started">Start Today&apos;s Log</LoadingButton>
            )}
          </div>

          {/* Managers first: what is waiting on them outranks the archive -
              this jobsite's logs only (11/03/2026). */}
          {canReview && project && (
            <ReviewQueue key={`${project.id}-${queueKey}`} projectId={project.id} quietWhenEmpty project={project}
              onDecided={() => loadLogs(logs.older)} />
          )}

          {/* The week before the days (12/29/2026): the report is what a
              manager comes for, and it used to sit under every log ever filed. */}
          {project && <WeeklyReports key={project.id} project={project} canReview={canReview} openWeek={reportWeek} />}

          {!reportsOnly && (
            <div className="cj-sec" data-logs-list="">
              <h3 className="cj-h">Logs</h3>

              {rows === null ? (
                <SkeletonBlocks count={3} height={96} borderRadius={8} />
              ) : rows.length === 0 ? (
                <Empty
                  icon={ClipboardList}
                  title={project?.health?.lastLogDate && !logs.older ? 'No daily logs in the last 60 days' : 'No daily logs yet'}
                  hint="A log is one worker, one day on this site. Start one and attach photos, video or a voice note as the day goes."
                />
              ) : (
                <div>
                  {rows.slice(0, showAll ? undefined : SHOWN).map((l) => {
                    const s = LOG_STATUS[l.status] || LOG_STATUS.draft;
                    const text = (aiEnabled && l.aiSummary) || l.notes;
                    const open = editable(l) && (mine(l) || canReview);
                    return (
                      <div key={l.id} className="cj-rec" data-log-row={l.id}>
                        <button type="button" className="cj-rec-main" onClick={() => openLog(l)}
                          aria-label={`${open ? 'Finish' : 'Open'} the daily log of ${formatDate(l.logDate, l.logDate)}`}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span className="cj-rec-title">{formatDate(l.logDate, l.logDate)}</span>
                            <StatusLabel size="sm" label={s.label} color={s.color} />
                            {(l.tags || []).map((t) => <StatusLabel key={t} size="sm" label={tagLabel(t)} color={TAG_COLOR[t]} />)}
                            {/* Advisory, never enforced - see _within_geofence. Shown so a
                                manager can weigh it, not to accuse anyone. */}
                            {l.geofenceOk === false && (
                              <span title="Recorded outside the jobsite geofence" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>
                                <MapPin size={11} />Off-Site
                              </span>
                            )}
                            {l.local && <span className="cj-quiet">On this phone</span>}
                          </span>
                          <span className="cj-quiet" style={{ display: 'block', marginTop: 4 }}>
                            {[l.local ? 'You' : (l.authorName || personName(l.authorEmail, project?.names)),
                              l.crewSize ? `crew of ${l.crewSize}` : '',
                              l.hoursWorked ? formatHoursWords(l.hoursWorked, { compact: true }) : '',
                              (l.delays || []).length ? `${l.delays.length} delay${l.delays.length === 1 ? '' : 's'}` : '',
                              (l.subs || []).length ? `${l.subs.length} sub${l.subs.length === 1 ? '' : 's'} on site` : ''].filter(Boolean).join(' · ')}
                          </span>
                          {/* The AI summary when AI is on and it exists, the worker's own
                              words otherwise. Never both - the summary is derived from the
                              notes and showing the pair just makes the row twice as tall. */}
                          {text && <span className="cj-quiet" style={{ display: 'block', marginTop: 4 }}>{text}</span>}
                          {l.status === 'needs_info' && l.reviewNote && (
                            <span style={{ display: 'block', marginTop: 4, fontSize: 13, color: 'var(--text-primary)' }}>
                              <strong>{l.reviewedByName || personName(l.reviewedBy, project?.names) || 'Your manager'} asks:</strong> {l.reviewNote}
                            </span>
                          )}
                          {aiEnabled && l.status === 'submitted' && !l.aiProcessedAt && (
                            <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', fontStyle: 'italic' }}>Queued for AI processing</span>
                          )}
                        </button>
                        <span className="cj-rec-end">
                          {l.local && <SyncState id={l.createEntryId} />}
                          {canReview && l.status === 'approved' && (
                            <button type="button" className="secondary-btn" style={{ fontSize: 13 }} onClick={() => reopen(l)}>
                              <RotateCcw size={13} />Reopen
                            </button>
                          )}
                          {/* An accidental Start used to leave an empty draft for good. */}
                          {l.status === 'draft' && !l.submittedAt && mine(l) && (
                            <HoldButton label="Discard Draft" doneLabel="Discarded" holdMs={HOLD_RECORD_MS} size="sm"
                              ariaLabel={`Discard the draft of ${formatDate(l.logDate, l.logDate)}`}
                              onConfirm={() => discardLog(l).then((gone) => {
                                if (!gone) throw new Error('This draft is on the server - discard it when there is signal.');
                                loadLogs(logs.older);
                              })}
                              fallbackMessage="Discard this draft? Its photos and notes go with it." />
                          )}
                        </span>
                      </div>
                    );
                  })}
                  {(rows.length > SHOWN && !showAll) && (
                    <div className="cj-row"><button type="button" className="cj-link" onClick={() => setShowAll(true)}>Show {rows.length - SHOWN} More</button></div>
                  )}
                </div>
              )}
              {rows !== null && !logs.older && (
                <div className="cj-row"><button type="button" className="cj-link" data-show-older="" onClick={() => { setShowAll(true); loadLogs(true); }}>Show Older</button></div>
              )}
            </div>
          )}
        </>
      )}

      {capturing && project && (
        <DailyLogCapture
          log={capturing} project={project}
          onClose={() => { setCapturing(null); loadLogs(logs.older); }}
          onSubmitted={() => { setCapturing(null); loadLogs(logs.older); setQueueKey((k) => k + 1); }}
        />
      )}
      {viewing && project && <LogView log={viewing} project={project} onClose={() => setViewing(null)} />}
    </div>
  );
}
