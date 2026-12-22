// KPIs (Neil, 12/21/2026: "we should be able to add in KPIs and really connect
// these and track them as best as possible"). One list (backend/perf_kpis.py)
// behind a goal's measure, a person's page and their review: KpiPicker measures
// a goal by one, KpiFormModal gives one to people or - HR and principals - to
// a whole role, PersonKpis is what somebody who leads the person sees. A
// number comes from data Nexus already holds, or is entered once a month.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Gauge, PenLine, Plus } from 'lucide-react';
import { api } from '../api';
import { Modal, PersonMultiSelect } from '../tasks/components';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import LoadingButton from '../ui/LoadingButton';
import HoldButton from '../ui/HoldButton';
import { Segmented } from './MyNumbers';
import { RateModal } from './Score';
import { goalTeams } from './teamTree';
import { card, cardHead, HD, KPI_WORD, LBL, muted } from './lib';

const BIG = { fontSize: /* type-ok: iOS zooms a field under 16px */ 16 };
const isSite = (k) => String(k || '').startsWith('site:');

/** What can be picked for these people - null while it loads, {} when it could not be read. */
export function useKpiOptions(people, on = true, site = '') {
  const key = on ? `${[...people].sort().join(',')}|${site}` : '';
  const [got, setGot] = useState({ key: '', data: null });
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    const [who, at] = key.split('|');
    Promise.resolve(api.perfKpiOptions(who ? who.split(',') : [], at)).then((data) => { if (live) setGot({ key, data: data || {} }); })
      .catch(() => { if (live) setGot({ key, data: {} }); });
    return () => { live = false; };
  }, [key, on]);
  // The last answer stays up while the next one loads: the list never blinks.
  return on ? got.data : {};
}

// `lead` - for one person: the KPIs they have a number for come first and the
// rest wait behind one line, so the target is never a long scroll away.
export function KpiPicker({ kpis: every, value, onChange, noneLabel = '', noneHint = '', lead = false }) {
  const [all, setAll] = useState(false);
  const has = every.filter((k) => k.now || k.always || k.key === value);
  const fold = lead && !all && every.some((k) => k.now) && every.length - has.length > 1;
  const kpis = fold ? has : every;
  const groups = [...new Set(kpis.map((k) => k.group))];
  const row = (key, name, sub, now, word) => (
    <button key={key || 'none'} type="button" role="radio" aria-checked={value === key} className="nx-kpi-row" onClick={() => onChange(key)}>
      <i aria-hidden="true" />
      <span><b>{name}</b><small>{sub}</small></span>
      {now ? <em>{now}<small>{word}</small></em> : <em />}
    </button>
  );
  return (
    <div className="nx-kpi-pick" role="radiogroup" aria-label="Measured By">
      {groups.map((g) => (
        <div key={g}>
          <div style={{ ...LBL, paddingBottom: 6 }}>{g}</div>
          {kpis.filter((k) => k.group === g).map((k) => row(k.key, k.label, k.from, k.now, k.nowWord))}
        </div>
      ))}
      {fold && <div className="nx-kpi-foot"><button type="button" className="nx-me-link" onClick={() => setAll(true)}>Show {every.length - has.length} More They Have No Number For Yet</button></div>}
      {noneLabel && <div className="nx-kpi-foot">{row('', noneLabel, noneHint)}</div>}
    </div>
  );
}

