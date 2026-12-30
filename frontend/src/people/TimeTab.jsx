import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { api } from '../api';
import LocationsPicker from '../components/LocationsPicker';
import { formatDate, formatDateTime } from '../lib/datetime';
import { useRole } from '../contexts/RoleContext';
import { dialog } from '../ui/dialog';
import { SkeletonBlocks, Spinner, ErrorBanner } from '../components/AsyncState';
import { SwitchRow } from '../components/settings/SettingsUI';
import { fmtLeave } from '../components/LeaveBalances';
import { isoDate, shiftTimeText } from '../components/shifts/shiftLib';
import { OvSection, ReadFacts, Choice } from './shared';
import MarkOutSheet from '../components/MarkOutSheet';
import { fullName, goTo } from './lib';

// Time & Scheduling (11/03/2026; it was the Work Mode tab - the old
// 'location' key still lands here): whether the person is on the schedule,
// how and where they punch, their usual hours and shift teams, whether time
// is tracked, and their leave policy. Shifts owns the usual hours and the
// teams; Time Off owns the leave balances - this shows them and links there.
export default function TimeTab({ e, onSchedule = true, onScheduleChange, canEdit = false, toastOk, toastErr }) {
  const name = fullName(e) || 'This person';
  const email = (e.workEmail || '').toLowerCase();
  const [busy, setBusy] = useState(false);

  async function toggle(next) {
    if (busy || !canEdit || !email) return;
    if (!next && !await dialog.confirm(
      `Take ${name} off the schedule? Their upcoming shifts become open slots. You can put them back any time.`,
      { title: 'Take Off the Schedule?', confirmText: 'Take Off the Schedule' })) return;
    setBusy(true);
    try {
      const r = await api.setOnSchedule(email, next);
      const on = r && typeof r.on === 'boolean' ? r.on : next;
      onScheduleChange?.(on);
      const n = Number(r?.openedCount || 0);
      if (on) toastOk(`${name} is on the schedule.`);
      else toastOk(n ? `${name} is off the schedule - ${n} ${n === 1 ? 'shift is now an open slot' : 'shifts are now open slots'}` : `${name} is off the schedule.`);
    } catch (err) { toastErr(err?.message || 'Could not change the schedule setting.'); }
    setBusy(false);
  }

  // One page in Overview's language (round 2, 12/27/2026): where they work
  // leads - it is what HR changes most here - then the schedule and the time
  // clock; time off stands beside them.
  return (
    <div className="pr-ov-wrap">
      <div className="pr-ov has-rail">
        <div className="pr-ov-main">
          <GeofenceSection employee={e} mayEdit={canEdit} toastOk={toastOk} toastErr={toastErr}>
            <OvSection title="Schedule" aside={<button type="button" className="pr-quiet" onClick={() => goTo('shifts', 'schedule')}>Open Shifts <ArrowUpRight size={13} aria-hidden="true" /></button>}>
              <SwitchRow id={`on-schedule-${e.id}`} title="On the Schedule"
                desc={email ? 'Shows on the shift planner, can be given shifts and is checked for Late.' : 'Needs a work email first - the schedule keys off it.'}
                checked={onSchedule} onChange={toggle} disabled={!canEdit || busy || !email} />
              <div style={{ marginTop: 14 }}><ShiftFacts email={email} /></div>
            </OvSection>
          </GeofenceSection>
        </div>
        <aside className="pr-ov-rail" aria-label="Time off">
          <OvSection title="Time Off">
            <LeavePolicy email={email} name={name} toastOk={toastOk} />
          </OvSection>
        </aside>
      </div>
    </div>
  );
}

