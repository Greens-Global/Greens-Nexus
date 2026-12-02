import { useState } from 'react';
import { ChevronDown, ChevronRight, Upload } from 'lucide-react';
import { api } from '../api';
import HoldButton, { HOLD_MAJOR_MS } from '../ui/HoldButton';

// People > Time > Payroll > SwipeClock History (12/01/2026). The whole of
// SwipeClock, one person at a time, from the file made of its own reports
// (routers/time_history.py has the rules). Super Administrators only. Check
// First writes nothing; Load stops at the first refusal and says who.

const hrs = (m) => `${Math.floor(m / 60).toLocaleString('en-US')}:${String(m % 60).padStart(2, '0')}`;

export default function TimeHistoryLoad() {
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState(null);
  const [err, setErr] = useState('');
  const [run, setRun] = useState(null);      // { dry, done, rows, over, stopped }
  const read = async (file) => {
    setErr(''); setRun(null); setPeople(null);
    if (!file) return;
    try {
      const d = JSON.parse(await file.text());
      if (!Array.isArray(d?.people) || !d.people.length) throw new Error('no people');
      setPeople(d.people);
    } catch { setErr('That is not a SwipeClock history file.'); }
  };
  const go = async (dry) => {
    const rows = [];
    setRun({ dry, done: 0, rows, over: false });
    for (const p of people) {
      try {
        rows.push({ name: p.name, ...(await api.timeHistoryLoad({ dry_run: dry, person: p.person, days: p.days })) });
      } catch (e) {
        rows.push({ name: p.name, error: e?.message || 'Refused.' });
        if (!dry) { setRun({ dry, done: rows.length - 1, rows: [...rows], over: true, stopped: p.name }); return; }
      }
      setRun({ dry, done: rows.length, rows: [...rows], over: rows.length === people.length });
    }
  };
  const busy = !!run && !run.over;
  const ok = (run?.rows || []).filter((r) => !r.error);
  const bad = (run?.rows || []).filter((r) => r.error);
  const sum = (k) => ok.reduce((n, r) => n + (r[k] || 0), 0);
  return (
    <section aria-label="SwipeClock History" style={{ marginTop: 18, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 0, padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />} SwipeClock History
        <span style={{ fontWeight: 400, color: 'var(--muted)' }}>Load past employees and their hours from SwipeClock.</span>
      </button>
      {open && (
        <div style={{ display: 'grid', gap: 12, padding: '12px 0', fontSize: 13 }}>
          <label>History file <input type="file" accept=".json" aria-label="History file" disabled={busy} onChange={(e) => read(e.target.files?.[0])} /></label>
          {err && <div role="alert" style={{ color: 'hsl(var(--color-red))' }}>{err}</div>}
          {people && <div>{people.length} people, {people.reduce((n, p) => n + p.days.length, 0).toLocaleString('en-US')} days in the file.</div>}
          {people && (
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="secondary-btn" disabled={busy} onClick={() => go(true)}>Check First</button>
              <HoldButton label="Hold to Load Into Nexus" doneLabel="Loading" holdMs={HOLD_MAJOR_MS} icon={Upload} disabled={busy || !run?.dry || !run.over || bad.length > 0}
                fallbackMessage="Load this history into Nexus?" onConfirm={() => { go(false); }} />
            </div>
          )}
          {run && (
            <div role="status">
              {run.dry ? 'Checked' : 'Loaded'} {run.done} of {people.length}: {ok.filter((r) => r.created).length} new people, {ok.filter((r) => r.restored).length} back as left, {sum('days').toLocaleString('en-US')} days, {hrs(sum('minutes'))} hours, {ok.reduce((n, r) => n + (r.skipped || []).length, 0).toLocaleString('en-US')} days already in Nexus or left alone.
              {run.stopped && ` Stopped at ${run.stopped}.`}
              {run.over && !bad.length && (run.dry ? ' Nothing was written.' : ' Done.')}
            </div>
          )}
          {bad.map((r) => <div key={r.name} style={{ color: 'hsl(var(--color-red))' }}>{r.name}: {r.error}</div>)}
        </div>
      )}
    </section>
  );
}
