import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRight, Circle, CircleAlert, CircleCheck, CircleDashed, CircleEqual, FileUp, TrendingDown, TrendingUp } from 'lucide-react';
import { api } from '../../../api';
import ProgressTrack from '../../../ui/ProgressTrack';
import { ErrorBanner, SkeletonBlocks } from '../../AsyncState';
import { BarSearchSlot } from '../reportControls';
import { iso } from '../reportModel';
import { lookLikePerson } from '../entities/entityWords';
import { fig } from './FormTable';
import ReturnPage from './ReturnPage';
import { ProfileSheet } from './sheets';
import { AddReturnsSheet, AskSheet } from './manySheets';
import { BOOK_WORDS, FORMS, buildReturn, compareReturn, cpaOf, formWords, headline, netGap, noActivity, perReturn, sameTotal } from './engine';
import { notPlaced, questions } from './checks';
import { projectReturn } from './project';
import { cleanName, isCompany, mainEntities, mapsFor, readRunning, readYear, ready, running, yearsOf } from './data';
import './tax.css';

// Accounting > Tax Returns (Neil, 12/22/2026: "make sure we can create tax
// returns easily using our own bookkeeping numbers ... create tax projections
// and also cross verify a CPA's work against our projections"). One screen in
// place of the eight draft reports: every company with the form it files, how
// our books compare with the CPA's return, and what to ask. The address is
// `tax-returns:<year>` and `tax-returns:<year>:<entity>`.
export const TAX_SUB = 'tax-returns';
export const parseTaxSub = (sub) => { const [, y, code] = String(sub || '').split(':'); return { year: /^20\d\d$/.test(y || '') ? Number(y) : null, code: code || '' }; };
const money = (n) => `$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const MARK = { same: [CircleEqual, 'is-none'], off: [CircleAlert, 'is-off'], ok: [CircleCheck, 'is-ok'], none: [CircleDashed, 'is-none'], setup: [Circle, 'is-none'], up: [TrendingUp, 'is-ok'], down: [TrendingDown, 'is-none'], wait: [CircleDashed, 'is-none'] };

const notSet = (company, profile) => {
  if (!FORMS[profile?.form]) return { ...company, group: 'setup', mark: 'setup', sub: 'No form picked', say: 'Pick a Form', more: 'Then it fills in from the books.' };
  return ready(profile) ? null : { ...company, group: 'setup', mark: 'setup', sub: formWords(profile), say: 'Pick a Book', more: 'Cash or Accrual, as on the return.' };
};
const filesWords = (profile) => `${formWords(profile)}, ${BOOK_WORDS[profile.book]}${profile.yearEnd ? `, year ends ${profile.yearEnd.replace('-', '/')}` : ''}`;
/** One company's finished year in words: which group it is in, its mark and what to say. */
export function readRow(company, { profile, kept, sections, maps, year }) {
  const blank = notSet(company, profile);
  if (blank) return blank;
  const sub = filesWords(profile);
  if (!sections) return { ...company, group: 'none', mark: 'none', sub, say: 'Could not read its books', more: '' };
  const ret = buildReturn(profile, sections, { maps });
  const row = { ...company, sub, net: headline(ret).value, kind: headline(ret).id === 'r23' || headline(ret).id === 'e21' ? 'rental ' : '' };
  const cpa = cpaOf(kept, profile);
  const compared = compareReturn(ret, cpa);
  if (!compared.on && noActivity(ret)) return { ...row, net: undefined, group: 'empty', mark: 'none', say: 'Nothing in our books', more: `No income or expense was posted for ${year}.` };
  const open = questions(ret, { cpa, year }).filter((q) => !kept?.notes?.[q.key]?.done).map((q) => ({ ...q, note: kept?.notes?.[q.key]?.text || '' }));
  const lead = (list) => (list.length ? `${list[0].title}.${list.length > 1 ? ` ${list.length - 1} more to ask.` : ''}` : '');
  if (!compared.on) return { ...row, open, group: 'none', mark: 'none', say: 'Ready to check', more: lead(open) || 'Add the CPA\'s PDF.' };
  const off = compared.differs.length;
  const agree = compared.count === 1 ? 'Its one line agrees' : compared.count === 2 ? 'Both lines agree' : `All ${compared.count} lines agree`;
  if (!off && !open.length) return { ...row, open, group: 'ok', mark: 'ok', say: compared.count ? agree : 'Agrees: nothing on either', more: '' };
  const gap = netGap(ret, compared); const total = sameTotal(ret, compared);
  return { ...row, open, group: total ? 'lines' : gap === null ? 'some' : 'off', mark: total ? (off ? 'same' : 'ok') : 'off', say: off ? `${off} of ${compared.count} lines ${off === 1 ? 'differs' : 'differ'}` : agree, more: total || gap === null ? lead(open) : [`Net income is ${money(gap)} apart.`, lead(open.filter((q) => q.key !== 'net'))].join(' ') };
}
/** One company's running year: where it is heading, and against the year before. `read` is undefined while it is on its way, null when it failed. */
export function projectRow(company, { profile, kept, read, maps, year }) {
  const blank = notSet(company, profile);
  if (blank) return blank;
  const sub = filesWords(profile);
  if (read === undefined) return { ...company, sub, group: 'wait', mark: 'wait', say: 'Reading the books', more: '' };
  if (!read) return { ...company, sub, group: 'none', mark: 'none', say: 'Could not read its books', more: 'Open it to try again.' };
  const p = projectReturn(profile, read.rows, { months: read.months, closed: read.closed, maps, typed: kept?.estimates || {} });
  if (noActivity(p.all) && noActivity(p.last)) return { ...company, sub, group: 'empty', mark: 'none', say: 'Nothing in our books', more: '' };
  const now = perReturn(p.all); const was = perReturn(p.last); const d = now - was;
  const typed = Object.keys(kept?.estimates || {}).length;
  return { ...company, sub, net: now, group: now < 0 ? 'down' : 'up', mark: now < 0 ? 'down' : 'up', kind: '', say: Math.abs(d) < 1 ? `The same as ${year - 1}` : `${money(d)} ${d > 0 ? 'better' : 'lower'} than ${year - 1}`, more: [`${year - 1} was ${was < 0 ? 'a loss' : 'income'} of ${money(was)}.`, notPlaced(p.all), typed ? `${plural(typed, 'figure')} typed.` : ''].filter(Boolean).join(' ') };
}
const GROUPS = [['off', 'Net Income Is Different'], ['some', 'Some Lines Differ'], ['lines', 'Same Net Income, Different Lines'], ['up', 'Heading for Income'], ['down', 'Heading for a Loss'], ['wait', 'Still Reading'], ['none', 'CPA\'s Return Not Added'], ['ok', 'Agrees'], ['empty', 'No Activity'], ['setup', 'Not Set Up']];

export default function TaxReturns({ sub, onSubChange, canEdit = false, limited = false }) {
  const today = iso(new Date());
  const years = yearsOf(today);
  const at = parseTaxSub(sub);
  const year = years.includes(at.year) ? at.year : years[years.length - 2];
  const [data, setData] = useState(null);        // { year, profiles, returns, before, lines }
  const [entities, setEntities] = useState(null);
  const [books, setBooks] = useState(null);      // { key, byEntity, failed }
  const [error, setError] = useState('');
  const [tries, setTries] = useState(0);
  const [others, setOthers] = useState(false);
  const [setup, setSetup] = useState(null);
  const [runs, setRuns] = useState({ key: '', by: new Map() });   // a running year, company by company
  const [sheet, setSheet] = useState('');                         // 'add' | 'ask'
  const go = useCallback((y, code = '') => onSubChange?.([TAX_SUB, y, code].filter(Boolean).join(':')), [onSubChange]);

  const load = useCallback(async () => { const d = await api.getAccountingTaxReturns(year); setData({ ...d, year }); return d; }, [year]);
  useEffect(() => {
    let alive = true;
    setError('');
    Promise.all([api.getAccountingTaxReturns(year), api.getAccountingLocations()])
      .then(([d, l]) => { if (alive) { setData({ ...d, year }); setEntities(l?.entities || []); } })
      .catch(() => { if (alive) setError('Could not load the tax returns.'); });
    return () => { alive = false; };
  }, [year, tries]);

  const here = data?.year === year ? data : null;
  const byCode = useMemo(() => new Map((here?.profiles || []).map((p) => [p.entity, p])), [here]);
  const mains = useMemo(() => mainEntities(entities).map((e) => ({ code: e.code, name: cleanName(e.name) })).sort((a, b) => a.name.localeCompare(b.name)), [entities]);
  const elsewhere = useMemo(() => (here ? mains.filter((e) => { const p = byCode.get(e.code); return p ? !isCompany(p) : lookLikePerson(e.name); }) : []), [mains, byCode, here]);
  const companies = useMemo(() => mains.filter((e) => !elsewhere.includes(e)), [mains, elsewhere]);
  const profiles = useMemo(() => companies.map((c) => byCode.get(c.code)).filter(Boolean), [companies, byCode]);
  const live = year === years[years.length - 1];
  const key = here && entities ? JSON.stringify([year, profiles.map((p) => [p.entity, p.form, p.book, p.yearEnd]), tries]) : '';
  useEffect(() => {
    if (!key || at.code) return undefined;
    let alive = true;
    // A company with its own year end may still be running under a year that is over for the rest.
    const now = profiles.filter((p) => running(year, p, today));
    setRuns((r) => (r.key === key ? r : { key, by: new Map() }));   // coming back from a company keeps what is on screen while it is read again
    readRunning(api, year, now, today, (code, read) => setRuns((r) => (r.key === key ? { key, by: new Map(r.by).set(code, read) } : r)), () => alive);
    if (!live) readYear(api, year, profiles.filter((p) => !now.includes(p))).then((b) => { if (alive) setBooks({ ...b, key }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` says everything the read depends on
  }, [key, at.code]);
  const onKept = useCallback((r) => setData((d) => (d && d.year === r.year ? { ...d, returns: [...d.returns.filter((x) => x.entity !== r.entity), r] } : d)), []);

  if (error) return <div className="txr"><ErrorBanner message={error} onRetry={() => setTries((n) => n + 1)} /></div>;
  if (at.code) {
    if (!here || !entities) return <div className="txr"><div className="txr-bar"><span className="txr-gap" /><BarSearchSlot /></div><SkeletonBlocks count={6} height={44} /></div>;
    const c = mains.find((e) => e.code === at.code);
    return <ReturnPage key={at.code} code={at.code} name={c?.name || at.code} year={year} years={years} today={today} data={here} companies={companies} canEdit={canEdit} limited={limited}
      onGo={(code) => go(year, code)} onYear={(y) => go(y, at.code)} onKept={onKept} onReload={load} />;
  }

  const shown = live ? (here && entities ? runs : null) : books && books.key === key ? books : null;
  const rows = shown ? companies.map((c) => {
    const profile = byCode.get(c.code); const its = { profile, kept: here.returns.find((r) => r.entity === c.code), maps: profile ? mapsFor(here.lines, profile) : {}, year };
    return ready(profile) && running(year, profile, today) ? projectRow(c, { ...its, read: runs.key === key ? runs.by.get(c.code) : undefined }) : readRow(c, { ...its, sections: shown.byEntity?.get(c.code) });
  }) : [];
  if (live) rows.sort((x, y) => Math.abs(y.net || 0) - Math.abs(x.net || 0) || x.name.localeCompare(y.name));
  const many = (...groups) => rows.filter((r) => groups.includes(r.group)).length;
  const added = many('ok', 'lines', 'off', 'some'); const agree = many('ok', 'lines');
  const asked = rows.filter((r) => r.open?.length); const asks = asked.reduce((n, r) => n + r.open.length, 0);
  const filing = rows.length - many('setup', 'empty'); const up = many('up'); const down = many('down'); const reading = many('wait');
  return (
    <div className="txr">
      <div className="txr-bar">
        <div className="txr-years" role="group" aria-label="Tax year">{years.map((y) => <button key={y} type="button" aria-pressed={y === year} onClick={() => go(y)}>{y}{y === years[years.length - 1] ? ' Projection' : ''}</button>)}</div>
        <span className="txr-gap" />
        {!live && canEdit && shown && <button type="button" className="secondary-btn" onClick={() => setSheet('add')} style={{ height: 30, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}><FileUp size={14} aria-hidden="true" />Add CPA Returns</button>}
        <BarSearchSlot />
      </div>
      {!shown ? <div style={{ marginTop: 28 }}><SkeletonBlocks count={7} height={56} /></div> : (<>
        <div className="txr-lead">
          <h2>{live ? (reading && !up && !down ? `Working out ${year}, company by company` : `${year} projected: ${up} heading for income, ${down} for a loss`) : added === 0 ? `${plural(filing, 'return')} for ${year}, filled in from our books` : `${agree} of ${added} CPA returns have the same net income as our books`}</h2>
          <p>{live ? 'What is posted so far, and the rest of the year from last year. Open one to see why, or to type your own figures.' : added === 0 ? 'Add the CPA\'s PDFs, all at once if you like, and every line is checked against our numbers. ' : filing > added ? `${plural(filing - added, 'return')} still to add. ` : 'Every return is in. '}{!live && asks > 0 && <button type="button" className="txr-link" onClick={() => setSheet('ask')}>{plural(asks, 'thing')} worth asking the CPA</button>}</p>
          {!live && added > 0 && <div className="txr-track"><ProgressTrack value={filing ? added / filing : 0} label="CPA returns added" valueText={`${added} of ${filing}`} note={`${added} of ${filing} CPA returns added`} /></div>}
        </div>
        {GROUPS.map(([k, title]) => {
          const list = rows.filter((r) => r.group === k); if (!list.length) return null;
          return (
            <section key={k} className={`txr-group${k === 'setup' ? ' is-setup' : ''}`}>
              <h3>{title || 'Companies'} <span>{list.length}</span></h3>
              {list.map((r) => {
                const [Icon, tone] = MARK[r.mark];
                return (
                  <button key={r.code} type="button" className="txr-co" onClick={() => (k === 'setup' && canEdit ? setSetup(r) : go(year, r.code))}>
                    <span className={`txr-mark ${tone}`}><Icon size={18} strokeWidth={2} aria-hidden="true" /></span>
                    <span className="txr-name">{r.name}{k !== 'setup' && <span className="txr-sub">{r.sub}</span>}</span>
                    <span className="txr-net">{r.net === undefined ? '' : <>{fig(r.net)}<span className="txr-sub">{live ? 'projected' : `${r.kind}${r.net < 0 ? 'loss' : 'income'}`}</span></>}</span>
                    <span className="txr-say"><b>{r.say}</b>{k !== 'setup' && r.more}</span>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                );
              })}
            </section>
          );
        })}
        {elsewhere.length > 0 && (
          <p className="txr-more" style={{ color: 'var(--text-secondary)', lineHeight: 1.6, maxWidth: 720 }}>
            {plural(elsewhere.length, 'entity', 'entities')} not listed: people, whose personal returns are not here yet, and companies with no US return. <button type="button" className="txr-link" aria-expanded={others} onClick={() => setOthers((v) => !v)}>{others ? 'Hide Them' : 'Show Them'}</button>
            {others && <span style={{ display: 'block', marginTop: 8 }}>{elsewhere.map((e, i) => <span key={e.code}>{i > 0 && ', '}{canEdit ? <button type="button" className="txr-link" style={{ fontWeight: 500 }} onClick={() => setSetup(e)}>{e.name}</button> : e.name}</span>)}</span>}
          </p>
        )}
      </>)}
      {setup && <ProfileSheet entity={setup.code} name={setup.name} profile={byCode.get(setup.code)} onClose={() => setSetup(null)} onSaved={() => { setSetup(null); load(); }} />}
      {sheet === 'add' && shown && <AddReturnsSheet year={year} years={years} companies={companies} data={here} books={books} onClose={() => setSheet('')} onSaved={(all) => { if (all) setSheet(''); load(); }} />}
      {sheet === 'ask' && <AskSheet year={year} list={asked} onOpen={(code) => { setSheet(''); go(year, code); }} onClose={() => setSheet('')} />}
    </div>
  );
}