// Usual hours and shift teams, as the planner has them this week.
function ShiftFacts({ email }) {
  const [loaded, setState] = useState(null);   // null loading | false failed | { usual, teams }
  const state = email ? loaded : { usual: null, teams: [] };
  useEffect(() => {
    if (!email) return undefined;
    let live = true;
    const start = new Date();
    const end = new Date(); end.setDate(end.getDate() + 6);
    api.timeSchedule(isoDate(start), isoDate(end)).then(r => {
      if (!live) return;
      // The planner answers only for the people the viewer may see in Shifts.
      // Someone outside that is not "No usual hours" - send them to Shifts
      // (People review, 11/16/2026).
      const seen = [...(r?.employees || []), ...(r?.offSchedule || [])]
        .some(x => String(x?.email || '').toLowerCase() === email);
      if (!seen) { setState(false); return; }
      const id = r?.usual?.[email] || '';
      const usual = id ? (r?.shifts || []).find(p => p.id === id) || null : null;
      const teams = (r?.groups || []).filter(g => !g.archived && (g.members || []).map(m => String(m).toLowerCase()).includes(email));
      setState({ usual, teams });
    }).catch(() => { if (live) setState(false); });
    return () => { live = false; };
  }, [email]);
  if (state === null) return <SkeletonBlocks count={1} height={18} />;
  if (state === false) return <div className="pr-missing">Open Shifts to see their usual hours and teams.</div>;
  if (!state.usual && !state.teams?.length) return <div className="pr-missing">No usual hours, and not on a shift team.</div>;
  return (
    <ReadFacts items={[
      { label: 'Usual Hours', value: state.usual ? `${state.usual.name} · ${shiftTimeText(state.usual)}` : '' },
      { label: 'Shift Teams', value: state.teams?.length ? state.teams.map(g => g.name).join(', ') : '', span: 2 },
    ]} />
  );
}

// The three Time Clock exemptions for this one person (Pranshu, 12/01/2026),
// beside the same three on the role in Settings > Access. A role that already
// turns one on shows it on and locked, named - it is changed on the role.
const EXEMPTIONS = [
  { key: 'monitoring', field: 'monitoring_exempt', title: 'Exempt From Screen-Share Monitoring',
    desc: 'Clocks in without sharing a screen, and no screenshots are captured.' },
  { key: 'bod', field: 'bod_exempt', title: 'Skip Day and Break Messages',
    desc: 'Never asked for the beginning / end of day or break messages - punches go straight through.' },
  { key: 'timeTracking', field: 'time_tracking_exempt', title: 'Exempt From Time Tracking',
    desc: 'No time clock and no Time Sheet.' },
];

// Read and saved with Work Mode (the same GET / PUT), so one load and one Retry.
function ClockExemptions({ employee, ex, canEdit, onSaved, toastOk, toastErr }) {
  const [busy, setBusy] = useState('');
  const firstName = employee.firstName || employee.first_name || 'this person';
  const save = async (o, next) => {
    if (busy || !canEdit) return;
    setBusy(o.key);
    try {
      onSaved(await api.setGeofence(employee.id, { [o.field]: next }));
      toastOk(`${o.title} is ${next ? 'on' : 'off'} for ${firstName}.`);
    } catch (err) { toastErr(err?.message || 'Could not save the time clock setting.'); }
    setBusy('');
  };
  return EXEMPTIONS.map(o => {
    const s = ex?.[o.key] || {};
    return (
      <SwitchRow key={o.key} id={`exempt-${o.key}-${employee.id}`} title={o.title}
        desc={s.via ? `${o.desc} On for everyone in ${s.via} - change it in Settings > People & Access.` : o.desc}
        checked={!!(s.own || s.via)} onChange={(next) => save(o, next)}
        disabled={!canEdit || !!busy || !!s.via} />
    );
  });
}

