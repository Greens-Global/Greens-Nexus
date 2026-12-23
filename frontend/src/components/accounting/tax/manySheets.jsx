import { useMemo, useRef, useState } from 'react';
import { Check, Copy, FileUp, X } from 'lucide-react';
import { api } from '../../../api';
import { Modal } from '../../../tasks/components';
import LoadingButton from '../../../ui/LoadingButton';
import { Spinner } from '../../AsyncState';
import { formatDate } from '../../../lib/datetime';
import { FORMS, buildReturn, compareReturn, formWords, snapshotOf } from './engine';
import { mapsFor, ready } from './data';

const BOOK = { cash: 'Cash', accrual: 'Accrual' };
/** What a dropped return says its company files, for one that is not set up yet. */
export function profileFrom(found, profile) {
  const on = (start) => Object.entries(found.lines).some(([id, v]) => id.startsWith(start) && v);
  return { form: profile?.form || found.form, book: profile?.book || found.book || '', activity: profile?.form ? profile.activity : on('r') || !on('p') ? 'rental' : 'business', state: profile?.state || found.state || '', yearEnd: profile?.yearEnd || '' };
}
/** One dropped PDF against what we know: { ok, say, warn, next } - `next` is the setup it would save when the company has none. */
export function judge(row, { years, byCode, kept, sections, maps, twice }) {
  const { found } = row;
  if (!found) return { ok: false, say: row.problem || '' };
  if (!row.code) return { ok: false, say: 'Pick whose return this is.' };
  const profile = byCode.get(row.code);
  if (twice) return { ok: false, say: 'Another PDF here is for the same company and year.' };
  if (!years.includes(found.year)) return { ok: false, say: `It is for ${found.year}. This page has ${years[0]} to ${years[years.length - 1]}.` };
  if (FORMS[profile?.form] && profile.form !== found.form) return { ok: false, say: `It is ${FORMS[found.form].title}, and this company is set to ${FORMS[profile.form].title}. Change what it files first.` };
  const next = ready(profile) ? null : { ...(profile || {}), ...profileFrom(found, profile) };
  const warn = [found.blank ? 'No amount was read on it. Save it only if the return is blank.' : '', found.guessed ? 'The PDF does not say its year.' : '', profile?.book && found.book && found.book !== profile.book ? `Prepared on ${BOOK[found.book]}, and it is set to ${BOOK[profile.book]}.` : '', next && !next.book ? 'The PDF does not say Cash or Accrual, so pick that after.' : '', kept ? `Takes the place of the one added ${formatDate(kept.cpaAt)}.` : ''].filter(Boolean).join(' ');
  if (sections && ready(profile)) { const c = compareReturn(buildReturn(profile, sections, { maps }), found.lines); return { ok: true, say: found.blank ? 'A blank return' : c.count === 1 ? `Its one line ${c.same ? 'agrees' : 'differs'}` : `${c.same} of ${c.count} lines agree`, warn, next }; }
  return { ok: true, say: next ? `Sets it up: ${formWords(next)}${next.book ? `, ${BOOK[next.book]}` : ''}` : `${Object.keys(found.lines).filter((k) => !k.includes(':')).length} lines read`, warn, next };
}

