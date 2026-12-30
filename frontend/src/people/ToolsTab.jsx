// People > Tools (Neil, 12/16/2026: "Move Sync Employee Codes from Intacct
// into a new section of people module called Tools. Also let's build a full
// records audit there"). HR's desk jobs, one at a time:
//   Records Audit           who is missing something HR must have on file,
//                           or has a document past its expiry - the same list
//                           the morning bell sends HR (hr_record_audit.py),
//                           counted by kind, filtered, exported, and each gap
//                           a way to the tab of the record that fixes it.
//   Employee Codes          Intacct's EMPLOYEEIDs against Nexus's codes
//                           (IntacctEmployeeCodes, drawn in place).
// The 11/17 look: the counts are one sentence (its phrases filter), companies
// are titles over a hairline, people are hairline rows - no tiles, no pills.
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { api } from '../api';
import { ModuleActions } from '../components/ModuleTabs';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { SummaryLine } from './SummaryLine';
import { csvName, downloadCsv } from '../operations/csv';
import { toDateInputValue } from '../lib/datetime';
import PictureIdSheet from './PictureIdSheet';

const IntacctEmployeeCodes = lazy(() => import('../components/IntacctEmployeeCodes'));


// What each kind of gap is called in the sentence, and the record tab that
// fixes it. The words on a row stay the server's (the bell's).
const GAP_KINDS = {
  picture_id:         { words: 'no picture ID',                    tab: 'documents' },
  picture_id_expired: { words: 'picture ID expired',               tab: 'documents' },
  work_auth:          { words: 'work authorization not verified',  tab: 'documents' },
  work_auth_expired:  { words: 'work authorization expired',       tab: 'documents' },
  personal_email:     { words: 'no personal email',                tab: 'overview' },
  emergency:          { words: 'no emergency contact',             tab: 'overview' },
  manager:            { words: 'no manager',                       tab: 'overview' },
  start_date:         { words: 'no start date',                    tab: 'overview' },
  worker_type:        { words: 'no worker type',                   tab: 'overview' },
  certification:      { words: 'certification expired',          tab: 'documents' },
  document:           { words: 'document expired',                 tab: 'documents' },
  contract:           { words: 'contract ended',                   tab: 'overview' },
};
const ORDER = Object.keys(GAP_KINDS);
// A picture ID is checked in Egnyte, not on a tab (Neil, 12/16/2026).
const IN_EGNYTE = new Set(['picture_id', 'picture_id_expired']);
const LATE = new Set(['picture_id_expired', 'work_auth_expired', 'certification', 'document', 'contract']);
// People with no company are their own pick in the Company box: an empty
// value there is All Companies, so they could never be picked (People review, 12/29/2026).
const NO_COMPANY = '__none__';
// A person from an older server carries gaps only: every one reads as a document.
const itemsOf = (p) => p.items?.length ? p.items : (p.gaps || []).map(words => ({ kind: 'document', words }));

const TOOLS = [
  { key: 'audit', label: 'Records Audit' },
  { key: 'codes', label: 'Employee Codes From Intacct' },
];

