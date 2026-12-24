// Market: who this property rents against, what they charge and how that has
// moved, what is being built nearby, how much storage the area already has a
// person, and what comparable properties sold for. The study belongs to the deal (every scenario reads the same
// one) and saves by itself. Figures come from engine/market.js alone.
import { useEffect, useMemo, useState } from 'react';
import { BookmarkPlus, Building2, ClipboardPaste, Download, Library, Plus, Scale, Store, Users } from 'lucide-react';
import { api } from '../../api';
import { Modal, DateField } from '../../tasks/components';
import { LoadingState } from '../../components/AsyncState';
import { dialog } from '../../ui/dialog';
import { FS } from '../../lib/typeScale';
import {
  COMP_STATUSES, MAX_SALES, SURVEY_SOURCES, applyMarketRates, compStatus, competitor, describeCompSet, fromOperations, fromPastedText, hasMarket,
  latestRate, linesFromUnitMix, marketFigures, mergeCompetitors, ourUnits, rateHistory, rateLine, sale, survey, toCompSet, todayIso,
} from '../engine/market';
import { DataTable, EditTable, Field, Fields, Lines, MenuButton, Notes, Num, Pick, Section, Txt } from '../ui';
import { Figure, RateHistoryChart } from '../charts';
import { SALES_DRAWN, ratesSpec, salesSpec, supplySpec } from '../viz/specs';
import { SaveSheet } from '../LibraryMenu';
import { AiOff } from '../ai';
import { marketRead, salesRead } from '../read';
import { BODY, ERR, H3, HINT, TONE, count, day, money, pct, plural, problemOf, pts } from '../lib';

const gapWords = (gap) => (gap === null ? '-' : Math.abs(gap) < 0.005 ? 'Level' : `${pct(Math.abs(gap), 0)} ${gap > 0 ? 'above' : 'below'}`);
const moveWords = (v) => (v === null ? '-' : Math.abs(v) < 0.0005 ? 'No change' : `${v > 0 ? '+' : '-'}${pct(Math.abs(v), 1)}`);
const mergedWords = (r, from) => {
  const parts = [r.added ? `${plural(r.added, 'competitor')} added` : '', r.updated ? `${plural(r.updated, 'competitor')} already here got new surveys` : ''].filter(Boolean);
  return parts.length ? `${parts.join(', ')}${from ? ` from ${from}` : ''}.` : 'Everything there is already in this study.';
};

// ── One competitor: what it is, and its rate surveys by day ────────────────

