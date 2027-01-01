// The Employee Handbook as one document read from top to bottom, with the
// contents beside it, a search, and ONE place to sign, at the end (Pranshu,
// 12/31/2026). It carries no links to other parts of Nexus on purpose: the
// hiring packet may show it later.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, History, List, Pencil, PenLine, Printer, Search, Users } from 'lucide-react';
import { api } from '../../api';
import AsyncSection from '../../components/AsyncState';
import { useNotifications } from '../../contexts/NotificationContext';
import { LOCAL_TZ } from '../../lib/worldClockZones';
import { useBackToClose } from '../../lib/useBackToClose';
import Blocks from '../components/Blocks';
import { useToast, errText } from '../components/Toast';
import { goKb, fmtDate } from '../lib';
import HandbookHistory from './HandbookHistory';
import { HANDBOOK_FOR, HANDBOOK_ID, handbookSections, lastRevised, placeKey, policiesIn, searchRows, snippet } from './handbookModel';
import './handbook.css';

const dom = (id) => `hb-${id}`;
const Body = ({ blocks }) => <Blocks doc={{ type: 'doc', content: blocks }} nested />;

export const HandbookText = memo(function HandbookText({ doc, sign = null, revised = null, onRevised }) {
  const { sections, foot } = useMemo(() => handbookSections(doc), [doc]);
  const ackLast = /^acknowledg/i.test(sections[sections.length - 1]?.title || '');
  const when = (name, policy) => {
    const r = revised?.get(placeKey(name, policy));
    return r && <button type="button" className="hb-rev" onClick={onRevised}>Revised {fmtDate(r.date)}</button>;
  };
  return (
    <>
      {sections.map((s, i) => {
        const last = sign && ackLast && i === sections.length - 1;
        return (
          <section key={s.id} className="hb-sec" id={dom(s.id)}>
            <header>{s.label && <p className="hb-no">{s.label}</p>}<h2>{s.title}</h2>{when(s.name)}</header>
            {(s.lead.length > 0 || last) && <div className="hb-txt hb-lead"><Body blocks={s.lead} />{last && !s.policies.length && sign}</div>}
            {s.policies.map((p) => (
              <section key={p.id} className="hb-pol" id={dom(p.id)}><h3>{p.title}</h3>{when(s.name, p.title)}<div className="hb-txt"><Body blocks={p.blocks} /></div></section>
            ))}
            {last && s.policies.length > 0 && sign}
          </section>
        );
      })}
      {sign && !ackLast && <section className="hb-sec"><header><h2>Sign the Handbook</h2></header><div className="hb-txt">{sign}</div></section>}
      {foot.length > 0 && <div className="hb-foot"><Body blocks={foot} /></div>}
    </>
  );
});

/** The handbook as employees will read it, inside the editor and the approval screen. */
export function HandbookPreview({ doc }) {
  return <div className="hb hb-inline"><div className="hb-main"><HandbookText doc={doc} /></div></div>;
}

function SignPlace({ page, name, onSigned, onStale }) {
  const so = page.signoff;
  const [typed, setTyped] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const doneRef = useRef(null);
  const justSigned = useRef(false);
  useEffect(() => { if (so.signed && justSigned.current) doneRef.current?.focus(); }, [so.signed]);
  if (so.signed) return <p id="hb-sign" className="hb-done" ref={doneRef} tabIndex={-1}>Signed by {name || 'you'} on {fmtDate(so.signed_on || so.signed_at)}.</p>;
  const submit = async (e) => {
    e.preventDefault();
    if (typed.trim().split(/\s+/).length < 2) { setErr('Type your full name to sign.'); return; }
    setBusy(true);
    setErr('');
    try {
      const out = await api.kbSign(page.id, typed.trim(), { time_zone: LOCAL_TZ, version: page.version });
      justSigned.current = true;
      onSigned(out);
    } catch (x) {
      setErr(errText(x));
      if (x.status === 409) onStale();
    } finally { setBusy(false); }
  };
  return (
    <form id="hb-sign" className="hb-form" onSubmit={submit} noValidate>
      {/* The date is the signer's own: this device's day, sent with its time zone and kept with the signature. */}
      <div className="hb-two"><div>Employee name (print)<b>{name}</b></div><div>Date<b>{fmtDate(new Date().toISOString())}</b></div></div>
      <div>
        <label htmlFor="hb-sig">Employee signature</label>
        <input id="hb-sig" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" placeholder="Type your full name" aria-invalid={!!err} aria-describedby="hb-err" />
        <p id="hb-err" className="hb-err" role="alert">{err}</p>
      </div>
      <button type="submit" className="kb-btn pri lg" disabled={busy}>{busy ? 'Signing...' : 'Sign the Handbook'}</button>
    </form>
  );
}

