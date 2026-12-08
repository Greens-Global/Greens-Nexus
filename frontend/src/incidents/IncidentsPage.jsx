// HR > Incidents (Neil, 12/07/2026): Corrective Action. One sentence of what
// is waiting, the queues as words, and one row per case - the employee, what
// happened, when, and where it stands in the row's own line (the 11/17 rule:
// hairlines, no tiles, no pills). "+ New" starts a report.
//
// Who sees what is the server's (backend/hr_incidents.py): HR for the
// employee's company sees every case there; a manager sees their reporting
// line's and their own reports; a draft is its writer's alone.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FilePlus, Search } from 'lucide-react';
import { api } from '../api';
import { ModuleActions } from '../components/ModuleTabs';
import NewButton from '../components/NewButton';
import { LoadingState } from '../components/AsyncState';
import { FS } from '../lib/typeScale';
import IncidentForm from './IncidentForm';
import IncidentCase from './IncidentCase';
import { BODY, ERR, HAIR, HINT, QUEUES, TONE, day, inQueue, summarySentence } from './lib';

function QueueBar({ rows, queue, onPick }) {
  const shown = QUEUES.filter((q) => q.key === 'open' || q.key === 'closed' || rows.some((r) => inQueue(r, q.key)));
  return (
    <div role="tablist" aria-label="Queues" className="scroll-tabs" style={{ display: 'flex', gap: 18, borderBottom: '1px solid var(--line)', marginBottom: 4 }}>
      {shown.map((q) => {
        const n = q.key === 'closed' ? 0 : rows.filter((r) => inQueue(r, q.key)).length;
        const late = q.key === 'followup' || (q.key === 'mine' && rows.some((r) => r.waitsOnMe && r.state.tone === 'late'));
        const on = queue === q.key;
        return (
          <button key={q.key} type="button" role="tab" aria-selected={on} onClick={() => onPick(q.key)}
            style={{ background: 'none', border: 0, padding: '8px 0', cursor: 'pointer', fontSize: FS.body, whiteSpace: 'nowrap',
              fontWeight: on ? 700 : 500, color: on ? 'var(--ink)' : 'var(--muted)',
              boxShadow: on ? 'inset 0 -2px 0 var(--wk-brand)' : 'none' }}>
            {q.label}{n ? <span style={{ marginLeft: 6, color: late && n ? 'hsl(var(--color-red))' : 'inherit', fontWeight: 600 }}>{n}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function Row({ r, onOpen }) {
  return (
    <button type="button" onClick={() => onOpen(r.id)} data-testid="incident-row"
      style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 1.1fr) minmax(200px, 1.4fr) minmax(220px, 1.3fr)', gap: 16,
        width: '100%', textAlign: 'left', background: 'none', border: 0, ...HAIR, padding: '12px 4px', cursor: 'pointer', alignItems: 'baseline' }}
      className="nx-incident-row">
      <span style={{ minWidth: 0 }}>
        <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>{r.employee.name}</span>
        <span style={{ ...HINT, display: 'block' }}>{[r.employee.jobTitle, r.employee.site].filter(Boolean).join(' - ')}</span>
      </span>
      <span style={{ minWidth: 0 }}>
        <span style={{ ...BODY, display: 'block' }}>{r.itemLabel || 'Not picked yet'}</span>
        <span style={{ ...HINT, display: 'block' }}>{[day(r.incidentDate), r.caseNo, r.mine ? 'your report' : `by ${r.reportedByName}`].filter(Boolean).join(' - ')}</span>
      </span>
      <span style={{ minWidth: 0 }}>
        <span style={{ ...BODY, fontWeight: 600, color: TONE[r.state.tone], display: 'block' }}>{r.state.text}</span>
        {r.waitsOnMe && <span style={{ ...HINT, display: 'block' }}>Waiting on you: {r.waitsOnMe.toLowerCase()}</span>}
      </span>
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
    <div>
      <ModuleActions>
        <NewButton testId="incident-new" title="Report an incident"
          items={[{ key: 'incident', label: 'Incident', hint: 'Attendance, conduct or performance', Icon: FilePlus }]}
          onPick={() => setForm({})} />
      </ModuleActions>

      {err ? <div style={ERR}>{err}</div> : !data ? <LoadingState label="Loading incidents" /> : (
        <>
          <div style={{ ...BODY, fontSize: FS.read, margin: '4px 0 12px' }}>
            {mine ? <strong style={{ fontWeight: 600 }}>{mine} waiting on you. </strong> : null}
            {sentence ? `${sentence[0].toUpperCase()}${sentence.slice(1)}.` : rows.length ? 'Nothing is waiting.' : ''}
            {person && (
              <span style={{ color: 'var(--muted)' }}>
                {' '}Showing {personName || 'one person'}.{' '}
                <button type="button" className="link-btn" style={{ marginTop: 0, color: 'var(--wk-brand-ink)' }} onClick={() => setPerson('')}>Show Everyone</button>
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 260 }}><QueueBar rows={rows} queue={active} onPick={setQueue} /></div>
            <div style={{ position: 'relative', width: 260, marginBottom: 6 }}>
              <Search size={14} aria-hidden="true" style={{ position: 'absolute', left: 10, top: 10, color: 'var(--muted)' }} />
              <input className="form-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, case or item"
                aria-label="Search incidents" style={{ paddingLeft: 30 }} />
            </div>
          </div>
          {shown.length ? (
            <div role="list" aria-label="Incidents">{shown.map((r) => <Row key={r.id} r={r} onOpen={setCaseId} />)}</div>
          ) : (
            <div style={{ ...HINT, fontSize: FS.body, padding: '28px 4px' }}>
              {rows.length ? 'Nothing here.' : 'No incidents yet. When something happens at a site, use + New to write it down - HR reviews every report before anything goes to the employee.'}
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