// ── Every CPA return at once ─────────────────────────────────────────────────
// Read here, in this browser, one after another: whose it is, which form and
// which year are on the paper (readReturn.js, rules). A person looks at the
// list and saves it; each goes through the single return's own save. Nothing
// is uploaded - the files carry Social Security numbers.
export function AddReturnsSheet({ year, years, companies, data, books, onClose, onSaved }) {
  const [rows, setRows] = useState([]);      // { id, file, code, found?, problem?, busy? }
  const [over, setOver] = useState(false);
  const [error, setError] = useState('');
  const input = useRef(null); const seq = useRef(0); const line = useRef(Promise.resolve());
  const byCode = useMemo(() => new Map(data.profiles.map((p) => [p.entity, p])), [data.profiles]);
  const set = (id, patch) => setRows((list) => list.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const readOne = async (id, file) => {
    try {
      const [{ pdfLines, isPdfFile }, { formOf, aboutReturn, companyOf, readReturn }] = await Promise.all([import('../../../underwriting/intake/pdfReader'), import('./readReturn')]);
      if (!isPdfFile(file.name)) throw new Error('This is not a PDF.');
      const { pages, scan } = await pdfLines(file);
      if (scan) throw new Error('This is a scan. Open the company and type its lines, or ask the CPA for the PDF their software makes.');
      const code = companyOf(pages, companies)?.code || ''; const form = formOf(pages);
      if (!form) throw new Error('No tax return was found in it.');
      const { lines, found } = readReturn(pages, form);
      const blank = !found;                            // a company with nothing to report still files
      if (blank) lines[form === 'ca_568' ? 'f1' : 'm1'] = 0;
      const about = aboutReturn(pages);
      const california = pages.some((p) => p.slice(0, 40).some((r) => /Franchise Tax Board|FTB 3522|California (?:Corporation|Partnership|S Corporation) (?:Franchise|Return)/i.test(r)));
      set(id, { busy: false, code, found: { form, lines, blank, book: about.book, year: about.year || year, guessed: !about.year, state: california ? 'CA' : '' } });
    } catch (e) { set(id, { busy: false, problem: e?.message || 'It could not be read.' }); }
  };
  const add = (files) => {
    const list = [...(files || [])].slice(0, 60).map((file) => { seq.current += 1; return { id: seq.current, file, code: '', busy: true }; });
    setError(''); setRows((r) => [...r, ...list]);
    list.forEach((r) => { line.current = line.current.then(() => readOne(r.id, r.file)); });
  };
  const keptOf = (code, y) => [...data.returns, ...data.before].find((r) => r.entity === code && r.year === y && Object.keys(r.cpa || {}).length);
  const seen = new Set();
  const said = rows.map((r) => {
    const key = r.found && r.code ? `${r.code}|${r.found.year}` : ''; const twice = key && seen.has(key); if (key) seen.add(key);
    const profile = byCode.get(r.code);
    return r.busy ? null : judge(r, { years, byCode, kept: r.found ? keptOf(r.code, r.found.year) : null, sections: r.found?.year === year ? books?.byEntity.get(r.code) : null, maps: profile ? mapsFor(data.lines, profile) : {}, twice });
  });
  const good = said.filter((s) => s?.ok).length; const busy = rows.some((r) => r.busy);
  // What needs a person comes first once everything is read; the order holds still while they work.
  const order = busy ? rows.map((_, i) => i) : [...rows.keys()].sort((a, b) => Number(!!said[a]?.ok && !said[a].warn) - Number(!!said[b]?.ok && !said[b].warn) || a - b);
  const save = async () => {
    setError('');
    const other = new Map(); let failed = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]; const s = said[i];
      if (!s?.ok) continue;
      const { form, lines, year: y } = r.found;
      try {
        if (s.next) await api.saveAccountingTaxProfile(r.code, { form: s.next.form, book: s.next.book, activity: s.next.activity || '', state: s.next.state, yearEnd: s.next.yearEnd });
        if (y !== year && !other.has(y)) other.set(y, (await api.getAccountingTaxReturns(y)).returns);
        const rev = (y === year ? data.returns : other.get(y)).find((x) => x.entity === r.code)?.rev || 0;
        // Only the file's name is kept, and never one with a number in it that could be a person's.
        const source = /\d{3}-\d{2}-\d{4}/.test(r.file.name) ? 'The CPA\'s PDF' : r.file.name.slice(0, 200);
        const sections = y === year ? books?.byEntity.get(r.code) : null;
        await api.saveAccountingTaxReturn(r.code, y, { rev, form, cpa: lines, source, snapshot: snapshotOf(sections) });
        setRows((list) => list.filter((x) => x.id !== r.id));
      } catch (e) { failed += 1; set(r.id, { failed: e?.message || 'It could not be saved.' }); }
    }
    if (failed) { setError(`${failed} could not be saved. The rest are in.`); onSaved(false); throw new Error('failed'); }
    return () => onSaved(true);
  };
  const names = new Map(companies.map((c) => [c.code, c.name]));
  return (
    <Modal title="Add CPA Returns" onClose={onClose} isDirty={rows.length > 0} width={900}
      footer={<>{error && <p role="alert" style={{ margin: '0 auto 0 0', fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</p>}<button type="button" className="secondary-btn" onClick={onClose}>{rows.length ? 'Cancel' : 'Close'}</button><LoadingButton onClick={save} disabled={!good || busy}>{good ? `Save ${good} Return${good === 1 ? '' : 's'}` : 'Save'}</LoadingButton></>}>
      <div className="txr">
        <button type="button" className={`txr-drop${over ? ' is-over' : ''}`} onClick={() => input.current?.click()} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); add(e.dataTransfer.files); }}>
          <FileUp size={22} aria-hidden="true" style={{ color: 'var(--text-secondary)' }} />
          <b>Choose or Drop Every PDF at Once</b>
          <span>Each one is matched to its company, form and year. They are read right here and never uploaded. Only the numbers are kept.</span>
        </button>
        <input ref={input} type="file" accept="application/pdf,.pdf" multiple hidden aria-label="CPA returns" onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
        {rows.length > 0 && <p style={{ margin: '18px 0 0', fontSize: 15, fontWeight: 600 }} aria-live="polite">{busy ? `Reading ${rows.filter((r) => !r.busy).length + 1} of ${rows.length}` : [good ? `${good} ready to save.` : '', rows.length > good ? `${rows.length - good} need${rows.length - good === 1 ? 's' : ''} a look.` : ''].filter(Boolean).join(' ')}</p>}
        {rows.length > 0 && (
          <ul className="txr-many">
            {order.map((i) => { const r = rows[i]; const s = said[i]; return (
              <li key={r.id}>
                <span className={`txr-mark ${s?.ok ? 'is-ok' : 'is-off'}`}>{r.busy ? <Spinner size={16} label="Reading" /> : s?.ok ? <Check size={17} aria-hidden="true" /> : <X size={17} aria-hidden="true" />}</span>
                <span className="txr-name">
                  {r.found ? <select aria-label={`Whose return ${r.file.name} is`} value={r.code} onChange={(e) => set(r.id, { code: e.target.value, failed: '' })}><option value="">Pick a company</option>{companies.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</select> : names.get(r.code) || (r.busy ? 'Reading' : 'Not added')}
                  <span className="txr-sub">{r.file.name}</span>
                </span>
                <span className="txr-say">{r.found && <b>{r.found.year}, {FORMS[r.found.form].title}</b>}{r.failed || s?.say}{s?.warn && <em>{s.warn}</em>}</span>
                <button type="button" className="txr-x" aria-label={`Take ${r.file.name} off the list`} onClick={() => setRows((l) => l.filter((x) => x.id !== r.id))}><X size={15} aria-hidden="true" /></button>
              </li>); })}
          </ul>
        )}
      </div>
    </Modal>
  );
}

