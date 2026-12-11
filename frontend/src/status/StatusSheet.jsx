// Nexus Status: the ONE sheet that posts and changes a Status post.
//   mode 'new'     a new incident or planned window
//   mode 'update'  an update on a live post (stage Resolved closes it)
//   mode 'edit'    title, impact, modules, a window's times; on a location or
//                  job post the locations, the systems and who is told
// WHERE (12/10/2026): Nexus (its modules - Status Editors), Locations (work
// sites from the Location Library - Status Editors) or A Job (a construction
// job - that job's managers). A location or job post may tell the people
// affected; the sheet says how many before it is posted - a count, never names.
// Every save answers with the whole page (applyStatus). A post changed by
// someone else since it was read comes back 409 - the sheet says so and
// re-reads, never overwrites.
import { useEffect, useMemo, useState } from 'react';
import PersonSearchSelect from '../components/PersonSearchSelect';
import { Modal, DateField, TimeField } from '../tasks/components';
import LoadingButton from '../ui/LoadingButton';
import { api } from '../api';
import { applyStatus, loadStatus } from './statusStore';
import { ALL, COMPONENTS, IMPACT_CHOICES, NOTIFY_CHOICES, STAGES, SYSTEMS, labelOf } from './statusModel';

const FL = { fontSize: 13, fontWeight: 600, color: 'var(--ink)', display: 'block', marginBottom: 6 };
const HINT = { fontSize: 12, color: 'var(--muted)', lineHeight: 1.45, marginTop: 4 };
const INPUT = { width: '100%', boxSizing: 'border-box', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--card)',
  color: 'var(--ink)', padding: '8px 10px', fontFamily: 'inherit', fontSize: 14 };
const pickBtn = (on) => ({ border: `1px solid ${on ? 'var(--wk-green, #00a25b)' : 'var(--line)'}`, background: on ? 'var(--wk-green-bg, #e6f7ef)' : 'var(--card)',
  color: 'var(--ink)', borderRadius: 8, padding: '6px 10px', fontFamily: 'inherit', fontSize: 13, fontWeight: on ? 600 : 500, cursor: 'pointer' });

const NEXT = [
  { key: '', label: 'None' },
  { key: '30', label: 'In 30 Minutes' },
  { key: '60', label: 'In 1 Hour' },
  { key: '120', label: 'In 2 Hours' },
  { key: '240', label: 'In 4 Hours' },
];
const nextAt = (mins) => (mins ? new Date(Date.now() + Number(mins) * 60_000).toISOString() : '');

const pad = (n) => String(n).padStart(2, '0');
function splitLocal(iso) {
  if (!iso) return { d: '', t: '' };
  const x = new Date(iso);
  if (Number.isNaN(x.getTime())) return { d: '', t: '' };
  return { d: `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`, t: `${pad(x.getHours())}:${pad(x.getMinutes())}` };
}
const joinLocal = ({ d, t }) => {
  if (!d || !t) return '';
  const x = new Date(`${d}T${t}:00`);
  return Number.isNaN(x.getTime()) ? '' : x.toISOString();
};

function ModulePicker({ value, onChange }) {
  const all = value.includes(ALL);
  const flip = (k) => {
    if (k === ALL) { onChange(all ? [] : [ALL]); return; }
    const cur = value.filter((m) => m !== ALL);
    onChange(cur.includes(k) ? cur.filter((m) => m !== k) : [...cur, k]);
  };
  return (
    <div role="group" aria-label="Modules" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      <button type="button" aria-pressed={all} onClick={() => flip(ALL)} style={pickBtn(all)}>All of Nexus</button>
      {COMPONENTS.map((c) => (
        <button key={c.key} type="button" aria-pressed={!all && value.includes(c.key)} disabled={all}
          onClick={() => flip(c.key)} style={{ ...pickBtn(!all && value.includes(c.key)), opacity: all ? 0.5 : 1 }}>{c.label}</button>
      ))}
    </div>
  );
}