function CompetitorSheet({ c, market, canEdit, set, onRemove, onClose }) {
  const [all, setAll] = useState(false);
  const f = (key) => (v) => set((x) => { x[key] = v; });
  const setSurvey = (sid, fn) => set((x) => { const s = x.surveys.find((y) => y.id === sid); if (s) fn(s); });
  const shown = all ? c.surveys : c.surveys.slice(0, 5);
  const today = todayIso();
  const record = () => set((x) => { if (!x.surveys.some((s) => s.date === today)) x.surveys.unshift(survey({ date: today, source: x.surveys[0]?.source || 'Website' })); });
  const coming = c.status === 'construction' || c.status === 'planned';
  const label = (text) => <td className="uw-ro" style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{text}</td>;
  return (
    <Modal title={c.name || 'New Competitor'} noguard onClose={onClose} saveText={null}
      footer={(close) => (
        <>
          {canEdit && <button type="button" className="secondary-btn" style={{ marginRight: 'auto' }} onClick={() => { onRemove(); close(); }}>Remove Competitor</button>}
          <button type="button" className="primary-btn" onClick={() => close()}>Done</button>
        </>
      )}>
      <div className="nx-cascade">
        <Fields min={200}>
          <Field label="Name" span={2}>{(id) => <input id={id} className="form-input" value={c.name} disabled={!canEdit} autoFocus={!c.name} onChange={(e) => f('name')(e.target.value)} placeholder="Lock Box Storage" />}</Field>
          <Field label="Operator" hint="The brand or the owner behind it.">{(id) => <input id={id} className="form-input" value={c.operator} disabled={!canEdit} onChange={(e) => f('operator')(e.target.value)} />}</Field>
          <Field label="Status">{(id) => <Pick id={id} field value={c.status} disabled={!canEdit} options={COMP_STATUSES} onChange={f('status')} />}</Field>
          <Field label="Address" span={2}>{(id) => <input id={id} className="form-input" value={c.address} disabled={!canEdit} onChange={(e) => f('address')(e.target.value)} />}</Field>
          <Field label="Miles Away">{(id) => <Num id={id} kind="num" allowNull value={c.distanceMiles} disabled={!canEdit} min={0} onChange={f('distanceMiles')} />}</Field>
          <Field label="Rentable Sq Ft" hint="Counts toward the storage the area has a person.">{(id) => <Num id={id} kind="sf" allowNull value={c.nrsf} disabled={!canEdit} min={0} onChange={f('nrsf')} />}</Field>
          <Field label="Units">{(id) => <Num id={id} kind="int" allowNull value={c.units} disabled={!canEdit} min={0} onChange={f('units')} />}</Field>
          <Field label="Year Built">{(id) => <input id={id} className="form-input" inputMode="numeric" value={c.yearBuilt ?? ''} disabled={!canEdit} onChange={(e) => f('yearBuilt')(e.target.value.replace(/\D/g, '').slice(0, 4))} />}</Field>
          {coming && <Field label="Expected to Open"><DateField value={c.opensOn} onChange={(v) => f('opensOn')(v || '')} disabled={!canEdit} /></Field>}
          <Field label="Website" span={2}>{(id) => <input id={id} className="form-input" value={c.website} disabled={!canEdit} onChange={(e) => f('website')(e.target.value)} placeholder="Where its rates are posted" />}</Field>
        </Fields>

        <h3 style={H3}>Rate Surveys</h3>
        <div style={HINT}>
          Each column is one day's rates for the sizes this study tracks. The newest is "the market"; the ones before it show how it moved. Leave a size blank when they do not offer it or you did not see it.
        </div>
        {market.lines.length === 0 ? (
          <div style={{ ...HINT, fontSize: FS.body, padding: '10px 0' }}>No sizes are tracked yet. Close this and add them under Rates Against the Market.</div>
        ) : c.surveys.length === 0 ? (
          <div style={{ ...HINT, fontSize: FS.body, padding: '10px 0' }}>No survey recorded yet.</div>
        ) : (
          <div className="uw-scroll" style={{ marginTop: 6 }}>
            <table className="uw-table" style={{ minWidth: 190 + shown.length * 150 }}>
              <tbody>
                <tr>{label('Surveyed On')}{shown.map((s) => <td key={s.id} style={{ width: 150 }}><DateField value={s.date} disabled={!canEdit} max={today} onChange={(v) => v && setSurvey(s.id, (x) => { x.date = v; })} /></td>)}</tr>
                <tr>{label('Source')}{shown.map((s) => <td key={s.id}><Pick value={s.source} disabled={!canEdit} options={SURVEY_SOURCES.includes(s.source) ? SURVEY_SOURCES : [s.source, ...SURVEY_SOURCES]} ariaLabel={`Source, ${day(s.date)}`} onChange={(v) => setSurvey(s.id, (x) => { x.source = v; })} /></td>)}</tr>
                {market.lines.map((l) => (
                  <tr key={l.id}>
                    {label(l.label || 'Unnamed size')}
                    {shown.map((s, i) => {
                      const before = c.surveys.slice(c.surveys.indexOf(s) + 1).find((o) => o.rates[l.id] > 0)?.rates[l.id];
                      return (
                        <td key={s.id}>
                          <Num cell kind="money2" allowNull value={s.rates[l.id] ?? null} disabled={!canEdit} min={0} placeholder={i === 0 && before ? String(before) : ''}
                            ariaLabel={`${l.label}, ${day(s.date)}`} onChange={(v) => setSurvey(s.id, (x) => { if (v > 0) x.rates[l.id] = v; else delete x.rates[l.id]; })} />
                        </td>
                      );
                    })}
                  </tr>
                ))}
                <tr>{label('Occupied')}{shown.map((s) => <td key={s.id}><Num cell kind="pct" allowNull value={s.occupancyPct} disabled={!canEdit} min={0} max={100} ariaLabel={`Occupied, ${day(s.date)}`} onChange={(v) => setSurvey(s.id, (x) => { x.occupancyPct = v; })} /></td>)}</tr>
                <tr>{label('Special Offered')}{shown.map((s) => <td key={s.id}><Txt value={s.promo} disabled={!canEdit} placeholder="First month free" ariaLabel={`Special, ${day(s.date)}`} onChange={(v) => setSurvey(s.id, (x) => { x.promo = v; })} /></td>)}</tr>
                {canEdit && <tr>{label('')}{shown.map((s) => <td key={s.id}><button type="button" className="uw-link" style={{ fontSize: FS.label, fontWeight: 500, color: 'var(--muted)' }} onClick={() => set((x) => { x.surveys = x.surveys.filter((y) => y.id !== s.id); })}>Remove this survey</button></td>)}</tr>}
              </tbody>
            </table>
          </div>
        )}
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          {canEdit && market.lines.length > 0 && <button type="button" className="uw-add" onClick={record} disabled={c.surveys.some((s) => s.date === today)}><Plus size={14} aria-hidden="true" />Record Today's Rates</button>}
          {c.surveys.length > 5 && <button type="button" className="uw-link" onClick={() => setAll((v) => !v)}>{all ? 'Show the newest five' : `Show all ${c.surveys.length} surveys`}</button>}
        </div>

        <h3 style={H3}>Notes</h3>
        <Notes value={c.notes} onChange={f('notes')} disabled={!canEdit} ariaLabel="Notes on this competitor" placeholder="Condition, access, how it is run, what the manager said." rows={3} />
      </div>
    </Modal>
  );
}

// ── Bring competitors in ───────────────────────────────────────────────────

function OpsSheet({ facilities, onMerge, onClose }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const take = async (fac) => {
    setBusy(fac.id); setErr('');
    try {
      const out = await api.uwOpsCompetitors(fac.id);
      onMerge(fromOperations(out.competitors || []), fac.name);
      onClose();
    } catch (e) { setErr(problemOf(e, 'Could not read that facility\'s competitors.')); } finally { setBusy(''); }
  };
  return (
    <Modal title="Bring In From Operations" onClose={onClose} saveText={null} footer={(close) => <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>}>
      <div style={{ ...HINT, marginBottom: 8, maxWidth: 640 }}>
        Operations already tracks the competitors around our own facilities. Pick the facility this deal sits beside and its competitors come in with their newest rates. It is a copy: nothing here changes Operations.
      </div>
      <div className="nx-fill">
        {facilities.map((fac) => (
          <div key={fac.id} style={{ display: 'flex', gap: 12, alignItems: 'center', borderTop: '1px solid var(--line)', padding: '10px 0' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ ...BODY, fontWeight: 600 }}>{fac.name}</div>
              <div style={HINT}>{plural(fac.competitors, 'competitor')} on file</div>
            </div>
            <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => take(fac)}>{busy === fac.id ? 'Bringing In...' : 'Bring In'}</button>
          </div>
        ))}
      </div>
      {err && <div style={{ ...ERR, marginTop: 10 }} role="alert">{err}</div>}
    </Modal>
  );
}

