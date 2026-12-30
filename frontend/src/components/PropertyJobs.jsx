// A property's Jobs on its Asset Management page (Neil, 11/03/2026,
// construction plan phase 2): the construction jobs - work orders and
// projects - on this property, the open ones with their health and the most
// recent finished ones. READ ONLY, self-contained: it reads
// GET /construction/properties/{id}/jobs (api.getPropertyJobs), which applies
// the Construction walls and keeps a private property private (a 404 reads as
// nothing here). Nothing here writes the Asset Management workspace. A row
// opens the job.
//
// The look (Neil, 11/17/2026): no card, hairline rows, the health as colored
// words. `variant="rail"` is the overview rail's Work block: the open jobs
// only, no heading of its own; `onLoaded(data)` tells the block what came back
// so it can say "No open tickets or construction jobs" in one line.
//
// Where the job stands (Neil, 12/04/2026, plan
// https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round One item 4): each
// open row says its percent complete, and - for people who already see the
// job's money (managers with Accounting access to its entity; the server's
// GET /construction/money/flags, the Program table's same figures) - what
// has been spent against the budget. Everyone else sees the row without
// figures.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import { SkeletonBlocks } from './AsyncState';
import { formatDate } from '../lib/datetime';
import { lateText, milestoneText, percentText, spendText } from './propertyJobsText';
import { HEALTH as JOB_HEALTH } from '../construction/lib/health';

// Construction's own health words and colors (lib/health.js - the one map):
// At Risk is the warning yellow there, and was orange here, which means "in
// progress" and nothing else (DESIGN.md "Live accent").
const HEALTH = Object.fromEntries(Object.entries(JOB_HEALTH).map(([k, v]) => [k, [v.label, v.color]]));
const TYPE = { work_order: 'Work Order', project: 'Project' };
const open = (id) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'ops', sub: `project:${id}` } }));

/** The Program table's money figures, for managers only - the server answers
 *  nothing for anyone who may not see a job's money, and a failed read shows none. */
function useMoneyFlags(want) {
  const { can } = useRole() || {};
  const manager = !!can?.('manager');
  const [flags, setFlags] = useState({});
  useEffect(() => {
    if (!want || !manager) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getJobMoneyFlags?.())
      .then((r) => { if (live) setFlags(r?.flags || {}); })
      .catch(() => { if (live) setFlags({}); });
    return () => { live = false; };
  }, [want, manager]);
  return flags;
}

function Row({ j, done, rail, flag }) {
  const h = HEALTH[j.health?.state];
  const state = done ? [j.status === 'archived' ? 'Archived' : 'Complete', 'var(--text-muted)'] : h;
  const pct = done ? '' : percentText(j);
  const spend = done ? '' : spendText(flag);
  const next = done ? '' : milestoneText(j, formatDate);
  const late = done ? '' : lateText(j);
  const plan = (next || late) && (
    <span data-job-schedule="" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
      {next}{next && late ? ' · ' : ''}{late && <span style={{ color: 'hsl(var(--color-red))', fontWeight: 600 }}>{late}</span>}
    </span>
  );
  return (
    <button type="button" onClick={() => open(j.id)} data-property-job={j.id}
      style={{ display: 'flex', width: '100%', alignItems: rail ? 'flex-start' : 'baseline', flexDirection: rail ? 'column' : 'row', justifyContent: 'space-between', gap: rail ? 2 : 10, padding: rail ? '6px 0' : '9px 0',
        background: 'none', border: 'none', borderTop: rail ? 'none' : '1px solid var(--border-color)', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left' }}>
      <span style={{ minWidth: 0, fontSize: 13, color: 'var(--text-primary)', fontWeight: rail ? 500 : 600 }}>
        {j.name}
        {!rail && <span style={{ color: 'var(--text-secondary)', fontWeight: 400 }}> · {TYPE[j.jobType] || 'Project'}{j.targetFinishOn ? ` · Target ${formatDate(j.targetFinishOn, j.targetFinishOn)}` : ''}</span>}
      </span>
      {rail ? (
        <>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {TYPE[j.jobType] || 'Project'}{j.targetFinishOn ? ` · Target ${formatDate(j.targetFinishOn, j.targetFinishOn)}` : ''}
            {pct ? ` · ${pct}` : ''}
            {state && <> · <span style={{ color: state[1], fontWeight: 600 }}>{state[0]}</span></>}
          </span>
          {plan}
          {spend && <span data-job-spend="" style={{ fontSize: 12, color: flag?.overBudget ? 'hsl(var(--color-red))' : 'var(--text-secondary)' }}>{spend}</span>}
        </>
      ) : (
        <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
          {state && <span style={{ fontSize: 13, fontWeight: 500, color: state[1], whiteSpace: 'nowrap' }}>{state[0]}{pct ? <span style={{ color: 'var(--text-secondary)', fontWeight: 400 }}> · {pct}</span> : null}</span>}
          {plan}
          {spend && <span data-job-spend="" style={{ fontSize: 12, color: flag?.overBudget ? 'hsl(var(--color-red))' : 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{spend}</span>}
        </span>
      )}
    </button>
  );
}

export default function PropertyJobs({ property, variant = 'full', onLoaded = null }) {
  const id = property?.id || '';
  const [state, setState] = useState({ id: null, data: null });
  useEffect(() => {
    let live = true;
    if (!id) return undefined;
    Promise.resolve().then(() => api.getPropertyJobs(id))
      .then((data) => { if (live) setState({ id, data }); })
      .catch(() => { if (live) setState({ id, data: { open: [], recent: [], unavailable: true } }); });
    return () => { live = false; };
  }, [id]);
  const data = state.id === id ? state.data : null;
  useEffect(() => { if (data && onLoaded) onLoaded(data); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  const openJobs = data?.open || [];
  const recent = data?.recent || [];
  const flags = useMoneyFlags(!data?.unavailable && openJobs.length > 0);
  if (data?.unavailable) return null;
  if (variant === 'rail') {
    if (!data) return <SkeletonBlocks count={1} height={32} borderRadius={8} />;
    return openJobs.length ? <div aria-label="Open jobs" role="group" data-property-jobs="">{openJobs.map((j) => <Row key={j.id} j={j} rail flag={flags[j.id]} />)}</div> : null;
  }
  return (
    <section style={{ margin: '24px 0 0' }} aria-label="Jobs" data-property-jobs="">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 6 }}>
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>Jobs</h3>
        {data && <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-secondary)' }}>{openJobs.length ? `${openJobs.length} open` : 'none open'}</span>}
      </div>
      {!data ? <SkeletonBlocks count={2} height={36} borderRadius={8} /> : (
        openJobs.length === 0 && recent.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>No construction or maintenance jobs on this property.</div>
        ) : (
          <>
            {openJobs.map((j) => <Row key={j.id} j={j} flag={flags[j.id]} />)}
            {recent.length > 0 && (
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', margin: '12px 0 2px' }}>Recent</div>
            )}
            {recent.map((j) => <Row key={j.id} j={j} done />)}
          </>
        )
      )}
    </section>
  );
}
