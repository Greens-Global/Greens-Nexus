import { useMemo, useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import { api } from '../../../api';
import { Modal } from '../../../tasks/components';
import LoadingButton from '../../../ui/LoadingButton';
import { dialog } from '../../../ui/dialog';
import { Spinner } from '../../AsyncState';
import { US_STATES } from '../pfsAddress';
import { FORMS, SKIP, compareReturn, formWords, lineChoices, placeAccount, snapshotOf } from './engine';
import { sumsOff } from './checks';
import { fig } from './FormTable';

const errorText = (e) => e?.message || 'Could not save that. Try again.';
const Problem = ({ children }) => (children ? <p role="alert" style={{ margin: '0 auto 0 0', fontSize: 13, color: 'hsl(var(--color-red))' }}>{children}</p> : null);

// ── What a company files ─────────────────────────────────────────────────────
const MONTH_ENDS = [['', 'December 31'], ['01-31', 'January 31'], ['02-28', 'February 28'], ['03-31', 'March 31'], ['04-30', 'April 30'], ['05-31', 'May 31'], ['06-30', 'June 30'], ['07-31', 'July 31'], ['08-31', 'August 31'], ['09-30', 'September 30'], ['10-31', 'October 31'], ['11-30', 'November 30']];
export function ProfileSheet({ entity, name, profile, onClose, onSaved }) {
  const [d, setD] = useState({ form: profile?.form || '', book: profile?.book || '', activity: profile?.activity || 'rental', state: profile?.state || '', yearEnd: profile?.yearEnd || '' });
  const [error, setError] = useState('');
  const set = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.value }));
  const files = !!FORMS[d.form];
  const dirty = ['form', 'book', 'activity', 'state', 'yearEnd'].some((k) => d[k] !== (profile?.[k] || (k === 'activity' ? 'rental' : '')));
  const save = async () => {
    setError('');
    try { const p = await api.saveAccountingTaxProfile(entity, d); return () => onSaved(p); } catch (e) { setError(errorText(e)); throw e; }
  };
  const row = (id, label, options, hint) => <><label htmlFor={`txr-${id}`}>{label}</label><select id={`txr-${id}`} value={d[id]} onChange={set(id)}>{options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>{hint && <small>{hint}</small>}</>;
  return (
    <Modal title={`What ${name} Files`} onClose={onClose} isDirty={dirty} width={560} minHeight="0"
      footer={<><Problem>{error}</Problem><button type="button" className="secondary-btn" onClick={onClose}>Cancel</button><LoadingButton onClick={save} disabled={!d.form}>Save</LoadingButton></>}>
      <div className="txr"><div className="txr-fields">
        {row('form', 'Files', [['', 'Pick a form'], ['form_1065', 'Form 1065 - partnership or LLC'], ['form_1120s', 'Form 1120-S - S corporation'], ['form_1120', 'Form 1120 - C corporation'], ['ca_568', 'CA Form 568 - LLC with one owner'], ['person', 'Form 1040 - a person'], ['none', 'No US return']])}
        {d.form === 'form_1065' && row('activity', 'Its income is', [['rental', 'Rent - on Form 8825'], ['business', 'A business - on page 1']])}
        {files && row('book', 'Prepared on', [['', 'Not set'], ['cash', 'The Cash book'], ['accrual', 'The Accrual book']], 'The accounting method on the return. It is on page 1 or under Other Information.')}
        {files && row('state', 'Home state', [['', 'Not set'], ...US_STATES.map((s) => (Array.isArray(s) ? s : [s.code || s, s.name || s]))], 'California adds its own annual tax and LLC fee.')}
        {files && row('yearEnd', 'Tax year ends', MONTH_ENDS)}
      </div></div>
    </Modal>
  );
}

