// One daily log, read back (12/29/2026). Everything the crew captured is
// shown to whoever may read the log - the notes, the weather, each delay
// with the hours it cost, the subs on site and their people, who signed it
// and when, what the reviewer said and the photos. A reviewer used to decide
// on the notes and a photo count alone, and a submitted log could not be
// opened at all. ONE view: Daily Logs opens it as a sheet from a row, and
// the Review Queue draws the same lines inside its card.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { SkeletonBlocks } from '../components/AsyncState';
import { StatusLabel } from './StateWord';
import { formatDate, formatDateTime } from '../lib/datetime';
import { formatHoursWords } from '../lib/hoursText';
import { LOG_STATUS, TAG_COLOR, delayLabel, personName, tagLabel } from './ui';
import './construction.css';

const people = (n) => (n === 1 ? '1 person' : `${n} people`);

/** The log's photos, video and voice notes - read once the lines are on screen. */
function LogMedia({ logId, aiEnabled = false }) {
  const [state, setState] = useState({ id: '', media: null, error: '' });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getConstructionMedia(logId))
      .then((rows) => { if (live) setState({ id: logId, media: Array.isArray(rows) ? rows : [], error: '' }); })
      .catch((e) => { if (live) setState({ id: logId, media: null, error: e?.message || 'The photos could not be read.' }); });
    return () => { live = false; };
  }, [logId, nonce]);
  const retry = useCallback(() => { setState({ id: '', media: null, error: '' }); setNonce((n) => n + 1); }, []);
  const mine = state.id === logId;
  if (mine && state.error) {
    return (
      <div className="cj-row" role="alert">
        <span className="cj-row-main cj-bad">{state.error}</span>
        <button type="button" className="cj-link" onClick={retry}>Try Again</button>
      </div>
    );
  }
  if (!mine || state.media === null) return <SkeletonBlocks count={1} height={84} />;
  if (!state.media.length) return <div className="cj-row"><span className="cj-row-main cj-quiet">No photos, video or voice notes on this log.</span></div>;
  return (
    <div data-log-media="" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(84px, 1fr))', gap: 8, paddingTop: 10, borderTop: '1px solid var(--border-color)' }}>
      {state.media.map((m) => (
        <a key={m.id} href={m.egnyteWebUrl || m.url} target="_blank" rel="noreferrer"
          title={m.caption || (aiEnabled ? m.aiCaption : '') || m.description || m.kind}
          style={{ display: 'block', aspectRatio: '1', borderRadius: 8, overflow: 'hidden', backgroundColor: 'var(--bg-primary)' }}>
          {m.kind === 'photo' && m.url
            ? <img src={m.thumbnailUrl || m.url} alt={m.caption || m.description || 'Photo on this log'} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            : <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', fontSize: 12, color: 'var(--text-secondary)', textTransform: 'capitalize' }}>{m.kind}</span>}
        </a>
      ))}
    </div>
  );
}

const Line = ({ label, children }) => (
  <div className="cj-row" style={{ alignItems: 'flex-start' }}>
    <span className="cj-quiet" style={{ flex: '0 0 132px' }}>{label}</span>
    <span className="cj-row-main" style={{ flex: 1, whiteSpace: 'pre-wrap' }}>{children}</span>
  </div>
);

/** The log's lines. `names`: the job's people (email to name). `withMedia`
 *  false leaves the photos out; `withNotes` false when the caller draws the
 *  notes itself. */
export function LogDetails({ log, names, withMedia = true, withNotes = true, aiEnabled = false }) {
  const delays = (log.delays || []).filter((d) => d && d.cause);
  const subs = (log.subs || []).filter((s) => s && String(s.name || '').trim());
  const weather = [log.weather, log.temperatureF ? `${Math.round(log.temperatureF)}°F` : ''].filter(Boolean).join(', ');
  const crew = [log.crewSize ? `Crew of ${log.crewSize}` : '', log.hoursWorked ? formatHoursWords(log.hoursWorked, { compact: true }) : ''].filter(Boolean).join(', ');
  const reviewer = log.reviewedByName || personName(log.reviewedBy, names);
  return (
    <div data-log-details={log.id}>
      {withNotes && <Line label="Notes">{log.notes || <span className="cj-quiet">Nothing written.</span>}</Line>}
      {weather && <Line label="Weather">{weather}{log.weatherSource === 'forecast' ? ' (from the forecast)' : ''}</Line>}
      {crew && <Line label="Crew">{crew}</Line>}
      {delays.length > 0 && (
        <Line label="Delays">
          {delays.map((d, i) => (
            <span key={i} style={{ display: 'block' }}>
              {delayLabel(d.cause)}{Number(d.hours) > 0 ? `, ${formatHoursWords(Number(d.hours), { compact: true })} lost` : ''}{d.note ? ` - ${d.note}` : ''}
            </span>
          ))}
        </Line>
      )}
      {subs.length > 0 && (
        <Line label="Subs On Site">
          {subs.map((s, i) => (
            <span key={i} style={{ display: 'block' }}>
              {s.name}{[Number(s.headcount) > 0 ? people(Number(s.headcount)) : '', Number(s.hours) > 0 ? formatHoursWords(Number(s.hours), { compact: true }) : ''].filter(Boolean).map((t) => `, ${t}`).join('')}
            </span>
          ))}
        </Line>
      )}
      {(log.signedName || log.submittedAt) && (
        <Line label="Signed">
          {log.signedName ? `${log.signedName}${log.signedAt ? `, ${formatDateTime(log.signedAt, '')}` : ''}` : `Submitted ${formatDateTime(log.submittedAt, '')} with no typed name`}
        </Line>
      )}
      {(log.reviewNote || (log.status === 'approved' && reviewer)) && (
        <Line label={log.status === 'needs_info' ? 'Sent Back' : 'Review'}>
          {[reviewer, log.reviewedAt ? formatDateTime(log.reviewedAt, '') : ''].filter(Boolean).join(', ')}{log.reviewNote ? `${reviewer ? ': ' : ''}${log.reviewNote}` : ''}
        </Line>
      )}
      {!log.geofenceOk && log.geofenceOk !== undefined && <Line label="Location">Filed outside the jobsite's fence (advisory only).</Line>}
      {withMedia && !log.local && <LogMedia logId={log.id} aiEnabled={aiEnabled} />}
    </div>
  );
}

/** The log as a sheet from the right. */
export default function LogView({ log, project, onClose }) {
  const s = LOG_STATUS[log.status] || LOG_STATUS.draft;
  const who = log.authorName || personName(log.authorEmail, project?.names);
  return (
    <Modal title={`Daily Log - ${formatDate(log.logDate, log.logDate)}`} onClose={onClose} width={640} noguard>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
        <b style={{ fontSize: 15 }}>{project?.name}</b>
        <StatusLabel size="sm" label={s.label} color={s.color} />
        {(log.tags || []).map((t) => <StatusLabel key={t} size="sm" label={tagLabel(t)} color={TAG_COLOR[t]} />)}
        {who && <span className="cj-quiet">{who}</span>}
      </div>
      <LogDetails log={log} names={project?.names} />
    </Modal>
  );
}