/** Which storage site a site KPI reads, per person. Nexus suggests; a person confirms by saving. */
export function SitePick({ opts, sites, onChange, role = false }) {
  const choices = opts?.sites || [];
  const people = role ? [{ email: '', name: 'Site' }] : (opts?.people || []);
  if (!choices.length || !people.length) return null;
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {people.map((p) => {
        const v = sites[p.email] ?? p.site ?? '';
        return (
          <label key={p.email} style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ ...LBL, minWidth: people.length > 1 ? 160 : 0 }}>{people.length > 1 ? p.name : 'Site'}</span>
            <select className="form-input" value={v} onChange={(e) => onChange({ ...sites, [p.email]: e.target.value })} aria-label={people.length > 1 ? `Site for ${p.name}` : 'Site'} style={{ ...BIG, maxWidth: 260 }}>
              <option value="">{role ? 'Each Person\'s Own Site' : 'Pick a Site'}</option>
              {choices.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {!role && v && v === p.site && !p.confirmed && <span style={{ ...muted, fontSize: 12 }}>From their location in People - check it is right.</span>}
          </label>
        );
      })}
    </div>
  );
}

/** {email: site} as the form stands: what was picked, else what each person came with. */
export const sitesOf = (opts, sites) => Object.fromEntries((opts?.people || []).map((p) => [p.email, sites[p.email] ?? p.site ?? '']));

const NEW = 'new';

// `people`: who the viewer leads (My Team's rows). `defaults.people` preselects.
export function KpiFormModal({ ctx, people = [], defaults = {}, onClose, onSaved, toastErr }) {
  const [who, setWho] = useState('people');
  const [owners, setOwners] = useState(defaults.people || []);
  const [roles, setRoles] = useState([]);
  const [role, setRole] = useState('');
  const [kpi, setKpi] = useState('');
  const [f, setF] = useState({ name: '', unit: '%', direction: 'high', description: '' });
  const [target, setTarget] = useState('');
  const [sites, setSites] = useState({});
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!ctx?.canSetRoleKpis) return undefined;
    let live = true;
    api.perfKpiRoles().then((r) => { if (live) setRoles(Array.isArray(r) ? r : []); }).catch(() => {});
    return () => { live = false; };
  }, [ctx]);
  const forRole = who === 'role';
  const opts = useKpiOptions(forRole ? [] : owners);
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));
  const list = [...(opts?.kpis || [])];
  const picked = list.find((k) => k.key === kpi);
  const fresh = kpi === NEW;
  const unit = fresh ? f.unit : picked?.unit;
  const low = (fresh ? f.direction : picked?.good) === 'low';
  async function save() {
    const no = (m) => { setErr(m); return false; };
    if (forRole ? !role : !owners.length) return no(forRole ? 'Pick the role.' : 'Pick who has it.');
    if (!kpi) return no('Pick the KPI.');
    if (fresh && !f.name.trim()) return no('Name the KPI.');
    if (target === '') return no('Set the target.');
    setErr('');
    try {
      const out = await api.perfKpiGive({ ...(fresh ? { ...f, name: f.name.trim() } : { kpi }), target: Number(target),
        ...(forRole ? { role_id: role, site: isSite(kpi) ? (sites[''] || '') : '' } : { people: owners, sites: isSite(kpi) ? sitesOf(opts, sites) : {} }) });
      return () => onSaved?.(out);
    } catch (e) { setErr(e?.message || 'Could not add the KPI.'); toastErr?.(e?.message || 'Could not add the KPI.'); throw e; }
  }
  const seg = (label, value, onChange, options) => <Segmented label={label} value={value} onChange={onChange} options={options} />;
  return (
    <Modal title="Add KPI" onClose={onClose} isDirty={!!(kpi || target)} footer={<>
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <LoadingButton onClick={save} busyLabel="Adding…" doneLabel="Added">Add KPI</LoadingButton></>}>
      <div style={{ display: 'grid', gap: 22, alignContent: 'start' }}>
        {err && <ErrorBanner message={err} />}
        <div className="nx-kpi-field"><span style={LBL}>Who Has It</span>
          {roles.length > 0 && <div>{seg('Who has it', who, setWho, [{ key: 'people', label: 'People' }, { key: 'role', label: 'A Whole Role' }])}</div>}
          {forRole ? (
            <select className="form-input" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role" style={{ ...BIG, maxWidth: 420 }}>
              <option value="">Pick a Role</option>
              {roles.map((r) => <option key={r.id} value={r.id}>{r.name} ({r.people} {r.people === 1 ? 'person' : 'people'})</option>)}
            </select>
          ) : <PersonMultiSelect value={owners} onChange={setOwners} people={people} teams={goalTeams(people, ctx?.email)} placeholder="Pick one person, several, or a whole team" addTitle="Add someone" />}
        </div>
        <div className="nx-kpi-field"><span style={LBL}>What To Track</span>
          {opts === null ? <SkeletonBlocks count={3} height={40} /> : (
            <KpiPicker kpis={[...list, { key: NEW, group: 'Something Else', label: 'A New KPI', from: 'Whoever leads them enters it once a month, with a short reason', now: '', always: true }]} value={kpi} onChange={setKpi} lead={!forRole && owners.length === 1} />
          )}
        </div>
        {fresh && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
            <label className="nx-kpi-field"><span style={LBL}>Name</span>
              <input className="form-input" style={BIG} value={f.name} onChange={(e) => set('name')(e.target.value)} placeholder="Online Reviews Answered" autoFocus /></label>
            <label className="nx-kpi-field"><span style={LBL}>What It Counts (Optional)</span>
              <input className="form-input" style={BIG} value={f.description} onChange={(e) => set('description')(e.target.value)} placeholder="Reviews with a reply within a day" /></label>
          </div>
        )}
        {isSite(kpi) && <SitePick opts={opts} sites={sites} onChange={setSites} role={forRole} />}
        {kpi && (
          <div className="nx-kpi-field"><span style={LBL}>Target{low ? ' (At Most)' : ''}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
              <input className="form-input" type="number" inputMode="decimal" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Target" placeholder={unit === '%' ? '95' : '10'} style={{ ...BIG, width: 120 }} />
              {fresh ? <>
                {seg('Unit', f.unit, set('unit'), [{ key: '%', label: 'Percent' }, { key: 'count', label: 'Number' }])}
                {seg('Better', f.direction, set('direction'), [{ key: 'high', label: 'Higher Is Better' }, { key: 'low', label: 'Lower Is Better' }])}
              </> : <span style={muted}>{[unit === '%' ? 'percent' : '', picked?.now ? `they are at ${picked.now} ${picked.nowWord}` : ''].filter(Boolean).join(', ')}</span>}
            </div></div>
        )}
      </div>
    </Modal>
  );
}

