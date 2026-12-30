// /outside/<token> - a construction outside link (Round Three item 4, Neil,
// 11/11/2026). No login: the token in the URL is the credential, and it
// reaches ONE thing (routers/construction_outside.py):
//   an RFI     the architect or engineer reads the question and its files
//              and answers once, with up to three files;
//   a sub      the subcontractor sees their open punch items on one job and
//              marks each one Done with a photo of the finished work.
// Phone first: big targets, the camera opens straight from Take Photo, and a
// photo can also be pasted (Ctrl+V) onto an item. Nothing else of the job is
// on this page - no money, no other records.
//
// 12/29/2026: a punch item takes a photo already on the phone too (Choose a
// Photo - the page opened only the camera); a refresh that fails after a
// send keeps the page and says so, instead of swapping the list for an
// error; the days shown are the jobsite's own (`expiresOn`, `doneOn`); and
// the sections are parted by hairlines, not boxes.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchOutsideLink, submitOutsideAnswer, submitOutsideDone } from '../api.js';
import { formatDate } from '../lib/datetime';
import { SkeletonBlocks } from '../components/AsyncState';
import LoadingButton from '../ui/LoadingButton';

const FONT = "'Inter', system-ui, sans-serif";
const muted = { color: 'var(--text-muted, #5f6358)' };
const HAIR = '1px solid var(--border-color, #d9d6cc)';
const part = { borderTop: HAIR, padding: '14px 0' };
const btn = { minHeight: 44, padding: '10px 18px', borderRadius: 10, border: '1px solid var(--wk-brand, #1f7a44)', background: 'var(--wk-brand, #1f7a44)', color: '#fff', fontWeight: 600, fontSize: 15, fontFamily: FONT, cursor: 'pointer' };
const btn2 = { ...btn, background: 'var(--bg-primary, #fff)', color: 'var(--wk-brand-ink, #1f7a44)' };
const MAX_FILES = 3;
// The jobsite's own day when the server gives it, else the day of the timestamp.
const dayOf = (day, at) => formatDate(day || String(at || '').slice(0, 10), '');

const pastedFiles = (e) => [...(e.clipboardData?.files || [])].filter((f) => f && f.size);

