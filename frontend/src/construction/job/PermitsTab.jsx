// Permits And Inspections (rebuilt in the 12/27/2026 pass). The same records
// Closeout hands over, read the way they are worked: the ones that lapse
// first at the top, each with its note, its state in a permit's own words,
// and Edit in a sheet. The property's other permits are offered under them,
// so nobody types in a permit Nexus already has.
import { useState } from 'react';
import { api } from '../../api';
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState';
import NewButton from '../../components/NewButton';
import { Modal } from '../../tasks/components';
import { formatDate } from '../../lib/datetime';
import { clientId, useLoad } from '../lib/job';
import { daysWords } from '../lib/health';
import { dayDiff } from '../lib/registers';
import { FollowUp, RecordForm } from './HandoverRecords';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import LoadingButton from '../../ui/LoadingButton';
import '../construction.css';

const KINDS = ['permit', 'inspection'];
const SOON = 60;
const n = (c, w) => `${c} ${w}${c === 1 ? '' : 's'}`;

/** A permit's state in a permit office's words: Finaled, Expired, Issued, Applied For... */
export function permitState(r, today) {
  if (r.result === 'passed') return { word: 'Finaled', tone: 'done' };
  if (r.result === 'failed') return { word: 'Failed', tone: 'bad' };
  if (r.endOn && r.endOn < today) return { word: 'Expired', tone: 'bad' };
  if (r.result === 'pending') return { word: 'Pending', tone: '' };
  if (r.result === 'partial') return { word: 'Partly Finaled', tone: '' };
  return r.dateOn ? { word: 'Issued', tone: '' } : { word: 'Not Issued Yet', tone: '' };
}

export function permitSummary(records, today) {
  const permits = records.filter((r) => r.kind === 'permit');
  const live = permits.filter((r) => r.result !== 'passed');
  const gone = live.filter((r) => r.endOn && r.endOn < today);
  const soon = live.filter((r) => r.endOn && r.endOn >= today && dayDiff(today, r.endOn) <= SOON).sort((a, b) => a.endOn.localeCompare(b.endOn));
  const first = soon[0]?.endOn;
  const next = records.filter((r) => r.kind === 'inspection' && ['', 'pending'].includes(r.result || '') && r.dueOn >= today).sort((a, b) => a.dueOn.localeCompare(b.dueOn))[0];
  return { total: permits.length, gone: gone.length, first, same: soon.filter((r) => r.endOn === first).length, next };
}

// A note that only repeats the state or the name adds nothing to the row.
const plain = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const says = (r, word) => !!plain(r.notes) && ![plain(word), plain(r.title)].includes(plain(r.notes));

/** An inspection's state in words: its result, else where it stands - it used to read "Inspection". */
function inspectionState(r) {
  const word = { passed: 'Passed', failed: 'Failed', partial: 'Partly Passed' }[r.result];
  if (word) return { word, tone: r.result === 'failed' ? 'bad' : r.result === 'passed' ? 'done' : '' };
  return { word: r.dateOn ? 'Inspected' : r.dueOn ? 'Scheduled' : 'Not Scheduled', tone: '' };
}

const order = (a, b) => {
  const k = (r) => (r.result === 'passed' ? '9999-99' : r.endOn || r.dueOn || '9998');
  return k(a).localeCompare(k(b)) || String(a.title).localeCompare(String(b.title));
};

function When({ r, today }) {
  if (r.kind === 'inspection') return r.dateOn ? <>Inspected {formatDate(r.dateOn, r.dateOn)}</> : r.dueOn ? <>Scheduled {formatDate(r.dueOn, r.dueOn)}<div className="cj-quiet">{daysWords(dayDiff(today, r.dueOn))}</div></> : 'Not scheduled';
  if (r.result === 'passed') return '';
  if (!r.endOn) return <span className="cj-quiet">No expiration date</span>;
  const d = dayDiff(today, r.endOn);
  return <span className={d < 0 ? 'cj-bad' : undefined}>{d < 0 ? 'Expired' : 'Expires'} {formatDate(r.endOn, r.endOn)}<div className={d < 0 ? undefined : 'cj-quiet'}>{daysWords(d)}</div></span>;
}

