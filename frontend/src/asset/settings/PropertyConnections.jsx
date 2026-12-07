// Settings > Companies > Property Connections (Neil, 12/05/2026, One Place -
// backend/place_links.py, plan https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).
//
// Which property is each Cubby facility, each work site and each investor
// deal? Before this, every module worked that out by spelling: Fairfield
// matched no property and Valley Center matched two. Here a person says it
// once. Nexus only SUGGESTS (plain rules, no AI); nothing connects by itself.
//
// Settings saves one way (Oct 23 2026): each row's select saves on change,
// with a toast; Confirm is one click on the suggestion. A facility or work
// site is written through Asset Management's own row save (the server route
// does it as the person picking), a deal through Investor Relations' own save.
// The look is the 11/17/2026 rule: one quiet line of numbers, rows parted by
// hairlines, a state as words on the row's own line - no tiles, no pills.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState';
import { SettingCard, SettingRow } from '../../components/settings/SettingsUI';
import { rowState, summaryLine } from '../lib/places.js';

// The group is flush (rows edge to edge): text sits in `.nx-set-pad`, and a
// hairline parts one section from the next.
const HEAD = { fontSize: 13, fontWeight: 700, color: 'var(--ink)' };
const LINE = { fontSize: 12, color: 'var(--muted)', lineHeight: 1.5, margin: '2px 0 0' };
const NOTE = { fontSize: 13, color: 'var(--muted)', lineHeight: 1.6, margin: 0 };
const RULE = { borderTop: '1px solid var(--line)' };
const LINK = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontWeight: 600, color: 'hsl(var(--color-green))', cursor: 'pointer' };