export default function ToolsTab({ entityName = () => '', canSyncCodes = false, isMobile = false, onOpenPerson, onApplied, toastOk, toastErr }) {
  const tools = TOOLS.filter(t => t.key !== 'codes' || canSyncCodes);
  const [tool, setTool] = useState('audit');
  const shown = tools.some(t => t.key === tool) ? tool : 'audit';

  // Records Audit: the read, the filters.
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [again, setAgain] = useState(0);
  const [kind, setKind] = useState('');
  const [company, setCompany] = useState('');
  const [q, setQ] = useState('');
  const [idOf, setIdOf] = useState(null);   // the person whose picture ID is being checked
  useEffect(() => {
    let live = true;
    api.getRecordsAudit().then(r => { if (live) { setErr(''); setData(r || { people: [] }); } })
      .catch(x => { if (live) setErr(x?.message || "Couldn't load the Records Audit."); });
    return () => { live = false; };
  }, [again]);

  const people = useMemo(() => data?.people || [], [data]);
  const companies = useMemo(() => [...new Set(people.map(p => p.company || ''))], [people]);
  const inCompany = useMemo(() => people.filter(p => !company || (company === NO_COMPANY ? !p.company : p.company === company)), [people, company]);
  const counts = useMemo(() => {
    const n = {};
    for (const p of inCompany) for (const k of new Set(itemsOf(p).map(i => i.kind))) n[k] = (n[k] || 0) + 1;
    return n;
  }, [inCompany]);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const list = useMemo(() => inCompany.filter(p => {
    if (kind && !itemsOf(p).some(i => i.kind === kind)) return false;
    const hay = `${p.name} ${p.jobTitle} ${entityName(p.company)} ${(p.gaps || []).join(' ')}`.toLowerCase();
    return words.every(w => hay.includes(w));
  }), [inCompany, kind, words, entityName]);
  const groups = useMemo(() => {
    const by = new Map();
    for (const p of list) { if (!by.has(p.company)) by.set(p.company, []); by.get(p.company).push(p); }
    return [...by.entries()].map(([id, rows]) => ({ id, name: entityName(id) || 'No Company', rows }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [list, entityName]);

  const exportCsv = () => downloadCsv(csvName('Records Audit', company === NO_COMPANY ? 'No Company' : company ? entityName(company) : '', toDateInputValue(new Date())),
    ['Name', 'Job Title', 'Company', 'What Is Missing'],
    list.map(p => [p.name, p.jobTitle, entityName(p.company), (p.gaps || []).join('; ')]));

  const first = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', flex: '1 1 auto', minWidth: 0, order: 0 }}>
      {tools.length > 1 && (
        <div role="tablist" aria-label="Tool" style={{ display: 'inline-flex', padding: 3, borderRadius: 10, background: 'var(--bg-secondary)', border: '1px solid var(--line)', gap: 2 }}>
          {tools.map(t => (
            <button key={t.key} type="button" role="tab" aria-selected={shown === t.key} onClick={() => setTool(t.key)}
              style={{ padding: '5px 12px', borderRadius: 8, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, whiteSpace: 'nowrap',
                fontWeight: shown === t.key ? 600 : 500, background: shown === t.key ? 'var(--card)' : 'transparent',
                color: shown === t.key ? 'var(--ink)' : 'var(--muted)', boxShadow: shown === t.key ? 'var(--shadow-sm)' : 'none' }}>
              {t.label}
            </button>
          ))}
        </div>
      )}
      {shown === 'audit' && (
        <>
          <label style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', flex: '0 1 240px', minWidth: 160 }}>
            <Search size={14} aria-hidden="true" style={{ position: 'absolute', left: 10, color: 'var(--muted)' }} />
            <input className="form-input" type="search" value={q} onChange={ev => setQ(ev.target.value)} placeholder="Search people or gaps"
              aria-label="Search the Records Audit" style={{ paddingLeft: 30, fontSize: 13, height: 34, width: '100%' }} />
          </label>
          {companies.length > 1 && (
            <select className="form-input" aria-label="Company" value={company} onChange={ev => setCompany(ev.target.value)}
              style={{ height: 34, fontSize: 13, width: 'auto', maxWidth: 240 }}>
              <option value="">All Companies</option>
              {companies.map(id => <option key={id || NO_COMPANY} value={id || NO_COMPANY}>{entityName(id) || 'No Company'}</option>)}
            </select>
          )}
          <span style={{ flex: 1 }} />
          <button type="button" className="secondary-btn" onClick={exportCsv} disabled={!list.length}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <Download size={14} /> Export CSV
          </button>
        </>
      )}
    </div>
  );

  const checked = data?.checked || 0;
  const n = inCompany.length;
  return (
    <div>
      {isMobile ? <div style={{ marginBottom: 14 }}>{first}</div> : <ModuleActions>{first}</ModuleActions>}

      {shown === 'codes' ? (
        <Suspense fallback={<SkeletonBlocks count={3} height={56} />}>
          <IntacctEmployeeCodes inline onApplied={onApplied} toastOk={toastOk} toastErr={toastErr} />
        </Suspense>
      ) : err ? (
        <ErrorBanner message={err} onRetry={() => { setErr(''); setAgain(a => a + 1); }} />
      ) : !data ? (
        <SkeletonBlocks count={4} height={44} />
      ) : (
        <>
          <SummaryLine label="Records Audit summary" parts={[
            { key: 'n', words: n
              ? <><span className="nx-sum-lead">{n} of {checked || n} {checked === 1 ? 'person' : 'people'}</span> need something on file</>
              : <span className="nx-sum-lead">Every record has what HR must have on file</span>,
              onClick: kind ? () => setKind('') : undefined, title: kind ? 'Show everyone' : undefined },
            ...ORDER.filter(k => counts[k]).map(k => ({
              key: k, words: `${counts[k]} ${GAP_KINDS[k].words}`, pressed: kind === k,
              tone: LATE.has(k) ? 'bad' : undefined, title: `Show only ${GAP_KINDS[k].words}`,
              onClick: () => setKind(kind === k ? '' : k),
            })),
          ]} />
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>
            Checked every morning; HR&apos;s department head and backup get one notification per company until these are fixed. A gap opens the person on the tab that fixes it; a picture ID opens their Egnyte folder to check it there.
          </div>

          {n > 0 && !list.length && (
            <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 24 }}>Nobody here matches. <button type="button" className="nx-sum-btn" onClick={() => { setKind(''); setQ(''); }}>Clear the filters</button></div>
          )}

          {groups.map(g => (
            <section key={g.id} aria-label={g.name} style={{ marginTop: 26 }}>
              <div className="pr-ov-head" style={{ marginBottom: 0 }}>
                <h3>{g.name}</h3>
                <span className="pr-ov-meta">{g.rows.length} {g.rows.length === 1 ? 'person' : 'people'}</span>
              </div>
              {g.rows.map(p => (
                <div key={p.id} style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'minmax(180px, 260px) minmax(0, 1fr)', gap: '4px 24px', padding: '10px 0', borderBottom: '1px solid var(--line)', fontSize: 13, alignItems: 'baseline' }}>
                  <div style={{ minWidth: 0 }}>
                    <button type="button" className="pr-link" onClick={() => onOpenPerson?.(p.id, 'overview')}
                      style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', fontWeight: 600, cursor: 'pointer', textAlign: 'left' }}>
                      {p.name}
                    </button>
                    {p.jobTitle && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 1 }}>{p.jobTitle}</div>}
                  </div>
                  <div style={{ lineHeight: 1.6 }}>
                    {itemsOf(p).map((it, i) => (
                      <span key={`${it.kind}-${i}`}>
                        {i > 0 && <span style={{ color: 'var(--muted)' }}>, </span>}
                        <button type="button" className="pr-link"
                          onClick={() => IN_EGNYTE.has(it.kind) ? setIdOf(p) : onOpenPerson?.(p.id, GAP_KINDS[it.kind]?.tab || 'documents')}
                          title={IN_EGNYTE.has(it.kind) ? `Check ${p.name}'s picture ID in Egnyte` : `Open ${p.name}'s ${GAP_KINDS[it.kind]?.tab === 'overview' ? 'Overview' : 'Documents'}`}
                          style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', cursor: 'pointer', textAlign: 'left',
                            color: LATE.has(it.kind) ? 'hsl(var(--color-red))' : 'var(--ink)', fontWeight: kind === it.kind ? 600 : 400 }}>
                          {it.words}
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          ))}
        </>
      )}
      {idOf && (
        <PictureIdSheet person={idOf} toastErr={toastErr} onClose={() => setIdOf(null)}
          onSeen={() => { toastOk?.(`${idOf.name}'s picture ID is recorded.`); setIdOf(null); setAgain(a => a + 1); }} />
      )}
    </div>
  );
}
