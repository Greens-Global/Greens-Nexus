import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRight, Circle, CircleAlert, CircleCheck, CircleDashed, CircleEqual } from 'lucide-react';
import { api } from '../../../api';
import ProgressTrack from '../../../ui/ProgressTrack';
import { ErrorBanner, SkeletonBlocks } from '../../AsyncState';
import { BarSearchSlot } from '../reportControls';
import { iso } from '../reportModel';
import { lookLikePerson } from '../entities/entityWords';
import { fig } from './FormTable';
import ReturnPage from './ReturnPage';
import { ProfileSheet } from './sheets';
import { BOOK_WORDS, FORMS, buildReturn, compareReturn, formWords, headline, sameTotal } from './engine';
import { questions } from './checks';
import { cleanName, isCompany, mainEntities, mapsFor, readYear, ready, running, yearsOf } from './data';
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
const MARK = { same: [CircleEqual, 'is-none'], off: [CircleAlert, 'is-off'], ok: [CircleCheck, 'is-ok'], none: [CircleDashed, 'is-none'], setup: [Circle, 'is-none'] };

/** One company's row in words: which group it is in, its mark and what to say. */
function readRow(company, { profile, kept, sections, maps, year, today }) {
  if (!FORMS[profile?.form]) return { ...company, group: 'setup', mark: 'setup', sub: 'No form picked', say: 'Pick a Form', more: 'Then it fills in from the books.' };
  const words = formWords(profile);
  if (!ready(profile)) return { ...company, group: 'setup', mark: 'setup', sub: words, say: 'Pick a Book', more: 'Cash or Accrual, as on the return.' };
  const sub = `${words}, ${BOOK_WORDS[profile.book]}`;
  if (!sections) return { ...company, group: 'none', mark: 'none', sub, say: 'Could not read its books', more: '' };
  const ret = buildReturn(profile, sections, { maps });
  const row = { ...company, sub, net: headline(ret).value, kind: headline(ret).id === 'r23' || headline(ret).id === 'e21' ? 'rental ' : '' };
  if (running(year, profile, today)) return { ...row, group: 'live', mark: 'none', say: 'See the Projection', more: 'The rest of the year, estimated.' };
  const compared = compareReturn(ret, kept?.cpa);
  const asks = questions(ret, { cpa: kept?.cpa }).filter((q) => !kept?.notes?.[q.key]?.done);
  const lead = (list) => (list.length ? `${list[0].title}.${list.length > 1 ? ` ${list.length - 1} more to ask.` : ''}` : '');
  if (!compared.on) return { ...row, group: 'none', mark: 'none', asks: asks.length, say: 'Ready to check', more: lead(asks) || 'Add the CPA\'s PDF.' };
  const off = compared.differs.length;
  if (!off && !asks.length) return { ...row, group: 'ok', mark: 'ok', say: `All ${compared.count} lines agree`, more: '' };
  const total = sameTotal(ret, compared);
  return { ...row, group: total ? 'lines' : 'off', mark: total ? (off ? 'same' : 'ok') : 'off', asks: asks.length, say: off ? `${off} of ${compared.count} lines ${off === 1 ? 'differs' : 'differ'}` : `All ${compared.count} lines agree`, more: total ? lead(asks) : [`Net income is ${money(ret.net - (Number(kept.cpa.m1) || 0))} apart.`, lead(asks.filter((q) => q.key !== 'net'))].join(' ') };
}
const GROUPS = [['off', 'Net Income Is Different'], ['lines', 'Same Net Income, Different Lines'], ['live', ''], ['none', 'CPA\'s Return Not Added'], ['ok', 'Agrees'], ['setup', 'Not Set Up']];

export default function TaxReturns({ sub, onSubChange, canEdit = false, limited = false }) {
  const today = iso(new Date());
  const years = yearsOf(today);
  const at = parseTaxSub(sub);
  const year = years.includes(at.year) ? at.year : years[2];
  const [data, setData] = useState(null);        // { year, profiles, returns, before, lines }
  const [entities, setEntities] = useState(null);
  const [books, setBooks] = useState(null);      // { key, byEntity, failed }
  const [error, setError] = useState('');
  const [tries, setTries] = useState(0);
  const [others, setOthers] = useState(false);
  const [setup, setSetup] = useState(null);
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
  const key = here && entities ? JSON.stringify([year, profiles.map((p) => [p.entity, p.form, p.book, p.yearEnd]), tries]) : '';
  useEffect(() => {
    if (!key || at.code) return undefined;
    let alive = true;
    readYear(api, year, profiles).then((b) => { if (alive) setBooks({ ...b, key }); });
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

  const shown = books && books.key === key ? books : null;
  const rows = shown ? companies.map((c) => { const profile = byCode.get(c.code); return readRow(c, { profile, kept: here.returns.find((r) => r.entity === c.code), sections: shown.byEntity.get(c.code), maps: profile ? mapsFor(here.lines, profile) : {}, year, today }); }) : [];
  const live = year === years[3];
  const added = rows.filter((r) => ['ok', 'lines', 'off'].includes(r.group)).length; const agree = rows.filter((r) => ['ok', 'lines'].includes(r.group)).length; const asks = rows.reduce((n, r) => n + (r.asks || 0), 0);
  const filing = rows.filter((r) => r.group !== 'setup').length;
  return (
    <div className="txr">
      <div className="txr-bar">
        <div className="txr-years" role="group" aria-label="Tax year">{years.map((y) => <button key={y} type="button" aria-pressed={y === year} onClick={() => go(y)}>{y}{y === years[3] ? ' Projection' : ''}</button>)}</div>
        <span className="txr-gap" /><BarSearchSlot />
      </div>
      {!shown ? <div style={{ marginTop: 28 }}><SkeletonBlocks count={7} height={56} /></div> : (<>
        <div className="txr-lead">
          <h2>{live ? `${year} so far, from our books` : added === 0 ? `${plural(filing, 'return')} for ${year}, filled in from our books` : `${agree} of ${added} CPA returns have the same net income as our books`}</h2>
          <p>{live ? 'Open a company to see where its year is heading and what the return will look like.' : added === 0 ? 'Open one, add the CPA\'s PDF, and every line is checked against our numbers.' : [filing > added ? `${plural(filing - added, 'return')} still to add.` : 'Every return is in.', asks ? `${plural(asks, 'thing')} worth asking about.` : ''].filter(Boolean).join(' ')}</p>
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
                    <span className="txr-net">{r.net === undefined ? '' : <>{fig(r.net)}<span className="txr-sub">{live ? 'so far' : `${r.kind}${r.net < 0 ? 'loss' : 'income'}`}</span></>}</span>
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
    </div>
  );
}