/** One KPI on one line: the name and where it comes from, the number, the target, the trend, the state in words. */
export function KpiLine({ k, children = null }) {
  return (
    <div className="nx-me-kpi" data-kpi={k.key}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{k.name}</div>
        <div className="nx-me-sub">{k.from}</div>
        {children}
      </div>
      <div className="nx-me-now">{k.display || '-'}</div>
      <div className="nx-me-sub">Target {k.targetText}</div>
      <div className="nx-me-sub">{k.trend}</div>
      <div className={`nx-me-state is-${k.status}`}>{KPI_WORD[k.status]}</div>
    </div>
  );
}

// A new target, or stop it for this person (ended, never deleted - giving it again brings it back).
function KpiChange({ k, email, first, onClose, onSaved, toastErr }) {
  const [target, setTarget] = useState(k.target);
  const save = async () => {
    if (target === '' || Number(target) === k.target) return false;
    try { await api.perfKpiGive({ kpi: k.key, target: Number(target), people: [email], sites: k.site ? { [email]: k.site } : {} }); return () => onSaved('Target changed.'); }
    catch (e) { toastErr?.(e?.message || 'Could not save.'); throw e; }
  };
  return (
    <Modal title={k.name} onClose={onClose} isDirty={Number(target) !== k.target} footer={<>
      <span style={{ marginRight: 'auto' }}><HoldButton label="Stop Tracking" doneLabel="Stopped" onConfirm={() => api.perfKpiEnd(k.targetId)} onDone={() => onSaved(`${k.name} stopped for ${first}.`)} /></span>
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <LoadingButton onClick={save}>Save</LoadingButton></>}>
      <label className="nx-kpi-field"><span style={LBL}>Target{k.good === 'low' ? ' (At Most)' : ''}{k.unit === '%' ? ' (%)' : ''}</span>
        <input className="form-input" type="number" inputMode="decimal" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Target" style={{ ...BIG, width: 140 }} /></label>
      <p style={{ ...muted, margin: '14px 0 0' }}>{first} is at {k.display || 'no number yet'}, {k.from.toLowerCase().startsWith('entered') ? 'entered once a month' : `from ${k.from.replace(/^(.*), from Cubby$/, 'Cubby ($1)')}`}. They are told when the target changes.</p>
    </Modal>
  );
}

