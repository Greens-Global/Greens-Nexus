// Who changed what on the job (Neil, 12/29/2026). The server has always kept
// a row for every change - a target finish that moved, a budget line or a
// commitment given a new amount and why, a draw, a change order applied -
// and nothing showed them: a reason was asked for and could never be read
// again. This is that record, newest first, in the server's own words (US
// dates; dollars only for the people who may see the job's cost), for the
// job's managers. The History tab reads the whole job; a record's sheet (a
// commitment, a budget line) lists its own rows through <RecordHistory>.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState';
import { formatDateTime } from '../../lib/datetime';
import '../construction.css';

const PAGE = 50;
const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };

function Rows({ rows }) {
  return rows.map((r) => (
    <div key={r.id} className="cj-row" data-history-row={r.id} style={{ alignItems: 'flex-start' }}>
      <span className="cj-row-main">{r.text}</span>
      <span className="cj-row-end" style={{ textAlign: 'right' }}>{[r.actorName, formatDateTime(r.at, '')].filter(Boolean).join(' · ')}</span>
    </div>
  ));
}

// One reader for both: the first page, then older ones on request; an answer
// that lands after the job (or the record) changed is dropped. `refresh`
// (a save on the sheet) reads again, the rows staying on screen meanwhile.
function useHistory(jobId, entityId, limit, refresh = '') {
  const [state, setState] = useState({ key: '', rows: null, more: false, error: '' });
  const [older, setOlder] = useState(false);
  const [nonce, setNonce] = useState(0);
  const key = `${jobId}:${entityId}`;
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getJobActivity(jobId, { limit, entityId }))
      .then((d) => { if (live) setState({ key, rows: d?.rows || [], more: !!d?.more, error: '' }); })
      .catch((e) => { if (live) setState((s) => ({ key, rows: s.key === key ? s.rows : null, more: false, error: e?.message || 'Could not read the history.' })); });
    return () => { live = false; };
  }, [jobId, entityId, limit, key, refresh, nonce]);
  const mine = state.key === key ? state : { key, rows: null, more: false, error: '' };
  const showOlder = async () => {
    const last = (mine.rows || [])[(mine.rows || []).length - 1];
    if (!last || older) return;
    setOlder(true);
    try {
      const d = await api.getJobActivity(jobId, { limit, entityId, before: last.at });
      setState((s) => (s.key === key ? { ...s, rows: [...(s.rows || []), ...(d?.rows || [])], more: !!d?.more } : s));
    } catch (e) { setState((s) => (s.key === key ? { ...s, error: e?.message || 'Could not read the history.' } : s)); }
    setOlder(false);
  };
  return { ...mine, older, showOlder, reload: () => setNonce((n) => n + 1) };
}

/** A record's own history, under its form: nothing while it reads, nothing when it has none or may not be read. */
export function RecordHistory({ jobId, entityId, refresh = '' }) {
  const h = useHistory(jobId, entityId, 20, refresh);
  if (!entityId || !(h.rows || []).length) return null;
  return (
    <section aria-label="History" data-record-history={entityId} style={{ marginTop: 20, flexShrink: 0 }}>
      <h3 className="cj-h">History</h3>
      <Rows rows={h.rows} />
      {h.more && <div className="cj-row"><button type="button" className="cj-link" disabled={h.older} onClick={h.showOlder}>Show Older</button></div>}
    </section>
  );
}

export default function HistoryTab({ project }) {
  const h = useHistory(project.id, '', PAGE);
  if (h.error && !h.rows) return <ErrorBanner message={h.error} onRetry={h.reload} />;
  if (!h.rows) return <SkeletonBlocks count={5} height={40} borderRadius={8} />;
  return (
    <section aria-label="History" data-job-history="">
      <p className="cj-say" style={{ margin: '0 0 12px' }}>
        {h.rows.length ? 'Every change to the job, newest first: who made it, when, and the reason they gave.' : 'Nothing has been changed on this job yet.'}
      </p>
      <Rows rows={h.rows} />
      {h.error && <div role="alert" className="cj-bad" style={quiet}>{h.error}</div>}
      {h.more && <div className="cj-row"><button type="button" className="cj-link" disabled={h.older} onClick={h.showOlder}>{h.older ? 'Reading…' : 'Show Older'}</button></div>}
    </section>
  );
}
