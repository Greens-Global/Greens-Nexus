// Settings > Operations > Cubby Tasks (Neil, Oct 30 2026): Cubby's tasks come
// into Nexus Tasks after each 15-minute Cubby sync - each facility's into the
// project picked here, a task assigned to people in Cubby to those people -
// and a Cubby task completed or reopened in Nexus is sent back to Cubby,
// behind its own switch (off by default - Visesh, Oct 20-21 2026: nothing is
// written to Cubby unless a switch under Settings says so). Server side:
// backend/cubby_tasks.py, routers/cubby_tasks.py.
//
// Settings saves one way (Oct 23 2026): the switches and each facility's
// project select save on change, with a toast. No Save row - there is no
// typed field here.
//
// Store managers (Neil, 12/09/2026): a Cubby task with nobody in Nexus to
// do it - assigned to nobody, or to staff with no Nexus account (a team's task
// goes to everyone on the team, Neil, 12/14/2026) -
// goes to the facility's store manager picked here; with none picked it waits
// and is counted. Picked from the curated People list only.
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../api';
import { ErrorBanner, SkeletonBlocks, Spinner } from '../components/AsyncState';
import { SettingCard, SettingRow, SwitchRow } from '../components/settings/SettingsUI';
import { formatDateTime } from '../lib/datetime';
import { dialog } from '../ui/dialog';

const note = { fontSize: 13, color: 'var(--muted)', lineHeight: 1.6 };