// The person's leave policy and what is left - People > Time > Time Off changes it.
function LeavePolicy({ email, name, toastOk }) {
  const { canAccessModule } = useRole();
  // Mark Out (Neil, 12/13/2026): the same people the time-off route lets in.
  const mayMarkOut = !!email && canAccessModule('hr', 'manager', 'editor');
  const [marking, setMarking] = useState(false);
  const [loaded, setB] = useState(null);
  const b = email ? loaded : false;
  useEffect(() => {
    if (!email) return undefined;
    let live = true;
    api.leavePersonBalance(email).then(r => { if (live) setB(r || false); }).catch(() => { if (live) setB(false); });
    return () => { live = false; };
  }, [email]);
  const open = (
    <div style={{ display: 'flex', gap: 14, marginTop: 14, flexWrap: 'wrap', alignItems: 'center' }}>
      {mayMarkOut && (
        <button type="button" data-testid="mark-out-btn" className="secondary-btn" onClick={() => setMarking(true)} style={{ fontSize: 13 }}>
          Mark Out
        </button>
      )}
      <button type="button" className="pr-quiet" onClick={() => goTo('hr', 'hr-time-off')}>
        Open Time Off <ArrowUpRight size={13} aria-hidden="true" />
      </button>
      {marking && (
        <MarkOutSheet person={{ email, name }} onClose={() => setMarking(false)}
          onDone={() => { setMarking(false); toastOk?.(`${name} is marked out.`); }} />
      )}
    </div>
  );
  if (b === null) return <SkeletonBlocks count={1} height={18} />;
  if (!b || b.live === false) return <><div className="pr-missing">Leave balances are kept under People &gt; Time &gt; Time Off.</div>{open}</>;
  if (b.benefitExempt) return <><ReadFacts items={[{ label: 'Policy', value: 'Benefit exempt - no paid leave' }]} />{open}</>;
  const pol = b.policy;
  return (
    <>
      <ReadFacts items={[
        { label: 'Policy', value: pol?.name },
        { label: 'Vacation', value: b.vacation ? `${fmtLeave(b.vacation.available, pol)} available` : '' },
        { label: 'Sick', value: b.sick ? `${fmtLeave(b.sick.available, pol)} available` : '' },
      ]} />
      {open}
    </>
  );
}

const SITES_SHOWN = 5;   // someone with 17 locations reads five, then Show All