const Marked = ({ text, words }) => {
  const re = new RegExp(`(${[...new Set(words)].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
};

// Read from the page itself, so what is found is exactly what is shown.
function rowsFrom(root) {
  const rows = [];
  for (const box of root?.querySelectorAll('.hb-lead, .hb-pol') || []) {
    const sec = box.closest('.hb-sec');
    const section = sec.querySelector('h2').textContent;
    const pol = box.classList.contains('hb-pol') ? box : null;
    let title = pol ? pol.querySelector('h3').textContent : section;
    const place = { section: pol ? section : '', to: pol || sec };
    if (pol) rows.push({ ...place, title, text: '', el: null });
    for (const el of box.querySelectorAll('.hb-txt h4, .hb-txt p, .hb-txt li, .hb-txt tr, .hb-lead > p, .hb-lead > ul > li')) {
      if (el.closest('form') || (el.tagName === 'P' && el.closest('li, tr'))) continue;
      if (el.tagName === 'H4') { title = `${pol ? pol.querySelector('h3').textContent : section}, ${el.textContent}`; rows.push({ ...place, title, text: '', el }); continue; }
      rows.push({ ...place, title, text: [...(el.cells || [el])].map((c) => c.textContent).join(' - '), el });
    }
  }
  return rows;
}

function HandbookSearch({ rootRef, onOpen, autoFocus = false }) {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const [open, setOpen] = useState(false);
  const rows = useRef(null);
  const boxRef = useRef(null);
  const hits = useMemo(() => {
    if (!q.trim()) return [];
    rows.current ||= rowsFrom(rootRef.current);
    return searchRows(rows.current, q);
  }, [q, rootRef]);
  useEffect(() => {
    const away = (e) => { if (!boxRef.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, []);
  const pick = (r) => { if (!r) return; setQ(''); setOpen(false); onOpen(r); };
  const onKey = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); pick(hits[at]); }
    else if (e.key === 'Escape') { setOpen(false); e.currentTarget.blur(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt((n) => Math.max(0, Math.min(hits.length - 1, n + (e.key === 'ArrowDown' ? 1 : -1)))); }
  };
  useEffect(() => { document.getElementById(`hb-hit-${at}`)?.scrollIntoView?.({ block: 'nearest' }); }, [at]);
  const shown = open && !!q.trim();
  return (
    <div className="hb-find" ref={boxRef}>
      <Search aria-hidden="true" />
      <input type="search" autoComplete="off" autoFocus={autoFocus} placeholder="Search the handbook" aria-label="Search the handbook" value={q} role="combobox" aria-expanded={shown} aria-controls="hb-hits"
        aria-activedescendant={shown && hits.length ? `hb-hit-${at}` : undefined} onFocus={() => { rows.current = null; setOpen(true); }} onChange={(e) => { setQ(e.target.value); setAt(0); setOpen(true); }} onKeyDown={onKey} />
      {shown && (
        <div className="hb-hits" id="hb-hits" role="listbox" aria-label="Search results">
          {hits.map((r, i) => {
            const text = r.text || r.el?.nextElementSibling?.textContent || r.to.querySelector('.hb-txt p')?.textContent || '';
            return (
              <button key={i} type="button" id={`hb-hit-${i}`} role="option" aria-selected={i === at} tabIndex={-1} className={i === at ? 'on' : ''} onClick={() => pick(r)}>
                <b><Marked text={r.title} words={r.words} /></b>{r.section && <i>{r.section}</i>}
                {text && <span><Marked text={snippet(text, r.words)} words={r.words} /></span>}
              </button>
            );
          })}
          {!hits.length && <p>Nothing found for &quot;{q.trim()}&quot;. Try another word, or ask HR.</p>}
        </div>
      )}
    </div>
  );
}

// Every section, with the policies of the one being read; the arrow looks into any other without leaving the page.
function Contents({ sections, sec, pol, sign, onGo }) {
  const [turned, setTurned] = useState({});   // section id -> opened (true) or closed (false) by hand
  const row = (id, title, cls, on) => (
    <a key={id} href={`#${id}`} className={`${cls}${on ? ' on' : ''}`} aria-current={on ? 'location' : undefined} onClick={(e) => { e.preventDefault(); onGo(id); }}>{title}</a>
  );
  return (
    <>
      {sections.map((s) => {
        const open = s.policies.length > 0 && (turned[s.id] ?? s.id === sec);
        return (
          <div key={s.id}>
            <div className="hb-line">
              {row(s.id, <><span className="hb-n">{/^section (\d+)$/i.exec(s.label)?.[1]}</span><span>{s.title}</span></>, `hb-s${s.id === sec ? ' here' : ''}`, s.id === sec && !(pol && open))}
              {s.policies.length > 0 && <button type="button" className="hb-turn" aria-expanded={open} aria-label={`What is in ${s.title}`} onClick={() => setTurned((t) => ({ ...t, [s.id]: !open }))}>{open ? <ChevronDown /> : <ChevronRight />}</button>}
            </div>
            {open && s.policies.map((p) => row(p.id, p.title, 'hb-p', p.id === pol))}
          </div>
        );
      })}
      {sign && <div className="hb-last">{row('sign', sign, 'hb-s', false)}</div>}
    </>
  );
}