// ── Everything worth asking, in one place ────────────────────────────────────
/** The open questions of every company as plain text, to paste in an email or a chat. */
export const askText = (year, list) => [`${year} tax returns - questions for the CPA`, ...list.map((c) => [c.name, ...c.open.map((q) => `- ${q.title}. ${q.text}${q.note ? ` Our note: ${q.note}` : ''}`)].join('\n'))].join('\n\n');
export function AskSheet({ year, list, onOpen, onClose }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const copy = async (rows) => { setError(''); try { await navigator.clipboard.writeText(askText(year, rows)); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setError('This browser would not copy. Select the text instead.'); } };
  return (
    <Modal title={`Worth Asking the CPA, ${year}`} onClose={onClose} width={820}
      footer={<>{error && <p role="alert" style={{ margin: '0 auto 0 0', fontSize: 13, color: 'hsl(var(--color-red))' }}>{error}</p>}<button type="button" className="secondary-btn" onClick={onClose}>Close</button><button type="button" className="primary-btn" onClick={() => copy(list)} style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>{copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}<span aria-live="polite">{copied ? 'Copied' : 'Copy All'}</span></button></>}>
      <div className="txr">
        <p className="txr-note" style={{ marginBottom: 6 }}>Each one is a question, not a mistake for certain. Settle one, or add what the CPA said, on the company&apos;s own page.</p>
        {list.map((c) => (
          <section key={c.code} className="txr-asks">
            <h3><button type="button" onClick={() => onOpen(c.code)}>{c.name}</button></h3>
            {c.open.map((q) => <div key={q.key} className="txr-q"><strong>{q.title}</strong><p>{q.text}</p>{q.note && <p className="txr-said">{q.note}</p>}</div>)}
          </section>
        ))}
      </div>
    </Modal>
  );
}