// Work Mode and usual sites (moved from views/HR.jsx as it was, 11/03/2026).
function GeofenceSection({ employee, mayEdit = false, toastOk, toastErr, children }) {
  const { canAccessModule, hrTeam } = useRole();
  // A team view is read only, and so is whatever the page says is (a removed
  // person): both must allow it (People review, 12/29/2026).
  const canEdit = mayEdit && !hrTeam && canAccessModule('hr', 'manager', 'editor');
  const [data, setData] = useState(null);        // { geofence: {mode,remote,setBy,setAt}, lastPunchLocation, workSites }
  const [loadErr, setLoadErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [allSites, setAllSites] = useState(false);

  // A failed read is an error with Retry - it used to draw as On-Site with no
  // locations, a mode the person may not have (People review, 11/16/2026).
  const load = () => api.getGeofence(employee.id)
    .then(setData)
    .catch((err) => { setData(null); setLoadErr(err?.message || 'Could not load the work mode.'); });
  useEffect(() => { load(); }, [employee.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  const gf = data?.geofence || {};
  // Older payloads carry only remote; Hybrid (Neil, Oct 22) came with mode.
  const mode = gf.mode || (gf.remote ? 'remote' : 'onsite');
  const lp = data?.lastPunchLocation || null;
  const sites = data?.workSites || [];
  // Allowed sites (Charmi, Sep 29): several, any of them is on-site; none
  // picked = any company work site. Older payloads carry one workSiteId.
  const allowed = gf.workSiteIds || (gf.workSiteId ? [gf.workSiteId] : []);
  const firstName = employee.firstName || employee.first_name || 'This person';

  const saveSites = async (ids) => {
    if (busy || !canEdit) return;
    setBusy(true);
    try {
      const r = await api.setGeofence(employee.id, { work_site_ids: ids });
      setData(d => ({ ...(d || {}), geofence: r }));
      const names = sites.filter(x => ids.includes(x.id)).map(x => x.name || 'Unnamed location');
      const said = names.length > 3 ? `${names.length} of ${sites.length}` : names.join(', ');
      toastOk(ids.length ? `${firstName}'s locations: ${said}. A punch at any company location still counts as on-site.` : `${firstName} may punch from any company location.`);
    } catch (e) { toastErr(e?.message || 'Could not save the locations.'); }
    finally { setBusy(false); }
  };

  const choose = async (next) => {
    if (busy || !canEdit || next === mode) return;
    setBusy(true);
    try {
      const r = await api.setGeofence(employee.id, { mode: next });
      setData(d => ({ ...(d || {}), geofence: r }));
      toastOk({
        remote: `${firstName} is now remote - punches from anywhere are accepted.`,
        hybrid: `${firstName} is now hybrid - punches at a company location count there, anywhere else counts as remote.`,
        onsite: `${firstName} is now on-site - punches are expected at a company location.`,
      }[next]);
    } catch (e) { toastErr(e?.message || 'Could not save the work mode.'); }
    finally { setBusy(false); }
  };

  // One choice of three, and one sentence for the one picked.
  const MODES = [['onsite', 'On-Site'], ['remote', 'Remote'], ['hybrid', 'Hybrid']];
  const SAYS = {
    onsite: 'Punches are expected at a company location. A punch made somewhere else is still recorded, and flagged for the manager to review.',
    remote: 'May punch from anywhere. Nothing is flagged; at a company location the punch still counts toward that location.',
    hybrid: 'Works from their usual locations some days and remotely on others; a punch away from a location counts as remote.',
  };
  const mine = sites.filter(st => allowed.includes(st.id));

  return (
    <>
      <OvSection title="Where They Work">
        {loadErr ? <ErrorBanner message={loadErr} onRetry={() => { setLoadErr(''); load(); }} /> : !data ? <SkeletonBlocks count={3} height={40} /> : (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <Choice name="Work mode" value={mode} onChange={choose} options={MODES} disabled={!canEdit || busy} />
              {busy && <Spinner size={13} />}
            </div>
            <div style={{ fontSize: 13, color: 'var(--muted)', margin: '10px 0 0', lineHeight: 1.5, maxWidth: 640 }}>{SAYS[mode]}</div>

            {mode !== 'remote' && (
              <div style={{ marginTop: 18 }}>
                <div className="pr-fact-label">{firstName}'s Locations</div>
                {sites.length === 0 ? (
                  <div className="pr-missing">No company location is placed on the map yet, so no punch can be judged on-site. Place them in Settings &gt; Locations.</div>
                ) : (
                  <>
                    {/* Picked in one go (Neil, 12/28/2026): the list stays open, and closing it saves once. */}
                    {canEdit && (
                      <div style={{ margin: '6px 0 4px' }}>
                        <LocationsPicker options={sites} value={allowed} onCommit={saveSites} disabled={busy}
                          label={`${firstName}'s locations`} placeholder="Any company location"
                          text={mine.length ? `${mine.length} of ${sites.length} locations` : ''} />
                      </div>
                    )}
                    {mine.length === 0 && <div className="pr-missing">None picked, so any company location counts as on-site.</div>}
                    {(allSites ? mine : mine.slice(0, SITES_SHOWN)).map(st => (
                      <div key={st.id} className="pr-line">
                        <span style={{ flex: 1, minWidth: 0 }}>{st.name || 'Unnamed location'} <span style={{ color: 'var(--muted)' }}>- {st.radiusM} m fence</span></span>
                        {canEdit && <button type="button" className="pr-quiet pr-line-act" disabled={busy} onClick={() => saveSites(allowed.filter(x => x !== st.id))} aria-label={`Remove ${st.name || 'location'}`}>Remove</button>}
                      </div>
                    ))}
                    {mine.length > SITES_SHOWN && (
                      <button type="button" className="pr-quiet" style={{ marginTop: 8 }} aria-expanded={allSites} onClick={() => setAllSites(v => !v)}>{allSites ? 'Show Fewer' : `Show All ${mine.length}`}</button>
                    )}
                  </>
                )}
              </div>
            )}

            {(gf.setBy || lp) && (
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 14, lineHeight: 1.6 }}>
                {gf.setBy && <>Last changed by {gf.setBy}{gf.setAt ? ` on ${formatDate(gf.setAt)}` : ''}. </>}
                {lp && (
                  <>Last located punch {formatDateTime(lp.at)}{lp.workSiteName ? ` at ${lp.workSiteName}` : ''} - <a href={`https://www.google.com/maps?q=${lp.lat},${lp.lng}`} target="_blank" rel="noreferrer" className="pr-link">View on Map</a></>
                )}
              </div>
            )}
          </>
        )}
      </OvSection>

      {children}

      {data && !loadErr && (
        <OvSection title="Time Clock">
          <ClockExemptions employee={employee} ex={gf.exemptions} canEdit={canEdit}
            onSaved={g => setData(d => ({ ...(d || {}), geofence: g }))} toastOk={toastOk} toastErr={toastErr} />
        </OvSection>
      )}
    </>
  );
}