function EditNote({ page }) {
  const rev = page.open_revision;
  const live = page.status === 'approved';
  const words = {
    in_review: `${live ? 'A change' : 'This handbook'} is waiting for a Super Administrator to approve it.`,
    changes_requested: `${live ? 'A change' : 'This handbook'} was sent back to be corrected.`,
    draft: live ? `${rev?.author_name || 'Someone'} started a change that is not sent for approval yet.` : '',
  }[rev?.status] || '';
  if (live && !words) return null;
  return (
    <p className="hb-note">
      {!live && 'Not published yet. Only HR and Super Administrators can see this. '}{words}{' '}
      {rev?.status === 'in_review' && <button type="button" onClick={() => goKb('revision', rev.id)}>Review It</button>}
    </p>
  );
}

export default function HandbookView({ me }) {
  const toast = useToast();
  const refreshBell = useNotifications()?.refreshNotifications;
  const [page, setPage] = useState(null);
  const [err, setErr] = useState('');
  const [here, setHere] = useState({ sec: '', pol: '', bar: false });
  const [sheet, setSheet] = useState(false);
  const [find, setFind] = useState(false);
  const [past, setPast] = useState({ versions: null, err: '' });
  const [showPast, setShowPast] = useState(false);
  const scRef = useRef(null);
  const sideRef = useRef(null);
  const went = useRef(null);   // { el, top }: where the last click landed
  useBackToClose(sheet, () => setSheet(false));

  const load = useCallback(() => {
    setErr('');
    api.kbPage(HANDBOOK_ID).then(setPage).catch((e) => setErr(e.status === 404 ? 'The Employee Handbook is for California employees. If you should see it, ask HR.' : errText(e)));
  }, []);
  useEffect(() => { load(); }, [load]);
  const loadPast = useCallback(() => {
    setPast({ versions: null, err: '' });
    api.kbHandbookHistory().then((versions) => setPast({ versions, err: '' })).catch((e) => setPast({ versions: null, err: errText(e) }));
  }, []);
  const version = page?.version;
  useEffect(() => { if (version) loadPast(); }, [version, loadPast]);
  const revised = useMemo(() => lastRevised(past.versions), [past.versions]);
  const openPast = useCallback(() => { setSheet(false); setShowPast(true); }, []);

  const model = useMemo(() => handbookSections(page?.blocks), [page?.blocks]);
  const so = page?.signoff;
  const mustSign = !!so?.required && !so.signed;
  const signs = !!so && (so.required || so.signed);

  // Where the reader is, and whether a Sign button is already on the screen.
  const spy = useCallback(() => {
    const sc = scRef.current;
    if (!sc) return;
    const box = sc.getBoundingClientRect();
    // The line the text is read at. It slides down over the last screen, so the last policies light up too.
    const left = sc.scrollHeight - sc.clientHeight - sc.scrollTop;
    const line = box.top + 100 + (left < sc.clientHeight ? (1 - left / sc.clientHeight) * Math.max(0, sc.clientHeight - 200) : 0);
    let sec = null;
    let pol = '';
    for (const e of sc.querySelectorAll('.hb-sec')) if (e.getBoundingClientRect().top <= line) sec = e;
    sec ||= sc.querySelector('.hb-sec');
    for (const e of sec?.querySelectorAll('.hb-pol') || []) if (e.getBoundingClientRect().top <= line) pol = e.id;
    // What was just clicked stays the one lit, even where the page is too short to bring it to the top.
    const asked = went.current && Math.abs(went.current.top - sc.scrollTop) < 2 ? went.current.el : null;
    if (asked) { sec = asked.closest('.hb-sec'); pol = asked.closest('.hb-pol')?.id || ''; } else went.current = null;
    const inView = (e) => { const b = e?.getBoundingClientRect(); return !!b?.height && b.bottom > box.top && b.top < box.bottom - 60; };
    const next = { sec: (sec?.id || '').slice(3), pol: pol.slice(3), bar: !inView(sc.querySelector('.hb-todo .kb-btn')) && !inView(document.getElementById('hb-sign')) };
    setHere((h) => (h.sec === next.sec && h.pol === next.pol && h.bar === next.bar ? h : next));
  }, []);
  const frame = useRef(0);
  const onScroll = () => { cancelAnimationFrame(frame.current); frame.current = requestAnimationFrame(spy); };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const jump = useCallback((el, flash = false) => {
    const sc = scRef.current;
    if (!sc || !el) return;
    const pad = el.classList.contains('hb-sec') ? 0 : el.classList.contains('hb-pol') ? 4 : 72;
    sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - pad;
    went.current = el.closest('.hb-sec') ? { el, top: sc.scrollTop } : null;
    if (flash) { el.classList.remove('hb-flash'); void el.offsetWidth; el.classList.add('hb-flash'); }
    spy();
  }, [spy]);
  const go = useCallback((id) => {
    setSheet(false);
    const el = document.getElementById(dom(id));
    if (!el) return;
    window.history.replaceState(window.history.state, '', `#${id}`);   // every policy has its own link
    jump(el);
    if (id === 'sign') document.getElementById('hb-sig')?.focus({ preventScroll: true });
    else scRef.current.focus({ preventScroll: true });
  }, [jump]);
  const openHit = (r) => {
    setFind(false);
    window.history.replaceState(window.history.state, '', `#${r.to.id.slice(3)}`);
    jump(r.el ? (r.el.closest('table') || r.el) : r.to, !!r.el);
  };

  const openChange = (r) => {
    const s = model.sections.find((x) => placeKey(x.name) === placeKey(r.section));
    setShowPast(false);
    go((s?.policies.find((p) => p.title === r.policy) || s)?.id);
  };
  const reading = model.sections.find((s) => s.id === here.sec);
  const policy = reading?.policies.find((p) => p.id === here.pol);
  const now = past.versions?.[0];

  const ready = !!page;
  useEffect(() => {
    if (!ready) return;
    const el = document.getElementById(dom(decodeURIComponent(window.location.hash.slice(1))));
    if (el && scRef.current?.contains(el)) jump(el); else spy();
  }, [ready, jump, spy]);
  useEffect(() => { spy(); }, [mustSign, spy]);
  // The contents follow the reader.
  useEffect(() => {
    const side = sideRef.current;
    const on = side?.querySelector('.on');
    if (on && (on.offsetTop < side.scrollTop + 30 || on.offsetTop > side.scrollTop + side.clientHeight - 50)) side.scrollTop = on.offsetTop - side.clientHeight / 2;
  }, [here]);
  useEffect(() => { if (sheet) document.querySelector('.hb-in a.on')?.scrollIntoView?.({ block: 'center' }); }, [sheet]);

  const onSigned = useCallback((out) => { setPage((p) => ({ ...p, signoff: out })); toast('Signed. Thank you.'); refreshBell?.(); }, [toast, refreshBell]);   // the yellow bar goes now, not at the next poll
  const sign = useMemo(() => (signs && page ? <SignPlace page={page} name={me?.name || ''} onSigned={onSigned} onStale={load} /> : null), [signs, page, me?.name, onSigned, load]);
  const signWord = signs ? (so.signed ? `Signed ${fmtDate(so.signed_on || so.signed_at)}` : 'Sign the Handbook') : '';
  const contents = <Contents sections={model.sections} sec={here.sec} pol={here.pol} sign={signWord} onGo={go} />;
  const actions = page && (
    <>
      {page.can_edit && page.status === 'approved' && page.require_ack && <button type="button" className="kb-btn" onClick={() => goKb('signatures', page.id)}><Users />Who Signed</button>}
      <button type="button" className="kb-btn" onClick={openPast}><History />Revisions</button>
      {page.can_print && <a className="kb-btn" href={api.kbPrintUrl(page.id)} target="_blank" rel="noopener noreferrer"><Printer />Print</a>}
      {page.can_edit && page.open_revision?.status !== 'in_review' && <button type="button" className="kb-btn" onClick={() => goKb('editor', page.id)}><Pencil />Edit</button>}
    </>
  );

  if (!page) return <div className="hb-wait"><AsyncSection loading={!err} error={err ? new Error(err) : null} errorMessage={err} onRetry={load} /></div>;
  return (
    <div className={`hb${page.can_print ? ' hb-prints' : ''}`}>
      <div className={`hb-top${find ? ' finding' : ''}`}>
        <div className="hb-where"><b>{page.title} <span>{HANDBOOK_FOR}</span></b>{reading && <span className="hb-at">{[reading.label && /^section/i.test(reading.label) ? `${reading.label}: ${reading.title}` : reading.title, policy?.title].filter(Boolean).join(' - ')}</span>}</div>
        <HandbookSearch rootRef={scRef} onOpen={openHit} />
        <div className="hb-acts">{actions}</div>
        <button type="button" className="kb-ibtn hb-phone" aria-label="Search the handbook" aria-expanded={find} onClick={() => { setFind(!find); if (!find) requestAnimationFrame(() => document.querySelector('.hb-find input')?.focus()); }}><Search /></button>
        <button type="button" className="kb-ibtn hb-phone" aria-label="Contents" onClick={() => setSheet(true)}><List /></button>
      </div>
      <div className="hb-scroll" ref={scRef} tabIndex={-1} onScroll={onScroll}>
        <div className="hb-read">
          <nav className="hb-side" ref={sideRef} aria-label="Contents">{contents}</nav>
          <div className="hb-main">
            {page.can_edit && <EditNote page={page} />}
            <h1>{page.title}</h1>
            <p className="hb-sub">{HANDBOOK_FOR}</p>
            {page.summary && <p className="hb-meta">{page.summary}</p>}
            {now && (
              <p className="hb-meta hb-now">Version {now.version}, published {fmtDate(now.published_at)}.{' '}
                {!now.first && <>{policiesIn(now.changes) === 1 ? '1 change' : `${policiesIn(now.changes)} changes`} from the version before{now.change_note ? `: ${now.change_note.trim().replace(/\.$/, '')}` : ''}. <button type="button" onClick={openPast}>See What Changed</button></>}
              </p>
            )}
            {signs && (
              <div className="hb-todo">
                {so.signed ? <p className="hb-done">You signed this handbook on {fmtDate(so.signed_on || so.signed_at)}.</p> : (
                  <>
                    <p>Please read the handbook, then sign it{so.due ? ` by ${fmtDate(so.due)}` : ''}. There is one place to sign, and this button takes you there.</p>
                    <button type="button" className="kb-btn pri lg" onClick={() => go('sign')}><PenLine />Sign the Handbook</button>
                  </>
                )}
              </div>
            )}
            <HandbookText doc={page.blocks} sign={sign} revised={revised} onRevised={openPast} />
          </div>
        </div>
      </div>
      {mustSign && <div className={`hb-bar${here.bar ? '' : ' off'}`}><span>You have not signed the handbook yet.</span><button type="button" className="kb-btn pri lg" onClick={() => go('sign')}>Sign the Handbook</button></div>}
      {showPast && <HandbookHistory versions={past.versions} err={past.err} onRetry={loadPast} onGo={openChange} onClose={() => setShowPast(false)} />}
      {sheet && (
        <div className="hb-sheet" role="dialog" aria-modal="true" aria-label="Contents" onKeyDown={(e) => { if (e.key === 'Escape') setSheet(false); }}>
          <button type="button" className="hb-dim" aria-label="Close" onClick={() => setSheet(false)} />
          <div className="hb-in"><div className="hb-hd"><b>Contents</b><button type="button" className="kb-btn ghost" autoFocus onClick={() => setSheet(false)}>Close</button></div>{contents}<div className="hb-acts">{actions}</div></div>
        </div>
      )}
    </div>
  );
}