function SetSheet({ onMerge, onClose }) {
  const [items, setItems] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let on = true;
    api.uwLibrary('comp_set').then((d) => { if (on) setItems(d.items || []); }).catch((e) => { if (on) setErr(problemOf(e, 'Could not load the Library.')); });
    return () => { on = false; };
  }, []);
  return (
    <Modal title="Competitor Sets in the Library" onClose={onClose} saveText={null} footer={(close) => <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>}>
      {err ? <div style={ERR}>{err}</div> : !items ? <LoadingState label="Loading the Library" /> : items.length === 0 ? (
        <div style={{ ...HINT, fontSize: FS.body, maxWidth: 560 }}>
          No competitor sets saved yet. When a market's competitors are on file here, use Bring In, then Save These to the Library, and the next deal in that market starts with them.
        </div>
      ) : (
        <div className="nx-fill">
          <div style={{ ...HINT, marginBottom: 8 }}>A set is added to what is here. A competitor already in this study gets the set's surveys instead of being added twice.</div>
          {items.map((it) => (
            <div key={it.id} style={{ display: 'flex', gap: 12, alignItems: 'center', borderTop: '1px solid var(--line)', padding: '10px 0', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ ...BODY, fontWeight: 600 }}>{it.name}</div>
                <div style={HINT}>{[it.description || describeCompSet(it.data), it.shared ? `shared by ${it.mine ? 'you' : it.ownerName}` : 'only you', day(it.updatedAt)].filter(Boolean).join(' - ')}</div>
              </div>
              <button type="button" className="primary-btn" onClick={() => { onMerge(it.data?.competitors || [], it.name); onClose(); }}>Add These</button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** Pasted text read by AI into competitor rows, shown for review before any is kept. */
function PasteSheet({ onMerge, onClose }) {
  const [text, setText] = useState('');
  const [found, setFound] = useState(null);
  const [keep, setKeep] = useState({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const read = async () => {
    setBusy(true); setErr('');
    try {
      const out = await api.uwAiCompetitors(text);
      const rows = out.competitors || [];
      setFound(rows); setKeep(Object.fromEntries(rows.map((_, i) => [i, true])));
      if (!rows.length) setErr('No competitors were found in that text.');
    } catch (e) { setErr(problemOf(e, 'Could not read that text.')); } finally { setBusy(false); }
  };
  const picked = (found || []).filter((_, i) => keep[i]);
  return (
    <Modal title="Read Competitors From Pasted Text" onClose={onClose} isDirty={!!text && !found} saveText={null}
      footer={(close) => (
        <>
          <button type="button" className="secondary-btn" onClick={() => close()} disabled={busy}>Cancel</button>
          {found?.length ? <button type="button" className="primary-btn" disabled={!picked.length} onClick={() => { onMerge(fromPastedText(picked), 'the pasted text'); onClose(); }}>Add {plural(picked.length, 'Competitor')}</button>
            : <button type="button" className="primary-btn" disabled={busy || text.trim().length < 40} onClick={read}>{busy ? 'Reading...' : 'Read It'}</button>}
        </>
      )}>
      {!found?.length ? (
        <>
          <div style={{ ...HINT, marginBottom: 8, maxWidth: 680 }}>
            Paste a competitor's rates page, a broker's comp table or a rate survey. AI pulls out the facilities and what they charge, and shows you what it found before anything is added. The text is sent to the AI model to be read.
          </div>
          <div className="nx-fill" style={{ display: 'flex' }}>
            <textarea className="form-input" value={text} onChange={(e) => setText(e.target.value)} aria-label="Pasted text" placeholder="Paste the text here"
              style={{ flex: 1, minHeight: 260, resize: 'none', lineHeight: 1.5, fontSize: FS.body }} />
          </div>
        </>
      ) : (
        <div className="nx-fill">
          <div style={{ ...HINT, marginBottom: 8 }}>Read by AI. Check each one against the source - untick any you do not want.</div>
          {found.map((r, i) => (
            <label key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', borderTop: '1px solid var(--line)', padding: '10px 0', cursor: 'pointer' }}>
              <input type="checkbox" checked={!!keep[i]} onChange={(e) => setKeep((k) => ({ ...k, [i]: e.target.checked }))} style={{ marginTop: 3 }} />
              <span style={{ minWidth: 0 }}>
                <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>{r.name}</span>
                <span style={{ ...HINT, display: 'block' }}>{[r.operator, r.address, r.distanceMiles !== null ? `${count(r.distanceMiles, 1)} miles` : '', r.nrsf ? `${count(r.nrsf)} sq ft` : '', r.occupancyPct !== null ? `${count(r.occupancyPct)}% occupied` : ''].filter(Boolean).join(' - ')}</span>
                <span style={{ ...HINT, display: 'block', color: 'var(--ink)' }}>{r.rates.length ? r.rates.map((x) => `${x.label} ${money(x.rate)}`).join(', ') : 'No rates found'}{r.special ? ` - ${r.special}` : ''}</span>
              </span>
            </label>
          ))}
        </div>
      )}
      {err && <div style={{ ...ERR, marginTop: 10 }} role="alert">{err}</div>}
    </Modal>
  );
}

// ── Comparable sales ───────────────────────────────────────────────────────

/** What a sale's second line holds, in a few words - the way in to it. */
const saleMore = (r) => [r.miles !== null ? `${count(r.miles, 1)} mi` : '', r.units ? plural(r.units, 'unit') : '', r.yearBuilt ? `built ${r.yearBuilt}` : '',
  r.occupancyPct !== null ? `${count(r.occupancyPct)}% occupied` : '', r.buyer.trim() ? `to ${r.buyer.trim()}` : '', !r.buyer.trim() && r.seller.trim() ? `from ${r.seller.trim()}` : '',
  r.notes.trim() ? 'notes' : ''].filter(Boolean).slice(0, 3).join(', ');

/**
 * Recent sales of comparable properties: one sentence, the sales a row each, and what each went
 * for a sq ft beside our own price. The figures are `marketFigures().sales`; the sentence is read.js's.
 */
function ComparableSales({ market, figs, canEdit, updateMarket, onTab }) {
  const [open, setOpen] = useState('');
  const s = figs?.sales || null;
  const byId = useMemo(() => new Map((s?.rows || []).map((r) => [r.id, r])), [s]);
  const spec = useMemo(() => salesSpec(figs), [figs]);
  const read = salesRead(figs);
  const today = todayIso();
  const over = !!s?.flags.priceOver;
  const thin = !!s?.flags.capUnder;
  const usd = (v) => (v > 0 ? money(v, { cents: true }) : '-');
  // The study is not on the Undo trail, so a sale taken off by mistake comes back from here.
  const setRows = (rows) => {
    const gone = market.sales.filter((x) => !rows.some((r) => r.id === x.id));
    const at = gone.length === 1 ? market.sales.indexOf(gone[0]) : -1;
    updateMarket((m) => { m.sales = rows; });
    if (at >= 0) dialog.undo(`${gone[0].name.trim() || 'The sale'} removed`, () => updateMarket((m) => { if (!m.sales.some((x) => x.id === gone[0].id)) m.sales.splice(Math.min(at, m.sales.length), 0, gone[0]); }));
  };
  return (
    <Section icon={Scale} title="Comparable Sales" hint="Recent sales of properties like this one, from a broker, a county record or a data service. They hold our price and our exit cap rate against what buyers have paid nearby.">
      <div data-testid="uw-sales">
        {read.length > 0 && (
          <p data-testid="uw-sales-read" style={{ ...BODY, maxWidth: 760, margin: '10px 0 6px' }}>
            {read[0].map((part, j) => (typeof part === 'string' ? part : <b key={j}>{part.b}</b>))}
          </p>
        )}
        <EditTable rows={market.sales} disabled={!canEdit} onChange={setRows}
          columns={[
            { key: 'name', label: 'Property', type: 'text', placeholder: 'Cedar Point Storage' },
            { key: 'place', label: 'Place', type: 'text', width: 160, placeholder: 'Address or city' },
            { key: 'soldOn', label: 'Sold', type: 'custom', width: 128, align: 'left', render: (r, _i, set, off) => <DateField value={r.soldOn} disabled={off} max={today} onChange={(v) => set('soldOn', v || '')} /> },
            { key: 'price', label: 'Price', type: 'money', width: 112, allowNull: true, min: 0 },
            { key: 'nrsf', label: 'Sq Ft', type: 'int', width: 88, allowNull: true, min: 0 },
            { key: 'psf', label: '$ / Sq Ft', type: 'calc', width: 84, render: (r) => usd(byId.get(r.id)?.psf) },
            { key: 'capRatePct', label: 'Cap Rate', type: 'pct', width: 84, allowNull: true, min: 0, max: 100 },
            { key: 'source', label: 'Source', type: 'text', width: 144, placeholder: 'Broker, county record' },
            {
              key: 'more', label: 'More About It', type: 'custom', width: 164, align: 'left',
              render: (r) => (
                <button type="button" className="uw-link" aria-expanded={open === r.id} onClick={() => setOpen((id) => (id === r.id ? '' : r.id))}
                  style={{ padding: '6px 6px', textAlign: 'left', color: 'var(--muted)', fontWeight: 500 }}>
                  {saleMore(r) || (canEdit ? 'Miles, units, buyer' : 'Nothing more')}
                </button>
              ),
            },
          ]}
          sub={(r, _i, set) => (open === r.id ? (
            <div className="uw-fields" style={{ marginTop: 6 }}>
              <Field label="Miles Away">{(id) => <Num id={id} kind="num" allowNull value={r.miles} disabled={!canEdit} min={0} onChange={(v) => set('miles', v)} />}</Field>
              <Field label="Units" hint={byId.get(r.id)?.perUnit ? `${money(byId.get(r.id).perUnit)} a unit.` : undefined}>{(id) => <Num id={id} kind="int" allowNull value={r.units} disabled={!canEdit} min={0} onChange={(v) => set('units', v)} />}</Field>
              <Field label="Occupied When Sold">{(id) => <Num id={id} kind="pct" allowNull value={r.occupancyPct} disabled={!canEdit} min={0} max={100} onChange={(v) => set('occupancyPct', v)} />}</Field>
              <Field label="Year Built">{(id) => <input id={id} className="form-input" inputMode="numeric" value={r.yearBuilt ?? ''} disabled={!canEdit} onChange={(e) => set('yearBuilt', e.target.value.replace(/\D/g, '').slice(0, 4))} />}</Field>
              <Field label="Buyer">{(id) => <input id={id} className="form-input" value={r.buyer} disabled={!canEdit} onChange={(e) => set('buyer', e.target.value)} />}</Field>
              <Field label="Seller">{(id) => <input id={id} className="form-input" value={r.seller} disabled={!canEdit} onChange={(e) => set('seller', e.target.value)} />}</Field>
              <Field label="Notes" span={2}>{(id) => <input id={id} className="form-input" value={r.notes} disabled={!canEdit} onChange={(e) => set('notes', e.target.value)} placeholder="Condition, what was included, why it sold" />}</Field>
            </div>
          ) : null)}
          makeRow={market.sales.length < MAX_SALES ? () => sale({}) : null} addLabel="Add a Sale"
          empty="No comparable sales on file yet. Add the recent sales nearby and Nexus works out what each went for a sq ft and sets our price beside them." />
        {market.sales.length >= MAX_SALES && <div style={HINT}>A study keeps {MAX_SALES} sales. Remove one to add another.</div>}
        {s && s.psf.n > 0 && (
          <Lines style={{ marginTop: 10, maxWidth: 560 }} rows={[
            ['Average Price a Sq Ft', `${usd(s.psf.avg)}${s.psf.n < s.count ? ` - ${s.psf.n} of ${plural(s.count, 'sale')}` : ''}`],
            s.psf.n > 1 && ['Low to High', `${usd(s.psf.low)} - ${usd(s.psf.high)}`],
            s.ours !== null && ['Our Price a Sq Ft', `${usd(s.ours)}${s.priceGap !== null ? ` - ${Math.abs(s.priceGap) < 0.005 ? 'level with' : gapWords(s.priceGap).toLowerCase()} their average` : ''}`, over ? TONE.bad : null],
            s.cap.avg !== null && ['Average Cap Rate', `${pts(s.cap.avg, 2)}${s.cap.n < s.count ? ` - ${s.cap.n} of ${plural(s.count, 'sale')}` : ''}`],
            s.cap.avg !== null && s.ourCap !== null && ['Our Exit Cap Rate', pts(s.ourCap, 2), thin ? TONE.bad : null],
          ]} />
        )}
        {s && s.ours === null && s.psf.n > 0 && (
          <div style={HINT}>
            Add the purchase price and the unit mix to see our price a sq ft beside these.{' '}
            {onTab && <button type="button" className="uw-link" style={{ fontSize: FS.label }} onClick={() => onTab('income')}>Open Income</button>}
          </div>
        )}
        <Figure spec={spec} maxWidth={860} style={{ margin: '18px 0 14px' }}
          note={`Each bar is what a sale went for over its rentable sq ft. Ours is our price over the sq ft we are buying.${s && s.psf.n > SALES_DRAWN ? ` The ${SALES_DRAWN} newest sales are drawn.` : ''}`} />
      </div>
    </Section>
  );
}

// ── The tab ────────────────────────────────────────────────────────────────

// The tab takes the whole width for the competitor table; forms and notes keep a reading width.
const READING = { maxWidth: 940 };

export default function MarketTab({ model, market, updateMarket, update, canEdit, me, toastOk, onTab }) {
  const [openId, setOpenId] = useState('');
  const [sheet, setSheet] = useState('');
  const [facilities, setFacilities] = useState([]);
  const [chartLine, setChartLine] = useState('');
  const figs = useMemo(() => marketFigures(market, model), [market, model]);
  useEffect(() => {
    let on = true;
    api.uwOpsFacilities().then((d) => { if (on) setFacilities(d.facilities || []); }).catch(() => { /* no bring-in from Operations, nothing else changes */ });
    return () => { on = false; };
  }, []);

  if (!market) return <LoadingState label="Opening the market study" />;
  const area = market.area;
  const setArea = (key) => (v) => updateMarket((m) => { m.area[key] = v; });
  const units = ourUnits(model);
  const open = figs?.open || [];
  const coming = figs?.coming || [];
  const closed = market.competitors.filter((c) => c.status === 'closed');
  const current = market.competitors.find((c) => c.id === openId);

  const add = () => { const c = competitor({ name: '' }); updateMarket((m) => { m.competitors.push(c); }); setOpenId(c.id); };
  const addSale = () => updateMarket((m) => { m.sales.push(sale({})); });
  const remove = (c) => {
    updateMarket((m) => { m.competitors = m.competitors.filter((x) => x.id !== c.id); });
    dialog.undo(`${c.name || 'The competitor'} removed`, () => updateMarket((m) => { if (!m.competitors.some((x) => x.id === c.id)) m.competitors.push(c); }));
  };
  const merge = (incoming, from) => {
    const r = mergeCompetitors(market, incoming);
    updateMarket(() => r.market);
    toastOk?.(mergedWords(r, from));
  };
  const trackOurs = () => {
    const more = linesFromUnitMix(model, market.lines);
    if (!more.length) { toastOk?.('Every unit type on Income is already tracked.'); return; }
    updateMarket((m) => { m.lines.push(...more); });
  };
  const setRates = (adj) => {
    let n = 0;
    update((m) => { n = applyMarketRates(m, figs, adj); });
    toastOk?.(n ? `Street rates set on ${plural(n, 'unit type')}${adj ? `, ${Math.abs(adj)}% ${adj > 0 ? 'over' : 'under'} the competitors' average` : ' to the competitors\' average'}. Undo brings the old ones back.` : 'Those rates are already what Income has.');
  };

  const bringIn = (
    <MenuButton label="Bring In" Icon={Download} ariaLabel="Bring competitors in" items={[
      canEdit && facilities.length > 0 && { key: 'ops', label: 'From Operations...', hint: 'The competitors Nexus already tracks around our facilities', Icon: Building2, onPick: () => setSheet('ops') },
      canEdit && { key: 'set', label: 'From a Saved Set...', hint: 'A market\'s competitors kept in the Library', Icon: Library, onPick: () => setSheet('set') },
      canEdit && { key: 'ai', label: 'Read From Pasted Text...', hint: me?.ai ? 'AI reads a rates page or a comp table for you to check' : 'AI is not connected', Icon: ClipboardPaste, disabled: !me?.ai, onPick: () => setSheet('paste') },
      market.competitors.length > 0 && me?.canEdit && { key: 'save', sep: true, label: 'Save These to the Library...', hint: 'For the next deal in this market', Icon: BookmarkPlus, onPick: () => setSheet('save') },
    ]} />
  );

  if (!hasMarket(market) || (!market.competitors.length && !market.lines.length && !market.sales.length)) {
    return (
      <div data-testid="uw-market">
        <p className="uw-read">
          No market study yet. Add the competitors this property rents against and what they charge, and Nexus compares it with the rates on Income, keeps how it moves from survey to survey, and counts how much storage the area already has a person. Recent sales of comparable properties go here too, to hold our price and exit cap rate against.
        </p>
        {canEdit && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16, alignItems: 'center' }}>
            <button type="button" className="primary-btn" onClick={() => { if (units.length) trackOurs(); add(); }}><Plus size={15} aria-hidden="true" />Add a Competitor</button>
            <button type="button" className="secondary-btn" onClick={addSale}><Plus size={15} aria-hidden="true" />Add a Sale</button>
            {bringIn}
          </div>
        )}
        {!me?.ai && <AiOff style={{ marginTop: 14 }}>Reading a rates page or a broker's comp table with AI</AiOff>}
        <Sheets sheet={sheet} setSheet={setSheet} facilities={facilities} merge={merge} market={market} canEdit={canEdit} toastOk={toastOk} />
        {current && <CompetitorSheet c={current} market={market} canEdit={canEdit} set={(fn) => updateMarket((m) => { const x = m.competitors.find((y) => y.id === current.id); if (x) fn(x); })} onRemove={() => remove(current)} onClose={() => setOpenId('')} />}
      </div>
    );
  }

  const read = marketRead(figs);
  const name = (c) => (
    <span>
      <button type="button" className="uw-link" onClick={() => setOpenId(c.id)}>{c.name || 'Unnamed competitor'}</button>
      {(c.operator || c.address) && <span style={{ ...HINT, display: 'block', fontSize: FS.meta }}>{[c.operator, c.address].filter(Boolean).join(' - ')}</span>}
    </span>
  );
  const lines = figs?.lines || [];
  const withRates = lines.filter((l) => l.n > 0);
  const history = withRates.map((l) => ({ l, rows: rateHistory(market, l.id) })).filter((x) => x.rows.length > 1);
  // Until one is picked, chart the size we have the most units of.
  const charted = history.find((x) => x.l.id === chartLine) || history.slice().sort((a, z) => z.l.ourCount - a.l.ourCount)[0];
  const warnPct = area.rentGapWarnPct;
  const s = figs?.supply;
  const ratesFig = ratesSpec(figs);
  const supplyFig = supplySpec(figs);

  return (
    <div data-testid="uw-market">
      {read.length > 0 && (
        <p className="uw-read" data-testid="uw-market-read">
          {read.map((sen, i) => <span key={i}>{sen.map((part, j) => (typeof part === 'string' ? part : <b key={j}>{part.b}</b>))}{' '}</span>)}
        </p>
      )}

      <Section icon={Store} title="Competitors" hint="Each one's newest rate for every size tracked. Open a competitor to record a survey or see how its rates moved." actions={bringIn}>
        {open.length > 0 ? (
          <DataTable minWidth={440 + lines.length * 88}
            head={['Competitor', 'Miles', 'Sq Ft', ...lines.map((l) => l.label || 'Size'), 'Occupied', 'Surveyed']}
            rows={[
              ...open.slice().sort((a, z) => (a.distanceMiles ?? 1e9) - (z.distanceMiles ?? 1e9)).map((c) => {
                const occ = c.surveys.find((x) => x.occupancyPct !== null)?.occupancyPct;
                return [name(c), c.distanceMiles !== null ? count(c.distanceMiles, 1) : '-', c.nrsf ? count(c.nrsf) : '-',
                  ...lines.map((l) => { const r = latestRate(c, l.id); return r ? money(r.rate) : '-'; }),
                  occ !== undefined && occ !== null ? `${count(occ)}%` : '-', c.surveys[0] ? day(c.surveys[0].date) : 'Not yet'];
              }),
              { cells: ['Competitor Average', '', s?.openSf ? count(s.openSf) : '', ...lines.map((l) => (l.avg ? money(l.avg) : '-')), figs?.occ !== null && figs?.occ !== undefined ? pct(figs.occ, 0) : '-', ''], total: true },
              units.length > 0 && { cells: ['Ours, on Income', '', s?.ourExisting ? count(s.ourExisting) : '', ...lines.map((l) => (l.ours ? money(l.ours) : '-')), '', ''], quiet: true,
                tones: ['', '', '', ...lines.map((l) => (l.gap !== null && l.gap * 100 > warnPct ? TONE.bad : '')), '', ''] },
            ]} />
        ) : <div style={{ ...HINT, fontSize: FS.body, padding: '10px 0' }}>No open competitors on file.</div>}
        {canEdit && <button type="button" className="uw-add" onClick={add}><Plus size={14} aria-hidden="true" />Add a Competitor</button>}
        {closed.length > 0 && (
          <div style={{ ...HINT, marginTop: 4 }}>No longer open: {closed.map((c, i) => <span key={c.id}>{i ? ', ' : ''}<button type="button" className="uw-link" style={{ fontWeight: 500 }} onClick={() => setOpenId(c.id)}>{c.name || 'Unnamed'}</button></span>)}</div>
        )}
      </Section>

      <Section title="Rates Against the Market" hint="The sizes this study tracks, each beside the unit type on Income it is compared with. A size is matched by its name unless you tie it to one."
        actions={canEdit && withRates.some((l) => l.matched.length) && (
          <MenuButton label="Set Our Street Rates" ariaLabel="Set our street rates from the market" items={[
            { key: 'at', label: 'At the Competitors\' Average', hint: 'On every unit type a surveyed size is matched to', onPick: () => setRates(0) },
            ...[-10, -5, -3].map((a) => ({ key: `u${a}`, label: `${Math.abs(a)}% Under It`, onPick: () => setRates(a) })),
            ...[3, 5, 10].map((a) => ({ key: `o${a}`, label: `${a}% Over It`, onPick: () => setRates(a) })),
          ]} />
        )}>
        <Figure spec={ratesFig} maxWidth={860} style={{ margin: '6px 0 22px' }}
          note="Each size is measured against the competitors' own average for it, so a small unit and a large one read on one scale. A dot to the right of the line is a rate above theirs." />
        <EditTable rows={market.lines} disabled={!canEdit} onChange={(rows) => updateMarket((m) => { m.lines = rows; })}
          columns={[
            { key: 'label', label: 'Size', type: 'text', placeholder: '10 x 10 Climate' },
            { key: 'sf', label: 'Sq Ft', type: 'int', width: 70, min: 0 },
            units.length > 0 && { key: 'unitId', label: 'Compared With', type: 'select', width: 170, options: [{ key: '', label: 'By name' }, ...units.map((u) => ({ key: u.id, label: u.label || 'Unnamed unit type' }))] },
            { key: 'ours', label: 'Ours', type: 'calc', width: 80, render: (r, i) => (lines[i]?.ours ? money(lines[i].ours) : '-') },
            { key: 'avg', label: 'Their Average', type: 'calc', width: 104, render: (r, i) => (lines[i]?.avg ? money(lines[i].avg) : '-') },
            { key: 'range', label: 'Low to High', type: 'calc', width: 118, render: (r, i) => (lines[i]?.n > 1 ? `${money(lines[i].low)} - ${money(lines[i].high)}` : '-') },
            { key: 'n', label: 'Surveyed', type: 'calc', width: 76, render: (r, i) => (lines[i]?.n ? `${lines[i].n} of ${open.length}` : '-') },
            { key: 'gap', label: 'We Are', type: 'calc', width: 100, render: (r, i) => gapWords(lines[i]?.gap ?? null), tone: (r, i) => (lines[i]?.gap !== null && lines[i]?.gap * 100 > warnPct ? TONE.bad : undefined) },
            { key: 'change', label: 'Since the Survey Before', type: 'calc', width: 156, render: (r, i) => moveWords(lines[i]?.change ?? null) },
          ]}
          makeRow={() => rateLine({})} addLabel="Add a Size" empty="No sizes tracked yet."
          extraAdd={units.length > 0 && <button type="button" className="uw-add" onClick={trackOurs}><Plus size={14} aria-hidden="true" />Sizes From Our Unit Mix</button>} />
        {figs?.rentGap !== null && figs?.rentGap !== undefined && (
          <div style={{ ...HINT, marginTop: 2 }}>
            Weighted by our own units, street rates are <span style={{ color: figs.rentGap * 100 > warnPct ? TONE.bad : 'var(--ink)', fontWeight: 600 }}>{gapWords(figs.rentGap).toLowerCase()}</span>{Math.abs(figs.rentGap) < 0.005 ? ' with' : ''} the competitors' average.{' '}
            {onTab && <button type="button" className="uw-link" style={{ fontSize: FS.label }} onClick={() => onTab('income')}>Open Income</button>}
          </div>
        )}
        {charted && (
          <div style={{ marginTop: 18 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <h3 style={{ ...H3, margin: 0 }}>How It Has Moved</h3>
              {history.length > 1 && <span style={{ width: 200 }}><Pick value={charted.l.id} onChange={setChartLine} ariaLabel="Size to chart" options={history.map((x) => ({ key: x.l.id, label: x.l.label }))} /></span>}
            </div>
            <RateHistoryChart rows={charted.rows} ours={charted.l.ours} label={charted.l.label} />
          </div>
        )}
      </Section>

      <Section title="New Supply" hint="What is planned or being built nearby, and what the area holds once it and this deal are open.">
        {coming.length > 0 ? (
          <DataTable head={['Project', 'Status', 'Sq Ft', 'Miles', 'Expected to Open']} align={['left', 'left']}
            rows={coming.map((c) => [name(c), compStatus(c.status).label, c.nrsf ? count(c.nrsf) : '-', c.distanceMiles !== null ? count(c.distanceMiles, 1) : '-', c.opensOn ? day(c.opensOn) : '-'])} />
        ) : <div style={{ ...HINT, fontSize: FS.body, padding: '10px 0' }}>Nothing planned or being built is on file. Add a competitor and set its status to Planned or Under Construction.</div>}
        <Figure spec={supplyFig} maxWidth={860} style={{ margin: '18px 0 14px' }} />
        {s && (
          <Lines style={{ marginTop: 8, maxWidth: 560 }} rows={[
            ['Open Competitors', s.openSf ? `${count(s.openSf)} sq ft` : '-'],
            s.ourExisting > 0 && ['This Property Today', `${count(s.ourExisting)} sq ft`],
            ['Storage in the Area Today', s.now ? `${count(s.now)} sq ft${s.perPersonNow !== null ? ` - ${s.perPersonNow.toFixed(1)} a person` : ''}` : '-'],
            s.comingSf > 0 && ['Coming Nearby', `${count(s.comingSf)} sq ft`],
            s.ourNew > 0 && ['This Deal Adds', `${count(s.ourNew)} sq ft`],
            s.all > s.now && ['With All of It', `${count(s.all)} sq ft${s.perPersonAll !== null ? ` - ${s.perPersonAll.toFixed(1)} a person` : ''}`, s.perPersonAll !== null && s.perPersonAll > area.fullSfPerPerson ? TONE.bad : null],
          ]} />
        )}
        {s && s.unsized > 0 && <div style={HINT}>{plural(s.unsized, 'competitor')} {s.unsized === 1 ? 'has' : 'have'} no size on file and {s.unsized === 1 ? 'is' : 'are'} not counted here.</div>}
        {s && s.perPersonNow === null && <div style={HINT}>Add the population below to see the storage the area has a person.</div>}
      </Section>

      <ComparableSales market={market} figs={figs} canEdit={canEdit} updateMarket={updateMarket} onTab={onTab} />

      <Section icon={Users} title="The Trade Area" hint="Who lives around it. From a demographics report or the census - Nexus does not look these up.">
        <div style={READING}>
        <Fields>
          <Field label="Radius in Miles">{(id) => <Num id={id} kind="num" value={area.radiusMiles} disabled={!canEdit} min={0} onChange={setArea('radiusMiles')} />}</Field>
          <Field label="Population">{(id) => <Num id={id} kind="int" allowNull value={area.population} disabled={!canEdit} min={0} onChange={setArea('population')} />}</Field>
          <Field label="Households">{(id) => <Num id={id} kind="int" allowNull value={area.households} disabled={!canEdit} min={0} onChange={setArea('households')} />}</Field>
          <Field label="Median Household Income">{(id) => <Num id={id} kind="money" allowNull value={area.medianIncome} disabled={!canEdit} min={0} onChange={setArea('medianIncome')} />}</Field>
          <Field label="Population Growth a Year">{(id) => <Num id={id} kind="pct" allowNull value={area.growthPct} disabled={!canEdit} onChange={setArea('growthPct')} />}</Field>
          <Field label="Where These Came From" span={2}>{(id) => <input id={id} className="form-input" value={area.source} disabled={!canEdit} onChange={(e) => setArea('source')(e.target.value)} placeholder="Report name and date" />}</Field>
        </Fields>
        <h3 style={H3}>What Gets Flagged</h3>
        <Fields>
          <Field label="The Area Reads as Full At" hint="Sq ft of storage a person, counting what is coming.">{(id) => <Num id={id} kind="num" value={area.fullSfPerPerson} disabled={!canEdit} min={0} onChange={setArea('fullSfPerPerson')} />}</Field>
          <Field label="Our Rates Above the Market By" hint="More than this is flagged.">{(id) => <Num id={id} kind="pct" value={area.rentGapWarnPct} disabled={!canEdit} min={0} onChange={setArea('rentGapWarnPct')} />}</Field>
          <Field label="A Survey Is Old After" hint="Days since the newest one.">{(id) => <Num id={id} kind="int" value={area.staleDays} disabled={!canEdit} min={1} onChange={(v) => setArea('staleDays')(Math.max(1, Math.round(v) || 1))} />}</Field>
          <Field label="Our Price Above the Comparable Sales By" hint="A sq ft, against their average. More than this is flagged.">{(id) => <Num id={id} kind="pct" value={area.priceOverCompsPct} disabled={!canEdit} min={0} onChange={setArea('priceOverCompsPct')} />}</Field>
        </Fields>
        <div style={HINT}>
          A rule can read the study too: Our Rents vs. Competitors, Storage Sq Ft per Person, Competitor Occupancy, New Supply Coming, Our Price vs. Comparable Sales and Comparable Sales Cap Rate are on Logic with the other figures.{' '}
          {onTab && <button type="button" className="uw-link" style={{ fontSize: FS.label }} onClick={() => onTab('logic')}>Open Logic</button>}
        </div>
        </div>
      </Section>

      <Section title="Market Notes">
        <div style={{ ...READING, marginTop: 8 }}><Notes value={market.notes} onChange={(v) => updateMarket((m) => { m.notes = v; })} disabled={!canEdit} ariaLabel="Market notes" placeholder="What drives demand here, who the strong operators are, what is changing." /></div>
      </Section>

      <Sheets sheet={sheet} setSheet={setSheet} facilities={facilities} merge={merge} market={market} canEdit={canEdit} toastOk={toastOk} />
      {current && <CompetitorSheet c={current} market={market} canEdit={canEdit} set={(fn) => updateMarket((m) => { const x = m.competitors.find((y) => y.id === current.id); if (x) fn(x); })} onRemove={() => remove(current)} onClose={() => setOpenId('')} />}
    </div>
  );
}

function Sheets({ sheet, setSheet, facilities, merge, market, canEdit, toastOk }) {
  const close = () => setSheet('');
  if (sheet === 'ops') return <OpsSheet facilities={facilities} onMerge={merge} onClose={close} />;
  if (sheet === 'set') return <SetSheet onMerge={merge} onClose={close} />;
  if (sheet === 'paste') return <PasteSheet onMerge={merge} onClose={close} />;
  if (sheet === 'save') return <SaveSheet kind="comp_set" data={toCompSet(market)} canShare={canEdit} onClose={close} toastOk={toastOk} />;
  return null;
}