/** Buttons to pick from, with a search box once the list is long. */
function PickList({ items, value, onChange, multi = true, label }) {
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const shown = query ? items.filter((x) => x.label.toLowerCase().includes(query)) : items;
  const flip = (k) => {
    if (!multi) { onChange(value.includes(k) ? [] : [k]); return; }
    onChange(value.includes(k) ? value.filter((v) => v !== k) : [...value, k]);
  };
  return (
    <div>
      {items.length > 12 && (
        <input type="search" aria-label={`Search ${label}`} placeholder={`Search ${label.toLowerCase()}`} value={q}
          onChange={(e) => setQ(e.target.value)} style={{ ...INPUT, marginBottom: 8 }} />
      )}
      <div role="group" aria-label={label} style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 220, overflowY: 'auto' }}>
        {shown.map((x) => (
          <button key={x.key} type="button" aria-pressed={value.includes(x.key)} onClick={() => flip(x.key)} style={pickBtn(value.includes(x.key))}>{x.label}</button>
        ))}
        {!shown.length && <span style={HINT}>Nothing matches.</span>}
      </div>
    </div>
  );
}

const SCOPE_CHOICES = [
  { key: 'nexus', label: 'Nexus' },
  { key: 'place', label: 'Locations' },
  { key: 'job', label: 'A Job' },
];

