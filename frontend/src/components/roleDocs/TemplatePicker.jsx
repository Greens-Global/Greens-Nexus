// Pick a Documents template for a role's offer or hiring packet (Pranshu,
// 12/06/2026, mock https://claude.ai/artifact/D4ZTAXr5HiZyQSWwDQtQqG): ANY
// category, searched, each row saying its category and whether it is
// published - a draft is marked and must be published before it can go out.
import { useMemo, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from '../../tasks/components';
import { TEMPLATE_CATEGORIES, categoriesOf } from '../../lib/templateCategories';
import { formatDate } from '../../lib/datetime';
import { WORKS_IN_COUNTRIES, statesOf, stateName } from '../../lib/usStates';

export const categoryLabel = (key) => TEMPLATE_CATEGORIES.find(([v]) => v === key)?.[1] || key || 'General';

// What a role may send: every active template but forms and letterheads.
export const sendableTemplates = (list) => (list || [])
  .filter((t) => t.docType !== 'form' && t.category !== 'letterhead')
  .sort((a, b) => String(a.name).localeCompare(String(b.name)));

const WARN_INK = '#a16207';
export const muted = { fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.5 };

// "HR - published 12/04/2026", or the draft warning in the row's own line.
export function TemplateMeta({ t, after = '' }) {
  if (!t) return <div style={muted}>A template that is archived or gone - pick another.</div>;
  const cat = categoryLabel(t.category) + (t.isPdf ? ' - PDF form' : '');
  if (t.state === 'draft' || !t.publishedVersion) {
    return (
      <div style={muted}>{cat} - <span style={{ color: WARN_INK }}><AlertTriangle size={11} aria-hidden="true"
        style={{ color: 'hsl(var(--color-yellow))', verticalAlign: -1, marginRight: 3 }} />draft, publish it before it can go out</span>{after}</div>
    );
  }
  const when = t.publishedAt ? ` ${formatDate(t.publishedAt)}` : '';
  return <div style={muted}>{cat} - published{when}{t.state === 'changes' ? ', with changes not published yet' : ''}{after}</div>;
}

export const rowStyle = { display: 'flex', alignItems: 'center', gap: 12, padding: '11px 0', borderBottom: '1px solid var(--line)' };
const nameStyle = { fontSize: 13, fontWeight: 600, color: 'var(--ink)', wordBreak: 'break-word' };
const tab = (on) => ({ background: 'none', border: 'none', padding: '7px 0', marginBottom: -1, cursor: 'pointer', fontFamily: 'Inter,sans-serif',
  fontSize: 13, fontWeight: on ? 600 : 500, color: on ? 'var(--wk-brand)' : 'var(--muted)',
  borderBottom: on ? '2px solid var(--wk-brand)' : '2px solid transparent' });
export const smallBtn = { fontSize: 13, padding: '5px 12px' };

// Search, category words with counts, one row per template. `action(t)` draws the row's right side.
export function TemplateList({ templates, action, dim = () => '', searchLabel = 'Search templates' }) {
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const list = useMemo(() => sendableTemplates(templates), [templates]);
  const cats = useMemo(() => {
    const n = {};
    list.forEach((t) => { n[t.category || 'general'] = (n[t.category || 'general'] || 0) + 1; });
    return categoriesOf(list).filter(([k]) => n[k]).map(([k, l]) => [k, l, n[k]]);
  }, [list]);
  const needle = q.trim().toLowerCase();
  const shown = list.filter((t) => (!cat || (t.category || 'general') === cat)
    && (!needle || `${t.name} ${categoryLabel(t.category)}`.toLowerCase().includes(needle)));
  return (
    <div>
      <input type="search" className="form-input" aria-label={searchLabel} placeholder="Search templates" value={q}
        onChange={(e) => setQ(e.target.value)} style={{ width: '100%' }} />
      {cats.length > 1 && (
        <div role="tablist" aria-label="Category" style={{ display: 'flex', flexWrap: 'wrap', columnGap: 18, marginTop: 10, borderBottom: '1px solid var(--line)' }}>
          <button type="button" role="tab" aria-selected={!cat} style={tab(!cat)} onClick={() => setCat('')}>All {list.length}</button>
          {cats.map(([k, l, n]) => (
            <button key={k} type="button" role="tab" aria-selected={cat === k} style={tab(cat === k)} onClick={() => setCat(k)}>{l} {n}</button>
          ))}
        </div>
      )}
      <div role="list" aria-label="Templates">
        {shown.length === 0 && <div style={{ ...muted, padding: '14px 0' }}>{needle ? 'No template matches that search.' : 'No templates in Documents yet.'}</div>}
        {shown.map((t) => {
          const why = dim(t);
          return (
            <div key={t.id} role="listitem" style={rowStyle}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ ...nameStyle, color: why ? 'var(--muted)' : 'var(--ink)' }}>{t.name}</div>
                {why ? <div style={muted}>{categoryLabel(t.category)} - {why}</div> : <TemplateMeta t={t} />}
              </div>
              {!why && action(t)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Add a Document to the offer or the hiring packet. A packet document asks two
// more things after Add: added to the packet or taking the place of one of
// its, and who it is for - every hire, or only those hired in one country or
// state (12/08/2026: the US NDA for US hires, the India one for India hires).
// `start` = { t, replaces, country, region } opens straight there (a row's Change).
// An offer document asks who it is for only (`whereItGoes={false}`, 12/21/2026):
// it always goes after the offer's own documents.
export default function TemplatePicker({ title, subtitle, templates, takenIds, takenWhy, extra = [], askPlace = false, whereItGoes = true, start = null, onAdd, onClose }) {
  const [pending, setPending] = useState(start?.t || null);
  const [replaces, setReplaces] = useState(start?.replaces || '');
  const [country, setCountry] = useState(start?.country || '');
  const [region, setRegion] = useState(start?.region || '');
  const add = (t) => (askPlace ? (setPending(t), setReplaces(''), setCountry(''), setRegion('')) : onAdd(t, ''));
  // A country or state saved before it left the list still shows as it was.
  const countries = country && !WORKS_IN_COUNTRIES.some(c => c.code === country) ? [...WORKS_IN_COUNTRIES, { code: country, name: country }] : WORKS_IN_COUNTRIES;
  const states = [...new Set([...statesOf(country), ...(region ? [region] : [])])];
  return (
    <Modal title={title} onClose={onClose} width="620px" minHeight="70vh">
      <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 14 }}>{subtitle}</div>
      {pending ? (
        <div>
          <div style={nameStyle}>{pending.name}</div>
          <TemplateMeta t={pending} />
          {whereItGoes && <>
          <div style={{ fontSize: 13, fontWeight: 600, margin: '20px 0 8px' }}>Where It Goes</div>
          <div role="radiogroup" aria-label="Where it goes" style={{ borderTop: '1px solid var(--line)' }}>
            <label style={{ ...rowStyle, cursor: 'pointer' }}>
              <input type="radio" name="place" checked={!replaces} onChange={() => setReplaces('')} />
              <span style={{ fontSize: 13 }}>Added after the packet&apos;s own documents</span>
            </label>
            <label style={{ ...rowStyle, cursor: 'pointer', flexWrap: 'wrap' }}>
              <input type="radio" name="place" checked={!!replaces} onChange={() => setReplaces(sendableTemplates(templates).find((t) => t.id !== pending.id)?.id || '')} />
              <span style={{ fontSize: 13 }}>Takes the place of</span>
              <select className="form-input" aria-label="The packet's document it takes the place of" value={replaces} style={{ flex: '1 1 220px', minWidth: 0 }}
                onChange={(e) => setReplaces(e.target.value)}>
                <option value="">- pick the packet&apos;s document -</option>
                {sendableTemplates(templates).filter((t) => t.id !== pending.id).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
          </div>
          </>}
          <div style={{ fontSize: 13, fontWeight: 600, margin: '22px 0 4px' }}>Who It Is For</div>
          <div style={{ ...muted, marginTop: 0, marginBottom: 10 }}>Every hire of this role, or only the people hired in one country or state - so each place gets its own document.</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <select className="form-input" aria-label="Country" value={country} style={{ flex: '1 1 200px', minWidth: 0 }}
              onChange={(e) => { setCountry(e.target.value); setRegion(''); }}>
              <option value="">Every Hire, Any Country</option>
              {countries.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
            </select>
            {states.length > 0 && (
              <select className="form-input" aria-label="State" value={region} style={{ flex: '1 1 200px', minWidth: 0 }}
                onChange={(e) => setRegion(e.target.value)}>
                <option value="">Any State</option>
                {states.map((s) => <option key={s} value={s}>{stateName(s)}</option>)}
              </select>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
            <button type="button" className="primary-btn" onClick={() => onAdd(pending, replaces, { country, region: country ? region : '' })}>{start ? 'Save' : 'Add'}</button>
            {!start && <button type="button" className="secondary-btn" onClick={() => setPending(null)}>Back</button>}
          </div>
        </div>
      ) : (
        <>
          {extra.map((x) => (
            <div key={x.key} style={rowStyle}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={nameStyle}>{x.label}</div>
                <div style={muted}>{x.hint}</div>
              </div>
              <button type="button" className="secondary-btn" style={smallBtn} onClick={x.onAdd} aria-label={`Add ${x.label}`}>Add</button>
            </div>
          ))}
          <TemplateList templates={templates} dim={(t) => (takenIds.has(t.id) ? takenWhy : '')}
            action={(t) => <button type="button" className="secondary-btn" style={smallBtn} onClick={() => add(t)} aria-label={`Add ${t.name}`}>Add</button>} />
        </>
      )}
    </Modal>
  );
}