const go = (view, sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: sub ? { view, sub } : { view } }));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** One facility, work site or deal: its state in words, the suggestion one click away, the picker. */
function PlaceRow({ row, kind, title, sub, properties, canEdit, busy, onPick }) {
  const s = rowState(row);
  const current = row.property && !row.property.hidden ? row.property.id : '';
  const locked = !canEdit || busy || s.state === 'hidden';
  const desc = sub ? <>{sub}<br />{s.words}</> : s.words;
  return (
    <SettingRow title={title} desc={desc}
      control={s.state === 'hidden' ? null : (
        <>
          {s.suggestion && canEdit && (
            <button type="button" className="secondary-btn" disabled={busy} onClick={() => onPick(row, s.suggestion.id)}
              aria-label={`Confirm ${s.suggestion.name} for ${title}`} style={{ fontSize: 13 }}>
              Confirm
            </button>
          )}
          <select className="form-select" aria-label={`Property for ${title}`} value={current} disabled={locked}
            onChange={(e) => onPick(row, e.target.value)} style={{ minWidth: 220, maxWidth: 280 }}>
            <option value="">{kind === 'deal' ? 'No Property' : 'Not Connected'}</option>
            {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </>
      )} />
  );
}

function Section({ title, line, empty, first = false, children }) {
  return (
    <div style={first ? undefined : RULE}>
      <div className="nx-set-pad">
        <div style={HEAD}>{title}</div>
        <p style={LINE}>{line || empty}</p>
      </div>
      {children}
    </div>
  );
}

export default function PropertyConnections({ toastOk, toastErr }) {
  const [state, setState] = useState({ status: 'loading', data: null });
  const [busy, setBusy] = useState('');          // the row being saved
  const load = useCallback(async () => {
    try { setState({ status: 'ready', data: await api.getPlaceConnections() }); } catch (err) {
      console.error('Property Connections: could not load', err);
      setState((s) => (s.data ? s : { status: 'error', data: null }));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  if (state.status === 'loading') return <SkeletonBlocks count={5} height={44} borderRadius={10} />;
  if (state.status === 'error') return <ErrorBanner message="Couldn't load the property connections." onRetry={load} />;
  const d = state.data;
  const properties = d.properties || [];
  const nameOf = (id) => (properties.find((p) => p.id === id) || {}).name || 'that property';

  // One confirmed pick: the server writes the property's own row and answers with the list re-read.
  const pick = (call, noun) => async (row, propertyId) => {
    const expect = row.property ? row.property.id : '';
    if (propertyId === expect) return;
    setBusy(row.id);
    try {
      const next = await call({ id: row.id, propertyId, expect });
      setState({ status: 'ready', data: next });
      toastOk?.(propertyId ? `${row.name} is connected to ${nameOf(propertyId)}` : `${row.name} is no longer connected to a property`);
    } catch (err) {
      console.error(`Property Connections: could not save the ${noun}`, err);
      toastErr?.(err?.message || 'That could not be saved.');
      load();                                    // a refusal usually means the list moved on
    } finally { setBusy(''); }
  };
  const pickFacility = pick(api.pickPlaceFacility, 'facility');
  const pickSite = pick(api.pickPlaceWorkSite, 'work site');
  // A deal keeps its property on the deal: Investor Relations' own save.
  const pickDeal = async (row, propertyId) => {
    if (propertyId === (row.property ? row.property.id : '')) return;
    setBusy(row.id);
    try {
      await api.updateIrFund(row.id, { propertyAssetId: propertyId });
      toastOk?.(propertyId ? `${row.name} is on ${nameOf(propertyId)}` : `${row.name} has no property`);
      await load();
    } catch (err) {
      console.error('Property Connections: could not save the deal', err);
      toastErr?.(err?.message || 'That could not be saved.');
    } finally { setBusy(''); }
  };

  const gaps = d.gaps || {};
  const canEdit = !!d.mayEdit;
  return (
    <div data-testid="property-connections">
      {!canEdit && (
        <p className="nx-set-pad" style={{ ...NOTE, borderBottom: '1px solid var(--line)' }}>
          You can read this list; a pick takes the Asset Management Editor grant.
        </p>
      )}

      <Section first title="Cubby Facilities" line={summaryLine(d.facilities)} empty="No facilities yet - the list fills in after the first Cubby sync.">
        {(d.facilities || []).length > 0 && (
          <SettingCard>
            {d.facilities.map((f) => (
              <PlaceRow key={f.id} row={f} kind="facility" title={f.name} sub={f.enabled ? '' : 'No longer in Cubby.'}
                properties={properties} canEdit={canEdit} busy={busy === f.id} onPick={pickFacility} />
            ))}
          </SettingCard>
        )}
      </Section>

      <Section title="Work Sites" line={summaryLine(d.workSites)} empty="No work sites yet - they are added under Settings > Locations.">
        {(d.workSites || []).length > 0 && (
          <SettingCard>
            {d.workSites.map((s) => (
              <PlaceRow key={s.id} row={s} kind="site" title={s.name || 'Work Site'} sub={s.address}
                properties={properties} canEdit={canEdit} busy={busy === s.id} onPick={pickSite} />
            ))}
          </SettingCard>
        )}
      </Section>

      {Array.isArray(d.deals) && (
        <Section title="Investor Deals" line={summaryLine(d.deals)} empty="No deals yet.">
          {d.deals.length > 0 && (
            <SettingCard>
              {d.deals.map((f) => (
                <PlaceRow key={f.id} row={f} kind="deal" title={f.name} sub={f.typed && !f.property ? `Typed on the deal: ${f.typed}` : ''}
                  properties={properties} canEdit={!!d.mayEditDeals} busy={busy === f.id} onPick={pickDeal} />
              ))}
            </SettingCard>
          )}
        </Section>
      )}

      <Section title="Company and Ledger Entity"
        line={`${gaps.noCompany || 0} of ${plural(gaps.properties || 0, 'property has', 'properties have')} no company - ${gaps.noEntity || 0} ${(gaps.noEntity || 0) === 1 ? 'has' : 'have'} no ledger entity`}>
        <p className="nx-set-pad" style={{ ...NOTE, paddingTop: 0 }}>
          Both are set in Asset Management, many at once: tick the rows under Properties and choose Set Company, and use
          Link to the Ledger for the entity - it asks once per owner name.{' '}
          <button type="button" style={LINK} onClick={() => go('property-asset', 'asset-portfolio')}>Open Properties</button>
        </p>
      </Section>

      <p className="nx-set-pad" style={{ ...NOTE, ...RULE }}>
        Google listings and ads campaigns are matched to a site in Marketing. A property reads them through its Cubby facility,
        so they need no second pick here.
      </p>
    </div>
  );
}
