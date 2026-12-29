// HR > Incidents (Neil, 12/07/2026): Corrective Action. One sentence of what
// is waiting, the queues as words, and one row per case - the employee, what
// happened, when, and where it stands in the row's own line (the 11/17 rule:
// hairlines, no tiles, no pills). "+ New" starts a report.
//
// Who sees what is the server's (backend/hr_incidents.py): HR for the
// employee's company sees every case there; a manager sees their reporting
// line's and their own reports; a draft is its writer's alone.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRight, FilePlus, Search } from 'lucide-react';
import { api } from '../api';
import { ModuleActions } from '../components/ModuleTabs';
import NewButton from '../components/NewButton';
import { LoadingState } from '../components/AsyncState';
import { Avatar } from '../tasks/components';
import IncidentForm from './IncidentForm';
import IncidentCase from './IncidentCase';
import { ERR, QUEUES, TONE, day, inQueue, summarySentence } from './lib';

function QueueBar({ rows, queue, onPick }) {
  const shown = QUEUES.filter((q) => q.key === 'open' || q.key === 'closed' || rows.some((r) => inQueue(r, q.key)));
  return (
    <div role="tablist" aria-label="Queues" className="scroll-tabs nx-inc-queues">
      {shown.map((q) => {
        const n = q.key === 'closed' ? 0 : rows.filter((r) => inQueue(r, q.key)).length;
        const late = q.key === 'followup' || (q.key === 'mine' && rows.some((r) => r.waitsOnMe && r.state.tone === 'late'));
        return (
          <button key={q.key} type="button" role="tab" aria-selected={queue === q.key} className="nx-inc-queue" onClick={() => onPick(q.key)}>
            {q.label}{n ? <span className={`nx-inc-queue-n${late ? ' is-late' : ''}`}>{n}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

// One case: who, what happened, where it stands - and, when it is the reader's move, what that move is.
function Row({ r, onOpen }) {
  const who = [r.employee.jobTitle, r.employee.site].filter(Boolean).join(' - ');
  return (
    <button type="button" onClick={() => onOpen(r.id)} data-testid="incident-row" className="nx-inc-row">
      <span className="nx-inc-cell nx-inc-who">
        <Avatar email={r.employee.email} name={r.employee.name} size={32} card={false} />
        <span style={{ minWidth: 0 }}>
          <span className="nx-inc-l1 is-strong">{r.employee.name}</span>
          {who && <span className="nx-inc-l2">{who}</span>}
        </span>
      </span>
      <span className="nx-inc-cell">
        <span className="nx-inc-l1">{r.itemLabel || 'Not picked yet'}</span>
        <span className="nx-inc-l2">{[day(r.incidentDate), r.caseNo, r.mine ? 'your report' : `by ${r.reportedByName}`].filter(Boolean).join(' - ')}</span>
      </span>
      <span className="nx-inc-cell">
        <span className="nx-inc-l1 is-strong" style={{ color: TONE[r.state.tone] }}>{r.state.text}</span>
        {r.waitsOnMe && <span className="nx-inc-l2 is-mine">Waiting on you: {r.waitsOnMe.charAt(0).toLowerCase() + r.waitsOnMe.slice(1)}</span>}
      </span>
      <ChevronRight size={16} aria-hidden="true" className="nx-inc-go" />
    </button>
  );
}

export default function IncidentsPage({ openId = '', personId = '', onOpened, toastOk, toastErr }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [queue, setQueue] = useState('');
  const [q, setQ] = useState('');
  const [person, setPerson] = useState(personId);
  const [caseId, setCaseId] = useState('');
  const [form, setForm] = useState(null);       // { existing?, prefill? }

  const load = useCallback(() => api.incidents(person)
    .then((d) => { setData(d); setErr(''); })
    .catch((e) => setErr(e?.message || 'Could not load incidents')), [person]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (openId) { setCaseId(openId); onOpened?.(); } }, [openId]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPerson(personId); }, [personId]);

  const rows = useMemo(() => data?.rows || [], [data]);
  const active = queue || (rows.some((r) => r.waitsOnMe) ? 'mine' : 'open');
  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((r) => inQueue(r, active)).filter((r) => words.every((w) =>
      `${r.employee.name} ${r.caseNo} ${r.itemLabel} ${r.categoryLabel} ${r.employee.site} ${r.state.text} ${r.reportedByName}`.toLowerCase().includes(w)));
  }, [rows, active, q]);
  const sentence = summarySentence(rows);
  const mine = rows.filter((r) => r.waitsOnMe).length;
  const personName = person ? rows[0]?.employee?.name : '';

  return (
    <div className="nx-inc">
      {/* One line under the tabs (round 3): the sentence, ending in + New. */}
      <ModuleActions>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1, minWidth: 0, order: 0 }}>
          <p className="nx-inc-lead" style={{ margin: 0, flex: 1, minWidth: 0 }}>
            {!data ? '' : <>
              {mine ? <strong>{mine} waiting on you. </strong> : null}
              {sentence ? `${sentence[0].toUpperCase()}${sentence.slice(1)}.` : rows.length ? 'Nothing is waiting.' : 'No incidents yet.'}
              {person && (
                <span className="is-quiet">
                  {' '}Showing {personName || 'one person'}.{' '}
                  <button type="button" className="link-btn" style={{ marginTop: 0, color: 'var(--wk-brand-ink)' }} onClick={() => setPerson('')}>Show Everyone</button>
                </span>
              )}
            </>}
          </p>
          <NewButton testId="incident-new" title="Report an incident"
            items={[{ key: 'incident', label: 'Incident', hint: 'Attendance, conduct or performance', Icon: FilePlus }]}
            onPick={() => setForm({})} />
        </div>
      </ModuleActions>

      {err ? <div style={ERR}>{err}</div> : !data ? <LoadingState label="Loading incidents" /> : (
        <>
          <div className="nx-inc-bar">
            <QueueBar rows={rows} queue={active} onPick={setQueue} />
            <div className="nx-inc-search">
              <Search size={14} aria-hidden="true" />
              <input className="form-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, case or item" aria-label="Search incidents" />
            </div>
          </div>
          {shown.length ? (
            <>
              <div className="nx-inc-head" aria-hidden="true"><span>Employee</span><span>What Happened</span><span>Where It Stands</span><span /></div>
              <div role="list" aria-label="Incidents">{shown.map((r) => <Row key={r.id} r={r} onOpen={setCaseId} />)}</div>
            </>
          ) : (
            <div className="nx-inc-empty">
              {q.trim() ? <>Nothing matches &quot;{q.trim()}&quot; here.</>
                : rows.length ? 'Nothing in this queue.'
                  : <><strong>No incidents yet</strong>When something happens at a site, use + New to write it down. You issue the notice yourself; a few kinds go to HR first, and the sheet tells you when.</>}
            </div>
          )}
        </>
      )}

      {form && (
        <IncidentForm existing={form.existing} prefill={form.prefill} toastOk={toastOk} toastErr={toastErr}
          onClose={() => { setForm(null); load(); }}
          onSaved={(saved, opts) => { load(); if (!opts?.keepOpen) { setForm(null); setCaseId(saved.id); } }} />
      )}
      {caseId && !form && (
        <IncidentCase key={caseId} id={caseId} toastOk={toastOk} toastErr={toastErr}
          onClose={() => setCaseId('')} onChanged={load} onOpenCase={setCaseId}
          onEdit={(c) => setForm({ existing: c })} />
      )}
    </div>
  );
}