function Answer({ token, onDone }) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState([]);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const pick = useRef(null);
  // Three files at most: what did not fit is said, not dropped in silence.
  const add = (list) => setFiles((cur) => {
    const all = [...cur, ...list];
    setNote(all.length > MAX_FILES ? `Only ${MAX_FILES} files go with an answer - ${all.length - MAX_FILES} left out.` : '');
    return all.slice(0, MAX_FILES);
  });
  const send = async () => {
    if (text.trim().length < 2) return false;
    setError('');
    const form = new FormData();
    form.append('answer', text.trim());
    files.forEach((f) => form.append('files', f));
    try { await submitOutsideAnswer(token, form); return onDone; }
    catch (err) { setError(err.message || 'Your answer did not send. Please try again.'); throw err; }
  };
  return (
    <form onSubmit={(e) => e.preventDefault()} onPaste={(e) => { const f = pastedFiles(e); if (f.length) { e.preventDefault(); add(f); } }}
      style={{ ...part, display: 'flex', flexDirection: 'column', gap: 10 }} aria-label="Your Answer">
      <h2 style={{ fontSize: 15, margin: 0 }}>Your Answer</h2>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} aria-label="Answer"
        placeholder="Write the answer here." style={{ width: '100%', fontFamily: FONT, fontSize: 15, padding: 10, borderRadius: 8, border: HAIR, boxSizing: 'border-box' }} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" style={btn2} onClick={() => pick.current?.click()} disabled={files.length >= MAX_FILES}>Attach a File</button>
        <span style={{ fontSize: 13, ...muted }}>A PDF or a photo, up to {MAX_FILES} - or press Ctrl+V to paste one.</span>
        <input ref={pick} type="file" multiple accept="application/pdf,image/*" hidden
          onChange={(e) => { add([...(e.target.files || [])]); e.target.value = ''; }} />
      </div>
      {note && <div role="status" style={{ fontSize: 13, ...muted }}>{note}</div>}
      {files.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14 }}>
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`}>{f.name || 'Pasted image'}{' '}
              <button type="button" onClick={() => { setFiles(files.filter((_, j) => j !== i)); setNote(''); }} aria-label={`Remove ${f.name || 'file'}`}
                style={{ border: 'none', background: 'none', color: 'var(--wk-brand-ink, #1f7a44)', cursor: 'pointer', fontFamily: FONT, minHeight: 32 }}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {error && <div role="alert" style={{ color: 'var(--dk-red-ink, #b42318)', fontSize: 14 }}>{error}</div>}
      <div><LoadingButton style={btn} onClick={send} disabled={text.trim().length < 2} busyLabel="Sending…" doneLabel="Sent">Send Answer</LoadingButton></div>
    </form>
  );
}

function PunchItem({ token, item, onDone }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const cam = useRef(null);
  const lib = useRef(null);
  const send = async (file) => {
    if (!file || busy) return;
    setBusy(true); setError('');
    const form = new FormData();
    form.append('photo', file);
    if (note.trim()) form.append('note', note.trim());
    try { await submitOutsideDone(token, item.id, form); setBusy(false); onDone(); }
    catch (err) { setError(err.message || 'That did not send. Please try again.'); setBusy(false); }
  };
  return (
    <li data-outside-item={item.id} onPaste={(e) => { const f = pastedFiles(e)[0]; if (f && !item.done) { e.preventDefault(); send(f); } }}
      style={{ ...part, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        {item.photoUrl && <img src={item.photoUrl} alt={`Finished: ${item.title}`} style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 8, flexShrink: 0 }} />}
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 600, fontSize: 15, overflowWrap: 'anywhere', textDecoration: item.done ? 'line-through' : 'none' }}>{item.title}</div>
          <div style={{ fontSize: 13, ...muted }}>
            {[item.location, item.dueOn ? `Due ${formatDate(item.dueOn, item.dueOn)}` : '', item.done ? `Done ${dayOf(item.doneOn, item.doneAt)}` : ''].filter(Boolean).join(' · ')}
          </div>
          {item.notes && <p style={{ fontSize: 14, margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{item.notes}</p>}
        </div>
      </div>
      {!item.done && (
        <>
          <input value={note} onChange={(e) => setNote(e.target.value)} aria-label={`Note for ${item.title}`} placeholder="A note (optional)"
            style={{ fontFamily: FONT, fontSize: 15, padding: '10px 12px', borderRadius: 8, border: HAIR }} />
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" style={btn} disabled={busy} onClick={() => cam.current?.click()}>Take Photo and Mark Done</button>
            {/* A photo already taken: the phone's own library, not only its camera. */}
            <button type="button" style={btn2} disabled={busy} onClick={() => lib.current?.click()}>Choose a Photo</button>
            <span role="status" style={{ fontSize: 13, ...muted }}>{busy ? 'Sending the photo…' : 'A photo of the finished work - or press Ctrl+V to paste one.'}</span>
          </div>
          <input ref={cam} type="file" accept="image/*" capture="environment" hidden
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; send(f); }} />
          <input ref={lib} type="file" accept="image/*" hidden data-outside-library=""
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; send(f); }} />
        </>
      )}
      {error && <div role="alert" style={{ color: 'var(--dk-red-ink, #b42318)', fontSize: 14 }}>{error}</div>}
    </li>
  );
}

export default function PublicOutside({ token }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [thanks, setThanks] = useState('');
  // A refresh after a send that did not come back: the page stays, and says so.
  const [stale, setStale] = useState('');
  const load = useCallback(() => {
    fetchOutsideLink(token).then((d) => { setData(d); setError(''); setStale(''); })
      .catch(() => setStale('Sent. This page could not be refreshed just now - it may still show what you already finished.'));
  }, [token]);
  useEffect(() => {
    let on = true;
    fetchOutsideLink(token).then((d) => { if (on) setData(d); })
      .catch((e) => { if (on) setError(e.message || 'This link could not be opened.'); });
    return () => { on = false; };
  }, [token]);
  const job = data?.job?.name || 'Greens';
  useEffect(() => { document.title = data ? `${job} - ${data.kind === 'rfi' ? 'RFI' : 'Punch List'}` : 'Greens'; }, [data, job]);
  const rfi = data?.rfi || {};
  const items = data?.items || [];
  const open = items.filter((i) => !i.done).length;
  const said = (thanks || stale) && (
    <div role="status" style={{ ...part, fontSize: 15 }}>
      {thanks && <b style={{ color: 'var(--wk-brand-ink, #1f7a44)' }}>{thanks}</b>}
      {stale && <div style={{ fontSize: 13, ...muted }}>{stale} <button type="button" onClick={load} style={{ border: 'none', background: 'none', padding: 0, color: 'var(--wk-brand-ink, #1f7a44)', cursor: 'pointer', fontFamily: FONT, fontWeight: 600, minHeight: 32 }}>Refresh</button></div>}
    </div>
  );
  return (
    <div style={{ minHeight: '100dvh', background: 'var(--bg-primary, #fff)', color: 'var(--text-primary, #1d1f1a)', fontFamily: FONT, padding: '0 16px calc(28px + env(safe-area-inset-bottom, 0px))' }}>
      <main style={{ maxWidth: 720, margin: '0 auto', display: 'flex', flexDirection: 'column' }}>
        <header style={{ padding: '18px 0 14px' }}>
          <h1 style={{ fontSize: 18, margin: 0 }}>{job}</h1>
          {data?.job?.address && <div style={{ fontSize: 13, ...muted }}>{data.job.address}</div>}
          {data?.for && <div style={{ fontSize: 13, ...muted, marginTop: 2 }}>For {data.for}</div>}
        </header>
        {error ? <div role="alert" style={{ ...part, fontSize: 15 }}>{error}</div>
          : !data ? <div style={part}><SkeletonBlocks count={2} height={72} /></div>
          : data.kind === 'rfi' ? (
            <>
              <section style={{ ...part, display: 'flex', flexDirection: 'column', gap: 8 }} aria-label="The RFI">
                <h2 style={{ fontSize: 18, margin: 0 }}>{[rfi.number, rfi.subject].filter(Boolean).join(' - ') || 'Request for Information'}</h2>
                {rfi.dueOn && <div style={{ fontSize: 13, ...muted }}>Answer needed by {formatDate(rfi.dueOn, rfi.dueOn)}</div>}
                <p style={{ fontSize: 15, margin: 0, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{rfi.question || 'No question text - see the files.'}</p>
                {rfi.files?.length > 0 && (
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14 }}>
                    {rfi.files.map((f, i) => <li key={i}>{f.url ? <a href={f.url} target="_blank" rel="noreferrer">{f.name}</a> : f.name}</li>)}
                  </ul>
                )}
              </section>
              {said}
              {data.canAnswer ? (
                <Answer token={token} onDone={() => { setThanks('Thank you - your answer was sent.'); load(); }} />
              ) : (
                <section style={part} aria-label="The Answer">
                  <h2 style={{ fontSize: 15, margin: '0 0 6px' }}>Answered{rfi.answeredOn ? ` ${formatDate(rfi.answeredOn, rfi.answeredOn)}` : ''}</h2>
                  <p style={{ fontSize: 15, margin: 0, whiteSpace: 'pre-wrap' }}>{rfi.answer}</p>
                </section>
              )}
            </>
          ) : (
            <>
              <section style={part} aria-label="Your Punch List">
                <h2 style={{ fontSize: 18, margin: '0 0 4px' }}>{data.sub?.name ? `${data.sub.name} - Punch List` : 'Your Punch List'}</h2>
                <div style={{ fontSize: 14, ...muted }}>
                  {items.length === 0 ? 'Nothing on your list right now.' : open ? `${open} item${open === 1 ? '' : 's'} to finish. Mark each one Done with a photo of the finished work.` : 'Everything on your list is done. Thank you.'}
                </div>
              </section>
              {said}
              <ul style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column' }}>
                {items.map((it) => <PunchItem key={it.id} token={token} item={it} onDone={() => { setThanks(`Marked Done: ${it.title}.`); load(); }} />)}
              </ul>
            </>
          )}
        {(data?.expiresOn || data?.expiresAt) && <p style={{ fontSize: 12, ...muted, textAlign: 'center', borderTop: HAIR, paddingTop: 14 }}>This link is for you only and works until {dayOf(data.expiresOn, data.expiresAt)}.</p>}
      </main>
    </div>
  );
}