export default function CubbyTasksSettings({ toastOk, toastErr }) {
  const [state, setState] = useState({ status: 'loading', data: null });
  const [busy, setBusy] = useState([]);          // the controls saving now: 'on' | 'close' | 'edit' | 'sync' | a facility id
  const queue = useRef(Promise.resolve());       // one save at a time, in order: each answer is the whole screen
  const [people, setPeople] = useState([]);
  const load = useCallback(async () => {
    try { setState({ status: 'ready', data: await api.getCubbyTaskSettings() }); } catch (err) {
      console.error('Cubby Tasks settings: could not load', err);
      setState({ status: 'error', data: null });
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    let alive = true;
    api.getPeopleDirectory().then((rows) => {
      if (!alive) return;
      const list = (Array.isArray(rows) ? rows : [])
        .filter((p) => p.email && (p.status || 'active') !== 'left')
        .map((p) => ({ email: (p.email || '').toLowerCase(), name: p.name || p.email }))
        .sort((a, b) => a.name.localeCompare(b.name));
      setPeople(list);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  if (state.status === 'loading') return <SkeletonBlocks count={3} height={44} borderRadius={10} />;
  if (state.status === 'error') return <ErrorBanner message="Couldn't load the Cubby Tasks settings." onRetry={load} />;
  const s = state.data;
  const canEdit = !!s.canEdit;

  const working = (key, run) => {
    setBusy((b) => [...b, key]);
    queue.current = queue.current.then(run).finally(() => setBusy((b) => b.filter((k) => k !== key)));
  };
  const save = (key, patch, okText) => working(key, async () => {
    try {
      setState({ status: 'ready', data: await api.saveCubbyTaskSettings(patch) });
      toastOk?.(okText);
    } catch (err) {
      console.error('Cubby Tasks settings: could not save', err);
      toastErr?.(err?.message || 'That could not be saved.');
    }
  });
  const flipOn = (next) => save('on', { on: next }, next ? 'Cubby Tasks is on' : 'Cubby Tasks is off');
  const flipClose = async (next) => {
    if (next && !(await dialog.confirm('Close tasks in Cubby from Nexus? When someone completes or reopens a Cubby task in Nexus, Nexus will do the same in Cubby.', { title: 'Close Tasks in Cubby?', confirmText: 'Turn On' }))) return;
    save('close', { closeInCubby: next }, next ? 'Close Tasks in Cubby is on' : 'Close Tasks in Cubby is off');
  };
  const flipEdit = async (next) => {
    if (next && !(await dialog.confirm('Send edits to Cubby from Nexus? When someone changes the description or due date of a Cubby task in Nexus, Nexus will make the same change in Cubby. Earlier edits are not sent.', { title: 'Send Edits to Cubby?', confirmText: 'Turn On' }))) return;
    save('edit', { editInCubby: next }, next ? 'Send Edits to Cubby is on' : 'Send Edits to Cubby is off');
  };
  // A pick sends its own facility only: two quick picks both stay.
  const pickProject = (facilityId, projectId) => {
    const fac = s.facilities.find((f) => f.id === facilityId);
    const proj = s.projectOptions.find((p) => p.id === projectId);
    save(facilityId, { projectsFor: { [facilityId]: projectId } }, proj ? `${facName(fac)} tasks go to ${proj.name}` : `${facName(fac)} tasks are skipped`);
  };
  const pickManager = (facilityId, email) => {
    const fac = s.facilities.find((f) => f.id === facilityId);
    const who = people.find((p) => p.email === email);
    save(`sm:${facilityId}`, { managersFor: { [facilityId]: email } }, who ? `${facName(fac)} store manager is ${who.name}` : `${facName(fac)} has no store manager`);
  };
  const syncNow = () => working('sync', async () => {
    try {
      const r = await api.runCubbyTaskSync();
      setState({ status: 'ready', data: r });
      const run = r.run || {};
      toastOk?.(run.status === 'off' ? 'Cubby Tasks is off' : `Synced: ${run.created || 0} new, ${run.updated || 0} updated, ${run.completedFromCubby || 0} completed from Cubby`);
    } catch (err) {
      console.error('Cubby Tasks: sync failed', err);
      toastErr?.(err?.message || 'The sync could not run.');
    }
  });

  const run = s.lastRun || {};
  const unmapped = Object.entries(run.unmapped || {});
  const noManager = Object.entries(run.noStoreManager || {});
  const unmatched = Object.entries(run.unmatchedPeople || {});
  const facById = Object.fromEntries((s.facilities || []).map((f) => [f.id, f]));

  return (
    <div data-testid="cubby-tasks-settings" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <SettingCard>
        <SwitchRow id="cubby-tasks-on" title="Bring Cubby Tasks Into Nexus" checked={!!s.on} onChange={flipOn}
          disabled={!canEdit || busy.includes('on')}
          desc="After each Cubby sync (every 15 minutes), every open Cubby task becomes a task in the facility's project below, linked to Cubby. A task assigned to people in Cubby goes to those people; one assigned to a team goes to everyone on that team in Cubby, until somebody takes it; one assigned to nobody, or to someone with no Nexus account, goes to the facility's store manager. Each task names who made it in Cubby, or Cubby itself for a task Cubby raised. Notes typed on the task in Cubby arrive as comments. Tasks made in Nexus never go to Cubby.">
          {s.on && !s.warehouseConfigured && (
            <p className="ops-note" role="status" style={{ margin: 0, color: 'var(--warn-fg)' }}>
              This server is not connected to Cubby&apos;s reporting warehouse (CUBBY_BQ_CREDENTIALS_JSON), which is where Cubby says
              who a task is assigned to. Until an administrator connects it, every Cubby task lands in its facility&apos;s project with no assignee.
            </p>
          )}
        </SwitchRow>
        <SwitchRow id="cubby-tasks-close" title="Close Tasks in Cubby" checked={!!s.closeInCubby} onChange={flipClose}
          disabled={!canEdit || busy.includes('close')}
          desc="Off (the default): completing a Cubby task in Nexus changes nothing in Cubby - a manager closes it there too. On: a Cubby task completed or reopened in Nexus is completed or reopened in Cubby within a minute. Needs the Manager-role Cubby key.">
          {s.closeInCubby && s.writesHere === false && (
            <p className="ops-note" role="status" style={{ margin: 0, color: 'var(--warn-fg)' }}>
              This is a test copy of Nexus, so no task is closed in Cubby from here. Only the production site does that.
            </p>
          )}
          {s.closeInCubby && s.writesHere !== false && !s.writeConfigured && (
            <p className="ops-note" role="status" style={{ margin: 0, color: 'var(--warn-fg)' }}>
              This server has no Cubby key ({s.writeKeyEnv} or CUBBY_API_KEY), so nothing is sent until an administrator adds it
              in the API&apos;s app settings. Completions wait in the queue meanwhile.
            </p>
          )}
        </SwitchRow>
        <SwitchRow id="cubby-tasks-edit" title="Send Edits to Cubby" checked={!!s.editInCubby} onChange={flipEdit}
          disabled={!canEdit || busy.includes('edit')}
          desc="Off (the default): a description or due date changed in Nexus stays in Nexus. On: it is changed in Cubby within a minute, the description as plain text. Titles, comments and assignees are never sent. Cubby does not accept a due date in the past.">
          {s.editInCubby && s.writesHere === false && (
            <p className="ops-note" role="status" style={{ margin: 0, color: 'var(--warn-fg)' }}>
              This is a test copy of Nexus, so no edits are sent from here. Only the production site sends them.
            </p>
          )}
          {s.editInCubby && s.writesHere !== false && !s.writeConfigured && (
            <p className="ops-note" role="status" style={{ margin: 0, color: 'var(--warn-fg)' }}>
              This server has no Cubby key ({s.writeKeyEnv} or CUBBY_API_KEY), so edits wait until an administrator adds it.
            </p>
          )}
        </SwitchRow>
      </SettingCard>

      <div>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>Where Each Facility&apos;s Tasks Go</div>
        <SettingCard>
          {(s.facilities || []).length === 0 && (
            <SettingRow title="No facilities yet" desc="The facility list fills in after the first Cubby sync." />
          )}
          {(s.facilities || []).map((f) => (
            <SettingRow key={f.id} title={facName(f)} desc={f.internalName && f.internalName !== f.name ? f.name : undefined}
              control={(
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <select className="form-select" aria-label={`Project for ${facName(f)}`} value={(s.projects || {})[f.id] || ''}
                    disabled={!canEdit || busy.includes(f.id)} onChange={(e) => pickProject(f.id, e.target.value)} style={{ minWidth: 220 }}>
                    <option value="">Skip this facility</option>
                    {(s.projectOptions || []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <select className="form-select" aria-label={`Store manager for ${facName(f)}`} value={(s.managers || {})[f.id] || ''}
                    disabled={!canEdit || busy.includes(`sm:${f.id}`)} onChange={(e) => pickManager(f.id, e.target.value)} style={{ minWidth: 200 }}>
                    <option value="">No store manager</option>
                    {(s.managers || {})[f.id] && !people.some((p) => p.email === s.managers[f.id]) && (
                      <option value={s.managers[f.id]}>{s.managers[f.id]}</option>
                    )}
                    {people.map((p) => <option key={p.email} value={p.email}>{p.name}</option>)}
                  </select>
                </div>
              )} />
          ))}
        </SettingCard>
        <p style={{ ...note, margin: '8px 0 0' }}>
          The store manager gets every task with no team and nobody in Nexus to do it; once Cubby assigns someone, they take over.
          Teams are kept in Cubby: whoever is added to or taken off a team there follows here at the next sync.
          Team and store manager tasks send no email of their own - each person&apos;s Daily Briefing lists them together, one line per store.
          A facility set to Skip, or a task with no store manager to go to, waits and is counted in the run below, never guessed.
          The project&apos;s owner only decides which company&apos;s side the tasks land on - they are never named as the creator.
        </p>
      </div>

      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
          <div style={{ fontSize: 13, fontWeight: 700, flex: 1 }}>Last Run</div>
          {canEdit && (
            <button type="button" className="secondary-btn" onClick={syncNow} disabled={!s.on || busy.includes('sync')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
              {busy.includes('sync') ? <Spinner size={13} /> : <RefreshCw size={13} />} Sync Now
            </button>
          )}
        </div>
        <SettingCard>
          <div className="nx-set-row" data-testid="cubby-tasks-run" style={note}>
            {!run.at && <span>No run yet{s.on ? ' - the next Cubby sync starts one.' : '.'}</span>}
            {run.at && (
              <>
                <div style={{ color: 'var(--ink)', fontWeight: 600 }}>
                  {formatDateTime(run.at)} - {run.status === 'failed' ? 'failed' : run.status === 'partial' ? 'finished with errors' : 'finished'}
                  {run.trigger === 'manual' ? ' (Sync Now)' : ''}
                </div>
                {run.error && <div style={{ color: 'var(--danger-fg, #b91c1c)' }}>{run.error}</div>}
                {run.status !== 'failed' && (
                  <div>
                    {run.open || 0} open in Cubby · {run.created || 0} new in Nexus · {run.updated || 0} updated · {run.reassigned || 0} reassigned ·{' '}
                    {run.completedFromCubby || 0} completed from Cubby · {run.reopenedFromCubby || 0} reopened from Cubby
                  </div>
                )}
                {run.warehouse && run.warehouse !== 'ok' && <div>Assignees not read: {run.warehouse}.</div>}
                {run.notesWarehouse && run.notesWarehouse !== 'ok' && <div>Notes not read: {run.notesWarehouse}.</div>}
                {run.teamsWarehouse && run.teamsWarehouse !== 'ok' && (
                  <div>Teams not read: {run.teamsWarehouse}. New team tasks go to the store manager meanwhile.</div>
                )}
                {Object.entries(run.teams || {}).map(([team, t]) => (
                  <div key={team}>
                    {team} team in Cubby: {t.people} {t.people === 1 ? 'person' : 'people'} in Nexus
                    {(t.noAccount || []).length > 0 && `, no Nexus account for ${t.noAccount.join(', ')}`}.
                  </div>
                ))}
                {run.toTeam > 0 && <div>{run.toTeam} given to a whole team.</div>}
                {run.warehouseGaps && <div>Read without: {run.warehouseGaps}.</div>}
                {unmapped.length > 0 && (
                  <div>Skipped, no project picked: {unmapped.map(([fid, n]) => `${facName(facById[fid]) || fid} (${n})`).join(', ')}.</div>
                )}
                {noManager.length > 0 && (
                  <div>Waiting, no store manager picked: {noManager.map(([fid, n]) => `${facName(facById[fid]) || fid} (${n})`).join(', ')}.</div>
                )}
                {(run.toStoreManager || 0) + (run.creatorsFixed || 0) > 0 && (
                  <div>
                    {run.toStoreManager || 0} given to a store manager
                    {run.creatorsFixed ? ` · ${run.creatorsFixed} older ${run.creatorsFixed === 1 ? 'task' : 'tasks'} now name who made ${run.creatorsFixed === 1 ? 'it' : 'them'} in Cubby` : ''}.
                  </div>
                )}
                {(run.noCreator || []).length > 0 && (
                  <div>No one to create tasks as for: {run.noCreator.map((fid) => facName(facById[fid]) || fid).join(', ')} - give the project an owner who is in the directory.</div>
                )}
                {unmatched.length > 0 && (
                  <div>Assigned in Cubby to people with no Nexus account: {unmatched.map(([n, c]) => `${n} (${c})`).join(', ')}.</div>
                )}
                {(run.errors || []).length > 0 && (
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }} data-testid="cubby-tasks-errors">
                    {run.errors.slice(0, 10).map((e, i) => <li key={i}>{e}</li>)}
                  </ul>
                )}
              </>
            )}
            <div style={{ marginTop: 6 }}>
              {s.linked || 0} Cubby {s.linked === 1 ? 'task' : 'tasks'} linked, {s.linkedOpen || 0} open.
              {s.pending > 0 && ` ${s.pending} ${s.pending === 1 ? 'change' : 'changes'} waiting to go to Cubby${s.closeInCubby ? '' : ' (Close Tasks in Cubby is off)'}.`}
              {s.pendingEdits > 0 && ` ${s.pendingEdits} ${s.pendingEdits === 1 ? 'task has edits' : 'tasks have edits'} not in Cubby yet${s.editInCubby ? '' : ' (Send Edits to Cubby is off)'}.`}
              {s.stuck > 0 && ` ${s.stuck} ${s.stuck === 1 ? 'has' : 'have'} stopped retrying - see the errors below.`}
            </div>
            {(s.pendingErrors || []).length > 0 && (
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }} data-testid="cubby-tasks-push-errors">
                {s.pendingErrors.map((e, i) => <li key={i}>{e.title}: {e.error} (tried {e.attempts}×)</li>)}
              </ul>
            )}
          </div>
        </SettingCard>
      </div>

      {!canEdit && (
        <p className="ops-note" style={{ margin: 0 }}>
          You can see these settings. Only a Super Administrator, an Administrator or someone with Full access to Operations can change them.
        </p>
      )}
      {s.updatedAt && (
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>Last changed {formatDateTime(s.updatedAt)} by {s.updatedBy}</div>
      )}
    </div>
  );
}

function facName(f) {
  if (!f) return '';
  return (f.internalName || f.name || f.id || '').trim();
}