// Somebody's KPIs for whoever leads them: add one, enter a month's number, stop one.
export function PersonKpis({ ctx, email, name, people = null, onCard, toastOk, toastErr }) {
  const [got, setGot] = useState(null);
  const [add, setAdd] = useState(false);
  const [enter, setEnter] = useState(null);
  const [change, setChange] = useState(null);
  const told = useRef(onCard);
  useEffect(() => { told.current = onCard; });
  const load = useCallback(() => Promise.resolve(api.perfPersonKpis(email)).then((r) => { setGot(r || {}); told.current?.((r?.kpis || []).some((k) => k.kind === 'scorecard')); })
    .catch(() => setGot({})), [email]);
  useEffect(() => { load(); }, [load]);
  const rows = got?.kpis || [];
  const first = (name || '').split(' ')[0] || 'They';
  if (got && !rows.length && !got.canAdd) return null;
  return (
    <section style={card} aria-label="KPIs">
      <div style={cardHead}>
        <span className="wkc-chip"><Gauge size={14} /></span>
        <span style={HD}>KPIs</span>
        {got?.counts?.measured > 0 && <span style={muted}>{got.counts.met} of {got.counts.measured} on target this month</span>}
        {got?.canAdd && (
          <button type="button" className="secondary-btn" onClick={() => setAdd(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto', minHeight: 36 }}><Plus size={14} /> Add KPI</button>
        )}
      </div>
      {!got ? <SkeletonBlocks count={2} height={44} /> : !rows.length ? <div style={muted}>{first} has no KPIs yet. Add one and Nexus keeps the number.</div> : rows.map((k) => (
        <KpiLine key={k.key} k={k}>
          {(k.canEnter || k.canEnd) && (
            <span style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 6 }}>
              {k.canEnter && <button type="button" className="nx-me-link" onClick={() => setEnter(k)}><PenLine size={12} style={{ verticalAlign: -1 }} /> {k.value === null ? 'Enter This Month' : 'Change This Month'}</button>}
              {k.canEnd && <button type="button" className="nx-me-link" onClick={() => setChange(k)} aria-label={`Change ${k.name}`}>Change</button>}
            </span>
          )}
        </KpiLine>
      ))}
      {add && <KpiFormModal ctx={ctx} people={people || [{ email, name }]} defaults={{ people: [email] }} toastErr={toastErr} onClose={() => setAdd(false)}
        onSaved={() => { setAdd(false); toastOk?.('KPI added.'); load(); }} />}
      {change && <KpiChange k={change} email={email} first={first} toastErr={toastErr} onClose={() => setChange(null)} onSaved={(m) => { setChange(null); toastOk?.(m); load(); }} />}
      {enter && <RateModal item={{ kpi: enter.key, name: enter.name, unit: enter.unit, target: enter.target, rating: enter.value === null ? null : { value: enter.value, reason: '' } }}
        person={email} month={enter.month} toastErr={toastErr} onClose={() => setEnter(null)} onSaved={() => { setEnter(null); toastOk?.('Saved.'); load(); }} />}
    </section>
  );
}