export default function PermitsTab({ project }) {
  const { data, error, reload } = useLoad(() => api.getJobCloseout(project.id), project.id);
  const [sheet, setSheet] = useState(null);      // { kind } new, or { record }
  const [bringing, setBringing] = useState('');
  const [msg, setMsg] = useState('');
  if (error) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <SkeletonBlocks count={3} height={56} borderRadius={8} />;
  const today = project.today || '';
  const rows = (data.records || []).filter((r) => KINDS.includes(r.kind)).sort(order);
  const s = permitSummary(rows, today);
  const others = data.propertyPermits || [];
  const bring = async (list) => {
    setBringing(list.length > 1 ? 'all' : list[0].number); setMsg('');
    try {
      for (const p of list) {
        await api.addCloseoutRecord(project.id, { id: clientId('rec'), kind: 'permit', number: p.number, title: p.title, ahj: p.ahj, date_on: p.dateOn, end_on: p.endOn, notes: p.notes });
      }
    } catch (e) { setMsg(e.message || 'Could not add that permit.'); throw e; } finally { setBringing(''); reload(); }
  };
  const done = () => { setSheet(null); reload(); };
  return (
    <div data-permits-tab="">
      <div className="cj-line">
        <div className="cj-say">
          {s.total ? <><b>{n(s.total, 'permit')}</b> on this job. </> : 'No permits on this job yet. '}
          {s.gone > 0 && <span className="cj-bad" style={{ fontWeight: 600 }}>{s.gone} expired. </span>}
          {s.first && <><b>{s.same} expire{s.same === 1 ? 's' : ''} {formatDate(s.first, s.first)}</b>, {daysWords(dayDiff(today, s.first))}. </>}
          {s.next ? <>Next inspection: {s.next.title || 'Inspection'} {formatDate(s.next.dueOn, s.next.dueOn)}.</> : 'No inspection is scheduled.'}
        </div>
        {data.canAdd && <NewButton items={[{ key: 'permit', label: 'Permit', hint: 'Its number, agency and dates' }, { key: 'inspection', label: 'Inspection', hint: 'The day it is scheduled for' }]} onPick={(kind) => setSheet({ kind })} />}
      </div>
      {rows.map((r) => {
        const st = r.kind === 'permit' ? permitState(r, today) : inspectionState(r);
        return (
          <div key={r.id} className="cj-permit" data-closeout-record={r.id}>
            <div style={{ minWidth: 0 }}>
              <div className="cj-permit-name">{r.title || r.number}</div>
              <div className="cj-quiet">{[r.number, r.ahj].filter(Boolean).join(' · ')}</div>
              {says(r, st.word) && <div style={{ marginTop: 3, lineHeight: 1.5 }}>{r.notes}</div>}
              {r.docUrl && <div><a href={r.docUrl} target="_blank" rel="noreferrer" data-record-file={r.id} style={{ fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>{r.docName || 'Open File'}</a></div>}
              {r.written?.permitList?.error && <div className="cj-bad">{r.written.permitList.error}</div>}
              <FollowUp r={r} project={project} taskProjectId={data.taskProjectId || ''} canAdd={data.canAdd} reload={reload} />
            </div>
            <div><span className={st.tone === 'bad' ? 'cj-bad' : undefined} style={{ fontWeight: 600, color: st.tone === 'done' ? 'hsl(var(--color-green))' : undefined }}>{st.word}</span>
              {r.kind === 'permit' && r.dateOn && <div className="cj-quiet">{formatDate(r.dateOn, r.dateOn)}</div>}</div>
            <div><When r={r} today={today} /></div>
            <div>{data.canAdd && !r.written?.asset && <button type="button" className="cj-link cj-edit" onClick={() => setSheet({ record: r })} aria-label={`Edit ${r.title || r.number}`}>Edit</button>}</div>
          </div>
        );
      })}
      {others.length > 0 && data.canAdd && (
        <section style={{ marginTop: 36 }} data-property-permits="" aria-label="Other Permits on This Property">
          <div className="cj-line" style={{ marginBottom: 6 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <h3 className="cj-h">Other Permits on This Property</h3>
              <div className="cj-quiet">Already in Asset Management under {data.property?.name || 'the property'}. Add the ones this job is closing out - nothing to type in.</div>
            </div>
            {others.length > 1 && <LoadingButton className="secondary-btn" disabled={!!bringing} onClick={() => bring(others)} busyLabel="Adding…" doneLabel="Added">{`Add All ${others.length}`}</LoadingButton>}
          </div>
          {msg && <div role="alert" className="cj-bad" style={{ fontSize: 13 }}>{msg}</div>}
          {others.map((p) => (
            <div key={p.number} className="cj-permit">
              <div style={{ minWidth: 0 }}><b>{p.title || p.number}</b><div className="cj-quiet">{[p.number, p.ahj].filter(Boolean).join(' · ')}</div></div>
              <div>{p.status}{p.dateOn && <div className="cj-quiet">{formatDate(p.dateOn, p.dateOn)}</div>}</div>
              <div><When r={{ kind: 'permit', endOn: p.endOn }} today={today} /></div>
              <div><button type="button" className="cj-link" disabled={!!bringing} onClick={() => { bring([p]).catch(() => {}); }}>{bringing === p.number ? 'Adding…' : 'Add to This Job'}</button></div>
            </div>
          ))}
        </section>
      )}
      {sheet && (
        <Modal title={sheet.record ? sheet.record.title || sheet.record.number : sheet.kind === 'permit' ? 'New Permit' : 'New Inspection'} onClose={() => setSheet(null)}>
          <RecordForm project={project} kinds={[sheet.record?.kind || sheet.kind]} record={sheet.record || null} data={data} onOpenRecord={(record) => setSheet({ record })} key={sheet.record?.id || sheet.kind} onSaved={done} onCancel={() => setSheet(null)} />
          {sheet.record && (
            <div style={{ marginTop: 28, paddingTop: 14, borderTop: '1px solid var(--border-color)' }}>
              <HoldButton label="Remove From This Job" doneLabel="Removed" holdMs={HOLD_RECORD_MS} size="sm" onConfirm={() => api.removeCloseoutRecord(sheet.record.id).then(done)} fallbackMessage="Take this record off the job?" />
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
