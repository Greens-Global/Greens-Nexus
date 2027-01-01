import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, FileUp, ListTree } from 'lucide-react';
import { api } from '../../../api';
import ProgressTrack from '../../../ui/ProgressTrack';
import LoadingButton from '../../../ui/LoadingButton';
import { dialog } from '../../../ui/dialog';
import { formatDate } from '../../../lib/datetime';
import { printPdf } from '../../../lib/printPdf';
import { useNameResolver } from '../../../lib/useNameResolver';
import AnchoredMenu from '../../AnchoredMenu';
import { ErrorBanner, SkeletonBlocks } from '../../AsyncState';
import { useTrailCrumbs } from '../../PageTrail';
import { BarSearchSlot, ExportMenu } from '../reportControls';
import LinesPanel from '../LinesPanel';
import FormTable, { fig } from './FormTable';
import MonthsChart from './MonthsChart';
import { CpaSheet, MapSheet, ProfileSheet } from './sheets';
import { BOOK_WORDS, FORMS, buildReturn, compareReturn, companyTax, cpaOf, explain, filesOnPage1, formWords, headline, netGap, noActivity, perReturn, sameTotal } from './engine';
import { notPlaced, questions } from './checks';
import { projectReturn } from './project';
import { mapsFor, readMonths, readReturnYear, ready, running } from './data';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const money = (n) => `$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
const lossOr = (n) => (n < 0 ? 'loss' : 'income');
const aLoss = (n) => (n < 0 ? `a loss of ${money(n)}` : `income of ${money(n)}`);
const NONE = {};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One thing worth asking the CPA: what it is, why it matters, our note, and Settled. */
function Question({ q, note, canEdit, onSave, nameOf }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note?.text || '');
  const save = async () => { await onSave({ key: q.key, text, done: !!note?.done }); return () => setEditing(false); };
  return (
    <div className={`txr-q${note?.done ? ' is-done' : ''}`}>
      <strong>{note?.done && <Check size={14} aria-label="Settled" style={{ verticalAlign: -2, marginRight: 5, color: 'var(--txr-ok)' }} />}{q.title}</strong>
      {!note?.done && <p>{q.text}</p>}
      {!editing && note?.text && <p className="txr-said">{note.text}</p>}
      {note && !editing && (note.text || note.done) && <p style={{ fontSize: 12 }}>{nameOf(note.by) || note.by}, {formatDate(note.at)}</p>}
      {editing ? (<>
        <textarea autoFocus aria-label={`Note on: ${q.title}`} value={text} onChange={(e) => setText(e.target.value)} placeholder="What the CPA said, or what to ask" />
        <div className="txr-acts" style={{ alignItems: 'center' }}><LoadingButton onClick={save} style={{ height: 28, fontSize: 12, padding: '0 12px' }}>Save</LoadingButton><button type="button" className="txr-link" onClick={() => { setText(note?.text || ''); setEditing(false); }}>Cancel</button></div>
      </>) : canEdit && (
        <div className="txr-acts"><button type="button" className="txr-link" onClick={() => setEditing(true)}>{note?.text ? 'Edit Note' : 'Add a Note'}</button><button type="button" className="txr-link" onClick={() => onSave({ key: q.key, text: note?.text || '', done: !note?.done })}>{note?.done ? 'Open Again' : 'Mark Settled'}</button></div>
      )}
    </div>
  );
}

/** One company's tax year: the form from the books beside the CPA's, or the year still running projected. */
export default function ReturnPage({ code, name, year, years, today, data, companies, canEdit, limited, onGo, onYear, onKept, onReload }) {
  const nameOf = useNameResolver();
  const profile = useMemo(() => data.profiles.find((p) => p.entity === code) || { entity: code, form: '' }, [data.profiles, code]);
  const kept = data.returns.find((r) => r.entity === code) || null;
  const live = ready(profile) && running(year, profile, today);
  const maps = useMemo(() => mapsFor(data.lines, profile), [data.lines, profile]);
  const [books, setBooks] = useState(null);     // { key, pl, bs } or { key, rows, months, closed }, with from and to
  const [error, setError] = useState('');
  const [tries, setTries] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [sheet, setSheet] = useState(null);     // 'cpa' | 'profile' | { map: code | null }
  const [panel, setPanel] = useState(null);
  const [switching, setSwitching] = useState(false);
  const who = useRef(null);
  useTrailCrumbs([{ label: 'Tax Returns', onClick: () => onGo('') }]);

  // What the books are read for. The map, the form's lines and typed figures are worked out here, so changing one never reads the ledger again.
  const key = JSON.stringify([code, year, profile.book, profile.yearEnd, profile.form === 'ca_568', live]);
  useEffect(() => {
    if (!ready(profile)) return undefined;
    let alive = true;
    setError('');
    (live ? readMonths(api, profile, year, today) : readReturnYear(api, profile, year))
      .then((b) => { if (alive) setBooks({ ...b, key }); }).catch(() => { if (alive) setError('Could not read the books for this company.'); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` says everything the read depends on
  }, [key, tries]);
  const read = ready(profile) && books?.key === key ? books : null;
  // Typed figures show at once and are saved one after another, each on the answer before it.
  const [typing, setTyping] = useState(null);
  const typed = typing || kept?.estimates || NONE;
  const projection = useMemo(() => (read && live ? projectReturn(profile, read.rows, { months: read.months, closed: read.closed, maps, typed }) : null), [read, live, profile, maps, typed]);
  const ret = useMemo(() => (projection ? projection.all : read && !live ? buildReturn(profile, read.pl, { bs: read.bs, maps }) : null), [projection, read, live, profile, maps]);
  const cpa = !live ? cpaOf(kept, profile) : null;
  const otherForm = !live && !cpa && kept?.form && kept.form !== profile.form && Object.keys(kept.cpa || {}).length > 0 ? FORMS[kept.form]?.title : '';
  const compared = useMemo(() => (ret ? compareReturn(ret, cpa) : null), [ret, cpa]);
  const why = useMemo(() => (compared?.on ? explain(ret, compared, kept?.snapshot && Object.keys(kept.snapshot).length ? kept.snapshot : null) : {}), [ret, compared, kept]);
  const asks = useMemo(() => (ret ? questions(ret, { cpa, prior: projection?.last || null, projected: !!projection, year }) : []), [ret, cpa, projection, year]);
  const notes = useMemo(() => kept?.notes || {}, [kept]);
  const open = asks.filter((q) => !notes[q.key]?.done);
  const taxes = ret ? companyTax(ret, name) : [];

  const keep = useCallback(async (body) => {
    try { const r = await api.saveAccountingTaxReturn(code, year, { rev: kept?.rev || 0, ...body }); onKept(r); } catch (e) { dialog.alert(e?.message || 'Could not save that. Try again.'); throw e; }
  }, [code, year, kept, onKept]);
  const latest = useRef(null);
  useEffect(() => { latest.current = kept; }, [kept]);
  const saving = useRef(Promise.resolve()); const wanted = useRef(null);
  const estimate = (next) => {
    wanted.current = next; setTyping(next);
    saving.current = saving.current.then(async () => {
      if (wanted.current !== next) return;           // a later figure carries this one too
      try { const r = await api.saveAccountingTaxReturn(code, year, { rev: latest.current?.rev || 0, estimates: next }); latest.current = r; onKept(r); } catch (e) { dialog.alert(e?.message || 'Could not save that. Try again.'); }
      if (wanted.current === next) { wanted.current = null; setTyping(null); }
    });
  };
  const setLines = async (lines) => { await api.saveAccountingTaxLines({ form: profile.form, entity: code, lines }); await onReload(); };
  const follow = async (moves, line) => {
    const back = moves.map((m) => ({ accountNo: m.code, line: maps.entity[m.code] || '' }));
    try {
      await setLines(moves.map((m) => ({ accountNo: m.code, line: m.line })));
      dialog.undo?.(`Moved to line ${line.num} for ${name}`, () => setLines(back).catch(() => dialog.alert('Could not undo that. Change it in Account Map.')));
    } catch (e) { dialog.alert(e?.message || 'Could not save that. Try again.'); }
  };
  const onPage1 = async () => { try { await api.saveAccountingTaxProfile(code, { form: profile.form, book: profile.book, activity: 'business', state: profile.state || '', yearEnd: profile.yearEnd || '' }); await onReload(); } catch (e) { dialog.alert(e?.message || 'Could not save that. Try again.'); } };
  const lines = (a, s, l) => {
    const range = { from: s.basis === 'bs' ? undefined : read.from, to: read.to };
    setPanel({ title: `${a.code} ${a.title.trim()}`, caption: `Line ${l.num}, ${l.label}`, queries: [{ account: a.code, ...range, book: profile.book, location: code }], report: { account: a.code, accountName: a.title.trim(), from: range.from || '', to: range.to, entity: code, book: profile.book } });
  };

  const lastYear = projection?.last || null;
  const monthOf = (m) => MONTHS[Number(m.month.slice(5)) - 1];
  const closedTo = projection?.closed ? monthOf(projection.months[projection.closed - 1]) : '';
  const typedCount = projection ? Object.keys(typed).length : 0;
  const columns = !ret ? [] : projection ? [
    { key: 'actual', label: projection.closed ? `Through ${closedTo.slice(0, 3)}` : 'So Far', value: (l) => projection.actual.value(l.id), hide: true, quiet: true },
    { key: 'rest', label: 'Rest of Year', value: (l) => projection.rest.value(l.id), hide: true, quiet: true, edit: canEdit ? (l, n) => { const next = { ...typed }; if (n === null) delete next[l.id]; else next[l.id] = Math.round(projection.actual.value(l.id)) + n; estimate(next); } : null, typed: (l) => typed[l.id] !== undefined },
    { key: 'all', label: `${year} Projected`, value: (l) => l.ours },
    { key: 'last', label: String(year - 1), value: (l) => lastYear.value(l.id), quiet: true },
  ] : [{ key: 'ours', label: 'Our Books', value: (l) => l.ours }, ...(compared.on ? [{ key: 'cpa', label: 'CPA', value: (l) => l.cpa, quiet: true }] : [])];
  const sections = !ret ? [] : projection ? compared.sections.filter((s) => s.basis !== 'bs').map((s) => ({ ...s, lines: s.lines.map((l) => ({ ...l, empty: l.empty && !Math.round(lastYear.value(l.id)) })) })) : compared.sections;

  const idle = !!ret && noActivity(ret) && (!lastYear || noActivity(lastYear)) && !compared.on;   // nothing to put on a form
  const head = ret && headline(ret);
  let verdict = null;
  if (projection) {
    const was = perReturn(lastYear); const now = perReturn(ret); const d = now - was;
    verdict = idle ? <>Nothing is in our books for {year} or {year - 1}.</> : <>{year} is heading for {aLoss(now)}. <span>{Math.abs(d) < 1 ? `The same as ${year - 1}.` : `${year - 1} was ${aLoss(was)}, so that is ${money(d)} ${d > 0 ? 'better' : 'lower'}.`}</span></>;
  } else if (ret && compared.on) {
    const off = compared.differs.length; const total = sameTotal(ret, compared); const gap = netGap(ret, compared);
    verdict = off === 0 ? <>Every line agrees with the CPA&apos;s return.</> : <>{plural(off, 'line')} of {compared.count} {off === 1 ? 'differs' : 'differ'} from the CPA&apos;s return. <span>{total ? 'Net income is the same on both.' : gap !== null ? `Net income is ${money(gap)} apart.` : ''}</span></>;
  } else if (idle) verdict = <>Nothing is in our books for {year}. <span>{canEdit ? 'If the company closed or had no activity, its return should say so too.' : ''}</span></>;
  else if (ret) verdict = <>Our books show {aLoss(head.value)}. <span>Add the CPA&apos;s return and every line is checked against it.</span></>;

  const words = [formWords(profile), profile.book ? `${BOOK_WORDS[profile.book]} book` : '', read?.to && profile.yearEnd ? `Year ${projection ? 'ends' : 'ended'} ${formatDate(read.to)}` : ''].filter(Boolean).join(', ');
  const paper = () => ({ name, year, sub: `${words}.`, verdict: projection ? `Projected ${lossOr(perReturn(ret))} of ${money(perReturn(ret))}.` : compared.on ? `${compared.same} of ${compared.count} lines agree with the CPA's return.` : `${head.label}: ${fig(head.value)}.`, sections: sections, columns, why, questions: open, notes });
  const gaps = ret ? notPlaced(ret) : '';

  return (
    <div className="txr">
      <div className="txr-bar">
        <div className="txr-years" role="group" aria-label="Tax year">{years.map((y) => <button key={y} type="button" aria-pressed={y === year} onClick={() => onYear(y)}>{y}{running(y, profile, today) ? ' Projection' : ''}</button>)}</div>
        <span className="txr-gap" />
        {ret && <button type="button" className="secondary-btn" onClick={() => setSheet({ map: null })} style={{ height: 30, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}><ListTree size={14} aria-hidden="true" />Account Map</button>}
        {ret && !live && canEdit && <button type="button" className="secondary-btn" onClick={() => setSheet('cpa')} style={{ height: 30, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}><FileUp size={14} aria-hidden="true" />{compared.on ? 'CPA\'s Return' : 'Add CPA\'s Return'}</button>}
        {ret && <ExportMenu items={[
          { key: 'xlsx', label: 'Excel', hint: 'Every line with the accounts under it', onPick: async () => (await import('./exportReturn')).exportExcel(paper()) },
          { key: 'pdf', label: 'PDF', hint: 'The workpaper, with what to ask', onPick: async () => (await import('./exportReturn')).exportPdf(paper()) },
          { key: 'print', label: 'Print', onPick: () => printPdf(async () => (await import('./exportReturn')).returnPdf(paper())) },
        ]} />}
        <BarSearchSlot />
      </div>

      <header className="txr-head">
        <button ref={who} type="button" className="txr-who" aria-haspopup="menu" aria-expanded={switching} onClick={() => setSwitching((v) => !v)}>{name}<ChevronDown size={20} aria-hidden="true" /></button>
        <AnchoredMenu anchorRef={who} open={switching} onClose={() => setSwitching(false)} minWidth={300} style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md)', padding: 6 }}>
          {companies.map((c) => <button key={c.code} type="button" role="menuitem" onClick={() => { setSwitching(false); onGo(c.code); }} style={{ display: 'flex', width: '100%', justifyContent: 'space-between', gap: 14, padding: '7px 10px', border: 0, borderRadius: 6, background: c.code === code ? 'var(--wk-brand-tint)' : 'none', color: 'var(--text-primary)', font: 'inherit', fontSize: 13, textAlign: 'left', cursor: 'pointer' }}>{c.name}</button>)}
        </AnchoredMenu>
        <div className="txr-files">{words || 'Not set up yet'}{canEdit && <> <button type="button" className="txr-link" style={{ marginLeft: 6 }} onClick={() => setSheet('profile')}>Change</button></>}</div>
        {verdict && <p className="txr-verdict">{verdict}</p>}
        {ret && canEdit && filesOnPage1(ret, cpa) && <p className="txr-note">The return has this company&apos;s costs on page 1, and it has no rent of its own. <button type="button" className="txr-link" onClick={onPage1}>Put Them on Page 1 Here Too</button></p>}
        {otherForm && <p className="txr-note" style={{ color: 'var(--warn-fg)' }}>The CPA&apos;s return was added as {otherForm}, and this company is now set to {FORMS[profile.form]?.title}. Add it again to compare.</p>}
      </header>

      {!ready(profile) && <p className="txr-verdict" style={{ fontSize: 15 }}>{!profile.form ? 'Pick the form this company files to see it filled in from our books.' : 'Pick the book the return is prepared on. It is the accounting method on the return.'} {canEdit && <button type="button" className="txr-link" onClick={() => setSheet('profile')}>Set It Up</button>}</p>}
      {error && <ErrorBanner message={error} onRetry={() => setTries((n) => n + 1)} />}
      {ready(profile) && !ret && !error && <SkeletonBlocks count={6} height={44} />}

      {ret && !idle && (
        <div className="txr-cols">
          <div>
            {projection && <MonthsChart months={projection.months} year={year} />}
            <FormTable caption={`${name}, ${year}`} sections={sections} columns={columns} compare={!projection && compared.on} why={why} showAll={showAll} onAmount={lines} onMove={canEdit ? (a) => setSheet({ map: a.code }) : null} onFollow={canEdit ? follow : null} />
            <p className="txr-more"><button type="button" className="txr-link" onClick={() => setShowAll((v) => !v)}>{showAll ? 'Hide Empty Lines' : 'Show Every Line of the Form'}</button></p>
          </div>
          <aside className="txr-side">
            {!projection && compared.on && (
              <section>
                <h3>{compared.same} of {compared.count} Lines Agree</h3>
                <ProgressTrack value={compared.count ? compared.same / compared.count : 0} state="done" label="Lines that agree with the CPA's return" valueText={`${compared.same} of ${compared.count}`} style={{ margin: '8px 0 6px' }} />
                <p className="txr-note">From {kept.source === 'Typed' ? 'the lines typed in' : kept.source}, added {formatDate(kept.cpaAt)}.</p>
              </section>
            )}
            {projection && <section><h3>How It Is Worked Out</h3><p className="txr-note">{projection.closed ? `${monthOf(projection.months[0])} through ${closedTo} is what is posted.` : 'No month is closed yet.'} Each month left is what is already posted for it or the same month last year, whichever is larger. An account that is new this year goes on at its average. Click a figure under Rest of Year to type your own.{typedCount > 0 && <> {plural(typedCount, 'line')} with a * {typedCount === 1 ? 'is' : 'are'} typed. {canEdit && <button type="button" className="txr-link" onClick={() => estimate({})}>Back to the Estimate</button>}</>}</p></section>}
            {asks.length > 0 && <section><h3>{projection ? 'Before You Rely on This' : 'Worth Asking the CPA'}</h3>{[...open, ...asks.filter((q) => notes[q.key]?.done)].map((q) => <Question key={q.key} q={q} note={notes[q.key]} canEdit={canEdit} nameOf={nameOf} onSave={(note) => keep({ note })} />)}</section>}
            {taxes.length > 0 && <section><h3>{name.replace(/,.*$/, '')} Itself Owes</h3>{taxes.map((t) => <div key={t.key} className="txr-pay"><span title={t.why}>{t.label}</span><b>${Math.round(t.amount).toLocaleString('en-US')}</b></div>)}{profile.form !== 'form_1120' && <p className="txr-note">The rest of the tax is its owners&apos;.</p>}</section>}
            <section><h3>From Our Books</h3><p className="txr-note" style={gaps ? { color: 'var(--warn-fg)' } : undefined}>{gaps || `All ${plural(ret.placed, 'account')} with activity ${ret.placed === 1 ? 'is' : 'are'} on a line.`} <button type="button" className="txr-link" onClick={() => setSheet({ map: null })}>{canEdit ? 'Account Map' : 'See the Map'}</button></p></section>
          </aside>
        </div>
      )}

      {panel && <LinesPanel {...panel} widthsKey="tax-returns" onClose={() => setPanel(null)} />}
      {sheet === 'profile' && <ProfileSheet entity={code} name={name} profile={profile.form ? profile : null} onClose={() => setSheet(null)} onSaved={() => { setSheet(null); onReload(); }} />}
      {sheet === 'cpa' && ret && <CpaSheet name={name} year={year} profile={profile} saved={kept} ret={ret} pl={read.pl} companies={companies} code={code} onClose={() => setSheet(null)} onSaved={(r) => { setSheet(null); onKept(r); }} />}
      {sheet && typeof sheet === 'object' && ret && <MapSheet name={name} profile={profile} ret={ret} maps={maps} only={sheet.map} limited={limited} readOnly={!canEdit} onClose={() => setSheet(null)} onSaved={() => { setSheet(null); onReload(); }} />}
    </div>
  );
}
