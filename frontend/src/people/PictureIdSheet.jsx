// A picture ID kept in Egnyte (Neil, 12/16/2026: "IDs live in Egnyte and
// should be reviewed and closed off by looking at Egnyte in the appropriate
// folder"). Opened from a picture ID gap on People > Tools > Records Audit:
// the person's Employment Documents folder and its files, a way into Egnyte,
// an optional expiry read off the ID, and Seen in Egnyte, which closes the
// gap until that date. Nexus never copies the file; it keeps who looked, when
// and the file's name (hr_checklists.egnyte_id).
import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { api } from '../api';
import { Modal, DateField } from '../tasks/components';
import LoadingButton from '../ui/LoadingButton';
import { SkeletonBlocks } from '../components/AsyncState';
import { formatDate } from '../lib/datetime';
import { usePeopleDirectory } from '../lib/queries';

// A file whose name reads like an ID is picked to start with (it can be changed).
const LOOKS_LIKE_ID = /licen[cs]e|passport|\bid\b|identification|aadhaa?r|pan card|state id|green card|permanent resident/i;

export default function PictureIdSheet({ person, onClose, onSeen, toastErr }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [file, setFile] = useState('');
  const [expires, setExpires] = useState('');
  useEffect(() => {
    let live = true;
    api.getPictureIdFolder(person.id).then(r => {
      if (!live) return;
      setData(r);
      setExpires(r?.seen?.expiresOn || '');
      setFile(r?.seen?.file || (r?.files || []).find(f => LOOKS_LIKE_ID.test(f.name))?.name || '');
    }).catch(x => live && setErr(x?.message || "Couldn't reach the Egnyte folder."));
    return () => { live = false; };
  }, [person.id]);

  const { data: dir = [] } = usePeopleDirectory();
  const first = (person.name || '').split(' ')[0] || 'this person';
  const seen = data?.seen || {};
  const seenBy = dir.find(p => (p.email || '').toLowerCase() === (seen.by || '').toLowerCase())?.name || seen.by;
  const save = async () => {
    try {
      await api.markPictureIdSeen(person.id, { expiresOn: expires, file });
      return () => onSeen?.();
    } catch (x) { toastErr?.(x?.message || 'Could not record the review.'); throw x; }
  };
  const takeBack = async () => {
    try { await api.markPictureIdSeen(person.id, { clear: true }); onSeen?.(); }
    catch (x) { toastErr?.(x?.message || 'Could not take the review back.'); }
  };

  const footer = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
      {seen.at && <button type="button" className="pr-quiet" onClick={takeBack}>Take the Review Back</button>}
      <span style={{ flex: 1 }} />
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <LoadingButton onClick={save} disabled={!data || !!err} busyLabel="Saving…" doneLabel="Closed Off">Seen in Egnyte</LoadingButton>
    </div>
  );

  return (
    <Modal title={`Picture ID - ${person.name}`} onClose={onClose} footer={footer} width="560px" minHeight="0">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18, fontSize: 13, lineHeight: 1.55 }}>
        <p style={{ margin: 0, color: 'var(--muted)' }}>
          Picture IDs are kept in {first}&apos;s Egnyte folder. Open the ID there and check it is {first}&apos;s and still good,
          then press Seen in Egnyte. That closes this off until the expiry date, and the onboarding step for an ID ticks with it.
        </p>

        {seen.at && (
          <div style={{ color: 'var(--ink)' }}>
            Seen in Egnyte by {seenBy} on {formatDate(seen.at)}{seen.file ? ` - ${seen.file}` : ''}
            {seen.expiresOn ? `, good until ${formatDate(seen.expiresOn)}` : ''}.
          </div>
        )}

        {err ? <div style={{ color: 'hsl(var(--color-red))' }}>{err}</div>
          : !data ? <SkeletonBlocks count={3} height={28} />
          : !data.connected ? <div style={{ color: 'var(--muted)' }}>Egnyte is not connected here, so the folder cannot be shown. Look in Egnyte yourself, then record what you saw.</div>
          : !data.folder ? <div style={{ color: 'var(--muted)' }}>{data.error || `${first} has no Egnyte folder yet - set it from their Documents tab. You can still record an ID you checked in Egnyte.`}</div>
          : (
            <div>
              <div className="pr-ov-head">
                <h3>Employment Documents</h3>
                <a href={data.webUrl} target="_blank" rel="noreferrer" className="pr-quiet" style={{ textDecoration: 'none' }}>
                  <ExternalLink size={13} /> Open in Egnyte
                </a>
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)', margin: '-6px 0 6px', overflowWrap: 'anywhere' }}>{data.folder}</div>
              {data.files.length === 0
                ? <div style={{ color: 'var(--muted)', padding: '8px 0' }}>This folder has no files. If the ID is somewhere else, open Egnyte and look there.</div>
                : (
                  <div role="radiogroup" aria-label="Which file is the ID">
                    {data.files.map(f => (
                      <label key={f.name} className="pr-rail-row" style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
                        <input type="radio" name="pid-file" checked={file === f.name} onChange={() => setFile(f.name)} />
                        <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{f.name}</span>
                        <a href={f.webUrl} target="_blank" rel="noreferrer" onClick={ev => ev.stopPropagation()}
                          style={{ fontSize: 12, whiteSpace: 'nowrap' }}>Open</a>
                      </label>
                    ))}
                  </div>
                )}
            </div>
          )}

        {/* The date box takes no label of its own, so the row is a named group. */}
        <div role="group" aria-labelledby="pid-expires-label" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span id="pid-expires-label" style={{ fontSize: 12, color: 'var(--muted)', minWidth: 150 }}>Expires (read it off the ID)</span>
          <DateField value={expires} onChange={setExpires} placeholder="No expiry" />
        </div>
      </div>
    </Modal>
  );
}