export default function StatusSheet({ mode, kind = 'incident', post = null, scope: scopeIn = '', jobId: jobIn = '',
  places = null, canNexus = true, onClose, onDone }) {
  const isNew = mode === 'new';
  const planned = (post?.kind || kind) === 'planned';
  const jobs = places?.jobs || [];
  const sites = places?.sites || [];
  const scopes = SCOPE_CHOICES.filter((c) => (c.key === 'job' ? jobs.length > 0 : canNexus));
  const [scope, setScope] = useState(post?.scope || scopeIn || (canNexus ? 'nexus' : 'job'));
  const [siteIds, setSiteIds] = useState(post?.siteIds || []);
  const [jobId, setJobId] = useState(post?.jobId || jobIn || (jobs.length === 1 && !canNexus ? jobs[0].id : ''));
  const [systems, setSystems] = useState(post?.systems || []);
  const [notify, setNotify] = useState(post?.notify || 'bell');
  const [alsoTell, setAlsoTell] = useState(post?.alsoTell || []);
  const [people, setPeople] = useState([]);
  const [count, setCount] = useState(null);
  const outside = scope !== 'nexus';
  const [title, setTitle] = useState(post?.title || '');
  const [impact, setImpact] = useState(post?.impact && post.impact !== 'maintenance' ? post.impact : 'slow');
  const [modules, setModules] = useState(post?.modules || []);
  const [stage, setStage] = useState(mode === 'update' ? (post?.stage === 'investigating' ? 'identified' : post?.stage || 'identified') : 'investigating');
  const [body, setBody] = useState('');
  const [next, setNext] = useState(planned ? '' : '60');
  const [starts, setStarts] = useState(() => splitLocal(post?.startsAt));
  const [ends, setEnds] = useState(() => splitLocal(post?.endsAt));
  const [error, setError] = useState('');

  const dirty = useMemo(() => {
    if (mode === 'update') return !!body.trim();
    return !!title.trim() || !!body.trim() || modules.length > 0 || siteIds.length > 0 || systems.length > 0;
  }, [mode, title, body, modules, siteIds, systems]);

  // The people list for Also Tell, read once a location or job is in play.
  useEffect(() => {
    if (!outside || mode === 'update' || people.length) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getPeopleDirectory()).then((rows) => { if (live) setPeople((rows || []).filter((p) => p.email)); }).catch(() => {});
    return () => { live = false; };
  }, [outside, mode, people.length]);

  // How many people it would tell - a count, read after the picks settle.
  const audienceKey = JSON.stringify([scope, siteIds, jobId, alsoTell]);
  useEffect(() => {
    if (!outside || mode === 'update' || (scope === 'job' && !jobId)) return undefined;
    let live = true;
    const t = setTimeout(() => {
      api.statusAudience({ scope, siteIds, jobId, alsoTell })
        .then((r) => { if (live) setCount(typeof r?.count === 'number' ? r.count : null); })
        .catch(() => { if (live) setCount(null); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [audienceKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const heading = isNew ? (planned ? 'Planned Window' : outside ? 'Post a Known Issue' : 'Post an Incident')
    : mode === 'update' ? `Update: ${post?.title || ''}` : `Edit: ${post?.title || ''}`;

  const save = async () => {
    setError('');
    const s = joinLocal(starts);
    const e = joinLocal(ends);
    if (mode !== 'update' && !title.trim()) { setError('Give it a title.'); return false; }
    if (mode === 'update' && !body.trim()) { setError('Say what changed.'); return false; }
    if (planned && mode !== 'update' && (!s || !e)) { setError('Pick when the window starts and ends.'); return false; }
    if (planned && mode !== 'update' && Date.parse(e) <= Date.parse(s)) { setError('The window must end after it starts.'); return false; }
    if (mode !== 'update' && scope === 'place' && !siteIds.length) { setError('Pick at least one location.'); return false; }
    if (isNew && scope === 'job' && !jobId) { setError('Pick the job.'); return false; }
    const where = outside ? { siteIds, systems, notify, alsoTell } : { modules, systems };
    try {
      let r;
      if (isNew) {
        r = await api.statusPost({ kind: planned ? 'planned' : 'incident', title: title.trim(), impact: planned ? 'info' : impact,
          stage: 'investigating', body: body.trim(), nextUpdateAt: planned ? '' : nextAt(next), startsAt: planned ? s : '', endsAt: planned ? e : '',
          scope, jobId: scope === 'job' ? jobId : '', ...where });
      } else if (mode === 'update') {
        r = await api.statusAddUpdate(post.id, { rev: post.rev, stage, body: body.trim(), nextUpdateAt: stage === 'resolved' ? '' : nextAt(next) });
      } else {
        r = await api.statusEdit(post.id, { rev: post.rev, title: title.trim(), ...where,
          ...(planned ? { startsAt: s, endsAt: e } : { impact }) });
      }
      applyStatus(r);
      return () => { onDone?.(); onClose(); };
    } catch (err) {
      if (err?.status === 409) { loadStatus(true); setError(err.message || 'Someone changed this a moment ago. It has been reloaded - check it and try again.'); }
      else setError(err?.message || 'Could not save it.');
      throw err;
    }
  };

  const saveWords = isNew ? { label: planned ? 'Post Window' : 'Post', busy: 'Posting…', done: 'Posted' }
    : mode === 'update' ? { label: stage === 'resolved' ? 'Post and Resolve' : 'Post Update', busy: 'Posting…', done: 'Posted' }
      : { label: 'Save', busy: 'Saving…', done: 'Saved' };

  return (
    <Modal title={heading} onClose={onClose} isDirty={dirty} onSave={async () => { try { const f = await save(); if (typeof f === 'function') f(); return !!f; } catch { return false; } }}
      footer={(
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
          <span role={error ? 'alert' : undefined} style={{ fontSize: 13, color: 'var(--dk-red-ink, #dc2626)', flex: 1 }}>{error}</span>
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <LoadingButton onClick={save} busyLabel={saveWords.busy} doneLabel={saveWords.done}>{saveWords.label}</LoadingButton>
        </div>
      )}>
      <div className="nx-fill" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {mode !== 'update' && (
          <div>
            <label style={FL} htmlFor="status-title">Title</label>
            <input id="status-title" style={{ ...INPUT, fontWeight: 600 }} value={title} maxLength={140} autoFocus
              placeholder={planned ? (outside ? 'e.g. Power Shut Off for Repairs' : 'e.g. Accounting Upgrade')
                : (outside ? 'e.g. Internet Is Out' : 'e.g. Time Clock Is Not Loading')} onChange={(ev) => setTitle(ev.target.value)} />
          </div>
        )}

        {mode !== 'update' && !planned && (
          <div>
            <span style={FL}>Impact</span>
            <div role="radiogroup" aria-label="Impact" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {IMPACT_CHOICES.map((c) => (
                <button key={c.key} type="button" role="radio" aria-checked={impact === c.key} onClick={() => setImpact(c.key)} style={pickBtn(impact === c.key)}>{c.label}</button>
              ))}
            </div>
            <div style={HINT}>{outside && impact === 'down' ? 'Not working' : IMPACT_CHOICES.find((c) => c.key === impact)?.hint}.</div>
          </div>
        )}

        {isNew && scopes.length > 1 && (
          <div>
            <span style={FL}>Where</span>
            <div role="radiogroup" aria-label="Where" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {scopes.map((c) => (
                <button key={c.key} type="button" role="radio" aria-checked={scope === c.key} onClick={() => setScope(c.key)} style={pickBtn(scope === c.key)}>{c.label}</button>
              ))}
            </div>
          </div>
        )}

        {mode !== 'update' && scope === 'nexus' && (
          <div>
            <span style={FL}>{isNew && scopes.length > 1 ? 'Modules' : 'Where'}</span>
            <ModulePicker value={modules} onChange={setModules} />
            <div style={HINT}>
              {modules.length ? `Shown on ${modules.map(labelOf).join(', ')}, and in the Help panel and on the ticket form.`
                : 'Pick the modules it touches so the notice shows there. With none picked it shows in the Help panel and on the ticket form only.'}
            </div>
          </div>
        )}

        {mode !== 'update' && scope === 'place' && (
          <div>
            <span style={FL}>Locations</span>
            {sites.length ? <PickList label="Locations" items={sites.map((x) => ({ key: x.id, label: x.name }))} value={siteIds} onChange={setSiteIds} />
              : <div style={HINT}>No locations yet. They come from the Location Library (Settings &gt; Locations).</div>}
          </div>
        )}

        {isNew && scope === 'job' && jobIn && (
          <div style={HINT}>On {jobs.find((j) => j.id === jobIn)?.name || 'this job'}. It shows on What&apos;s New &gt; Status for everyone who can open the job.</div>
        )}
        {isNew && scope === 'job' && !jobIn && (
          <div>
            <span style={FL}>Job</span>
            <PickList label="Jobs" multi={false} items={jobs.map((x) => ({ key: x.id, label: x.name }))} value={jobId ? [jobId] : []}
              onChange={(v) => setJobId(v[0] || '')} />
          </div>
        )}
        {!isNew && mode !== 'update' && scope === 'job' && (
          <div style={HINT}>On {jobs.find((j) => j.id === jobId)?.name || 'its job'}. The job stays as posted.</div>
        )}

        {mode !== 'update' && (
          <div>
            <span style={FL}>What Is Affected</span>
            <PickList label="Systems" items={SYSTEMS} value={systems} onChange={setSystems} />
            <div style={HINT}>{scope === 'nexus' ? 'Optional. Pick these when it is more than Nexus - Microsoft 365, the phones, the internet.'
              : 'Optional. Says what is out in the bell, the line and the ticket form.'}</div>
          </div>
        )}

        {mode !== 'update' && outside && (
          <div>
            <span style={FL}>Tell the People Affected</span>
            <div role="radiogroup" aria-label="Tell the people affected" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {NOTIFY_CHOICES.map((c) => (
                <button key={c.key} type="button" role="radio" aria-checked={notify === c.key} onClick={() => setNotify(c.key)} style={pickBtn(notify === c.key)}>{c.label}</button>
              ))}
            </div>
            <div style={HINT}>
              {NOTIFY_CHOICES.find((c) => c.key === notify)?.hint}.{' '}
              {notify !== 'none' && count != null && (
                count ? `${isNew ? 'It tells' : 'Anyone not told yet hears now -'} ${count} ${count === 1 ? 'person' : 'people'}: ${scope === 'job' ? 'the job\'s managers, crew and executives' : 'everyone who works there'}${alsoTell.length ? ' and the people added below' : ''}. A "Fixed" bell follows when it is resolved.`
                  : 'Nobody works there yet in People - add people below.'
              )}
            </div>
            <div style={{ marginTop: 10 }}>
              <span style={{ ...FL, fontWeight: 500 }}>Also Tell</span>
              {alsoTell.length > 0 && (
                <div style={{ fontSize: 13, color: 'var(--ink)', marginBottom: 6, lineHeight: 1.6 }}>
                  {alsoTell.map((em, idx) => (
                    <span key={em}>
                      {idx ? ', ' : ''}{people.find((p) => p.email === em)?.name || em}{' '}
                      <button type="button" aria-label={`Remove ${em}`} onClick={() => setAlsoTell((v) => v.filter((x) => x !== em))}
                        style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 12, color: 'var(--muted)', cursor: 'pointer', textDecoration: 'underline' }}>Remove</button>
                    </span>
                  ))}
                </div>
              )}
              <PersonSearchSelect placeholder="Add a person - a district manager, a vendor contact in People"
                groups={[{ label: 'Nexus People', people: people.filter((p) => !alsoTell.includes(p.email)) }]}
                onPick={(em) => em && setAlsoTell((v) => (v.includes(em) ? v : [...v, em]))} />
            </div>
          </div>
        )}

        {mode !== 'update' && planned && (
          <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
            <div>
              <span style={FL}>Starts</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <DateField value={starts.d} onChange={(v) => setStarts((x) => ({ ...x, d: v || '' }))} placeholder="Pick a day" noPast={isNew} />
                <TimeField value={starts.t} onChange={(v) => setStarts((x) => ({ ...x, t: v || '' }))} ariaLabel="Start time" />
              </div>
            </div>
            <div>
              <span style={FL}>Ends</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <DateField value={ends.d} onChange={(v) => setEnds((x) => ({ ...x, d: v || '' }))} placeholder="Pick a day" noPast={isNew} min={starts.d} />
                <TimeField value={ends.t} onChange={(v) => setEnds((x) => ({ ...x, t: v || '' }))} ariaLabel="End time" />
              </div>
            </div>
          </div>
        )}

        {mode === 'update' && (
          <div>
            <span style={FL}>Stage</span>
            <div role="radiogroup" aria-label="Stage" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {STAGES.map((s) => (
                <button key={s.key} type="button" role="radio" aria-checked={stage === s.key} onClick={() => setStage(s.key)} style={pickBtn(stage === s.key)}>{s.label}</button>
              ))}
            </div>
            {stage === 'resolved' && (
              <div style={HINT}>{post?.scope && post.scope !== 'nexus' && post.notify !== 'none'
                ? 'Resolving closes it and sends one "Fixed" word to everyone it told and everyone who pressed Me Too.'
                : 'Resolving closes it and sends one "Fixed" bell to everyone who pressed Me Too.'}</div>
            )}
          </div>
        )}

        {(isNew || mode === 'update') && (
          <div style={{ display: 'flex', flexDirection: 'column' }} className="nx-fill">
            <label style={FL} htmlFor="status-body">{mode === 'update' ? 'What Changed' : 'What People Should Know'}</label>
            <textarea id="status-body" style={{ ...INPUT, minHeight: 120, resize: 'vertical', flex: 1, lineHeight: 1.5 }} value={body} maxLength={1500}
              placeholder={planned ? 'What will be unavailable, and what to do meanwhile.'
                : outside ? 'What is out, what to do meanwhile (a hotspot, a phone number, use the other gate) and who is on it.'
                  : 'What is happening, who it affects and what to do meanwhile.'}
              onChange={(ev) => setBody(ev.target.value)} />
          </div>
        )}

        {!planned && (isNew || (mode === 'update' && stage !== 'resolved')) && (
          <div>
            <span style={FL}>Next Update</span>
            <div role="radiogroup" aria-label="Next update" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {NEXT.map((n) => (
                <button key={n.key || 'none'} type="button" role="radio" aria-checked={next === n.key} onClick={() => setNext(n.key)} style={pickBtn(next === n.key)}>{n.label}</button>
              ))}
            </div>
            <div style={HINT}>People see when to expect the next word, so they do not file a ticket to ask.</div>
          </div>
        )}
      </div>
    </Modal>
  );
}