// A figure as typed while the box has the cursor, with its commas after.
function Figure({ id, value, onChange }) {
  const [text, setText] = useState(null);
  const plain = /^-?\d+(\.\d+)?$/.test(value || '');
  return <input id={id} inputMode="numeric" value={text ?? (plain && Number(value) ? fig(value) : value || '')} onFocus={() => setText(value || '')} onBlur={() => setText(null)}
    onChange={(e) => { setText(e.target.value); const t = e.target.value.replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1'); onChange(t); }} />;
}

// ── The CPA's return ─────────────────────────────────────────────────────────
// Read here, in this browser: the PDF is never sent anywhere (it carries the
// owners' Social Security numbers). Only the lines a person sees below are saved.
export function CpaSheet({ name, code, companies = [], year, profile, saved, ret, pl, onClose, onSaved }) {
  const start = useMemo(() => Object.fromEntries(Object.entries(saved?.cpa || {}).map(([k, v]) => [k, String(v)])), [saved]);
  const [lines, setLines] = useState(start);
  const [source, setSource] = useState(saved?.source || '');
  const [typing, setTyping] = useState(Object.keys(start).length > 0);
  const [reading, setReading] = useState(false);
  const [over, setOver] = useState(false);
  const [note, setNote] = useState([]);
  const [error, setError] = useState('');
  const input = useRef(null);
  const numbers = useMemo(() => Object.fromEntries(Object.entries(lines).map(([k, v]) => [k, Number(v)]).filter(([k, v]) => String(lines[k]).trim() !== '' && Number.isFinite(v))), [lines]);
  const count = Object.keys(numbers).filter((k) => !k.includes(':')).length;
  const off = sumsOff(profile.form, numbers);
  const compared = compareReturn(ret, numbers);
  const read = async (file) => {
    if (!file) return;
    setError(''); setNote([]); setReading(true);
    try {
      const [{ pdfLines, isPdfFile }, { formOf, aboutReturn, companyOf, readReturn }] = await Promise.all([import('../../../underwriting/intake/pdfReader'), import('./readReturn')]);
      if (!isPdfFile(file.name)) throw new Error('Choose the return as a PDF.');
      const { pages, scan } = await pdfLines(file);
      if (scan) { setTyping(true); throw new Error('This PDF is a scan, so its numbers cannot be read. Type the lines below, or ask the CPA for the PDF their software makes.'); }
      const form = formOf(pages);
      if (form && form !== profile.form) throw new Error(`This is a ${FORMS[form].title}. ${name} is set to ${FORMS[profile.form].title}.`);
      const found = readReturn(pages, profile.form).lines;
      if (!Object.keys(found).length) { setTyping(true); throw new Error('No lines of this form were found in the PDF. Type them below.'); }
      const about = aboutReturn(pages);
      const whose = companyOf(pages, companies);
      setNote([whose && whose.code !== code ? `This looks like the return of ${whose.name}, not ${name}. Check before you save.` : '', about.year && about.year !== year ? `This return is for ${about.year}, and you are on ${year}.` : '', about.book && about.book !== profile.book ? `It was prepared on the ${about.book === 'cash' ? 'Cash' : 'Accrual'} book. ${name} is set to ${profile.book === 'cash' ? 'Cash' : 'Accrual'}.` : ''].filter(Boolean));
      setLines(Object.fromEntries(Object.entries(found).map(([k, v]) => [k, String(v)])));
      // Only the name of the file, and never one that has a number in it that could be a person's.
      setSource(/\d{3}-\d{2}-\d{4}/.test(file.name) ? 'The CPA\'s PDF' : file.name.slice(0, 200));
      setTyping(true);
    } catch (e) { setError(e?.message || 'Could not read that PDF.'); } finally { setReading(false); }
  };
  const put = async (cpa) => {
    setError('');
    try { const r = await api.saveAccountingTaxReturn(profile.entity, year, { rev: saved?.rev || 0, form: profile.form, cpa, source: source || 'Typed', snapshot: snapshotOf(pl) }); return () => onSaved(r); } catch (e) { setError(errorText(e)); throw e; }
  };
  return (
    <Modal title={`CPA's ${year} Return - ${name}`} onClose={onClose} isDirty={JSON.stringify(lines) !== JSON.stringify(start)} width={860}
      footer={<><Problem>{error}</Problem>{saved?.source && !error && <button type="button" className="secondary-btn" style={{ marginRight: 'auto' }} onClick={async () => { if (!(await dialog.confirm(`Remove the CPA's ${year} return? Its ${count} lines go; your notes stay.`, { confirmText: 'Remove', danger: true }))) return; try { (await put({}))(); } catch { /* said beside the buttons */ } }}>Remove</button>}<button type="button" className="secondary-btn" onClick={onClose}>Cancel</button><LoadingButton onClick={() => put(numbers)} disabled={!count || reading}>{count ? `Save ${count} Lines` : 'Save'}</LoadingButton></>}>
      <div className="txr">
        <button type="button" className={`txr-drop${over ? ' is-over' : ''}`} disabled={reading} onClick={() => input.current?.click()} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); read(e.dataTransfer.files?.[0]); }}>
          {reading ? <Spinner size={22} label="Reading the return" /> : <FileUp size={22} aria-hidden="true" style={{ color: 'var(--text-secondary)' }} />}
          <b>{reading ? 'Reading the Return' : source && source !== 'Typed' ? source : 'Choose or Drop the CPA\'s PDF'}</b>
          <span>{source && source !== 'Typed' && !reading ? 'Choose another to read again.' : 'It is read right here and never uploaded. Only the numbers below are kept.'}</span>
        </button>
        <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => { read(e.target.files?.[0]); e.target.value = ''; }} />
        {!typing && <p className="txr-more"><button type="button" className="txr-link" onClick={() => setTyping(true)}>Type the Lines Instead</button></p>}
        {typing && (<>
          <p style={{ margin: '18px 0 0', fontSize: 15, fontWeight: 600, lineHeight: 1.5 }}>
            {count === 0 ? 'Type what the return says. Leave a line blank if it is blank there.' : `${count} lines. ${compared.count ? `${compared.same} of the ${compared.count} we can check agree with our books.` : ''}`}
          </p>
          {[...note, ...off.map((x) => `${x.line.sectionTitle} line ${x.line.num} says ${fig(x.says)}, and the lines above it add up to ${fig(x.adds)}. Check them against the return.`)].map((t) => <p key={t} style={{ margin: '6px 0 0', fontSize: 13, lineHeight: 1.5, color: 'var(--warn-fg)' }}>{t}</p>)}
          <table className="txr-typed"><tbody>
            {FORMS[profile.form].sections.map((s) => [
              <tr key={s.key}><th colSpan={3} scope="colgroup">{s.title}</th></tr>,
              ...s.lines.filter((l) => l.find).map((l) => (
                <tr key={l.id}><td>{l.num}</td><td><label htmlFor={`cpa-${l.id}`} style={l.calc ? { fontWeight: 600 } : undefined}>{l.label}</label></td>
                  <td><Figure id={`cpa-${l.id}`} value={lines[l.id]} onChange={(t) => setLines((x) => ({ ...x, [l.id]: t }))} /></td></tr>
              )),
            ])}
          </tbody></table>
        </>)}
      </div>
    </Modal>
  );
}

// ── Which line each account goes on ──────────────────────────────────────────
export function MapSheet({ name, profile, ret, maps, only = null, limited, readOnly = false, onClose, onSaved }) {
  const rows = useMemo(() => {
    const all = new Map();
    ret.form.sections.filter((s) => s.basis !== 'bs').forEach((s) => s.lines.forEach((l) => { if (l.sign) ret.accounts(l.id).forEach((a) => { if (a.code) all.set(a.code, { ...a, line: l.id }); }); }));
    ret.unplaced.forEach((a) => all.set(a.code, { ...a, line: a.skipped ? SKIP : '' }));
    const list = [...all.values()].sort((a, b) => (a.line === '' ? 0 : 1) - (b.line === '' ? 0 : 1) || a.code.localeCompare(b.code));
    return only ? [...list.filter((a) => a.code === only), ...list.filter((a) => a.code !== only)] : list;
  }, [ret, only]);
  const [picks, setPicks] = useState({});
  const [wide, setWide] = useState(false);
  const [error, setError] = useState('');
  const choices = useMemo(() => lineChoices(ret.form), [ret.form]);
  const changed = Object.keys(picks).filter((code) => picks[code] !== rows.find((r) => r.code === code)?.line);
  const save = async () => {
    setError('');
    // Back on the map's own line = no row of its own to keep.
    const lines = changed.map((code) => ({ accountNo: code, line: !wide && picks[code] === placeAccount(profile, code, { entity: {}, all: maps.all }).line ? '' : picks[code] }));
    try { await api.saveAccountingTaxLines({ form: profile.form, entity: wide ? '' : profile.entity, lines }); return () => onSaved(); } catch (e) { setError(errorText(e)); throw e; }
  };
  return (
    <Modal title={`Account Map - ${name}`} onClose={onClose} isDirty={changed.length > 0} width={860}
      footer={<><Problem>{error}</Problem>
        {!limited && !error && !readOnly && <label style={{ marginRight: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}><input type="checkbox" checked={wide} onChange={(e) => setWide(e.target.checked)} />For every company on {FORMS[profile.form].title}</label>}
        <button type="button" className="secondary-btn" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>{!readOnly && <LoadingButton onClick={save} disabled={!changed.length}>{changed.length > 1 ? `Save ${changed.length} Changes` : 'Save'}</LoadingButton>}</>}>
      <div className="txr">
        <p style={{ margin: '0 0 4px', fontSize: 13, lineHeight: 1.55, color: 'var(--text-secondary)', maxWidth: 620 }}>Which line of {formWords(profile)} each account goes on. The starting map follows the workpapers behind our filed 2025 returns. Changing one here never changes the books.</p>
        <table className="txr-typed"><tbody>
          {rows.map((r) => (
            <tr key={r.code} style={only === r.code ? { background: 'color-mix(in srgb, var(--wk-brand) 7%, transparent)' } : undefined}>
              <td>{r.code}</td>
              <td><label htmlFor={`map-${r.code}`}>{r.title.trim()}</label>{r.source === 'entity' || r.source === 'all' ? <span style={{ color: 'var(--text-secondary)' }}> - changed {r.source === 'all' ? 'for every company' : 'here'}</span> : ''}</td>
              <td className="txr-fig" style={{ width: 110, textAlign: 'right', paddingRight: 14 }}>{fig(r.amount)}</td>
              <td style={{ width: 300 }}><select id={`map-${r.code}`} disabled={readOnly} value={picks[r.code] ?? r.line} onChange={(e) => setPicks((x) => ({ ...x, [r.code]: e.target.value }))} style={{ width: '100%', height: 30, border: `1px solid ${(picks[r.code] ?? r.line) ? 'var(--border-color)' : 'var(--warn-fg)'}`, borderRadius: 7, font: 'inherit', background: 'var(--bg-card)', color: 'var(--text-primary)' }}>
                {!(picks[r.code] ?? r.line) && <option value="">Pick a line</option>}
                {choices.map((g) => <optgroup key={g.title} label={g.title}>{g.lines.map((l) => <option key={l.id} value={l.id}>{`${l.num}  ${l.label}`}</option>)}</optgroup>)}
                <option value={SKIP}>Leave it off the return</option>
              </select></td>
            </tr>
          ))}
        </tbody></table>
      </div>
    </Modal>
  );
}
