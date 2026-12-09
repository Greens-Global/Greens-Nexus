// Which of OUR OWN places a deal is about: a facility in Operations, a
// property in Asset Management, or both. Tying a deal changes no number - the
// Summary links to the place, the place's own page lists the deal, and the
// Received tab knows which facility's units to offer first. The facilities are
// Operations' to give and a property is found through Asset Management's own
// search (GET /records/search), so nobody is offered a place they could not
// open; the server checks the same when the tie is saved.
import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from '../api';
import { LoadingState } from '../components/AsyncState';
import { Modal } from '../tasks/components';
import { FS } from '../lib/typeScale';
import { BODY, HINT, TONE, problemOf } from './lib';
import { facilityWords } from './intake/OwnFacilitySheet';

const H3 = { fontSize: FS.title, fontWeight: 700, color: 'var(--ink)', margin: '22px 0 2px' };

export default function OurPlaceSheet({ deal, onTie, onClose }) {
  const [own, setOwn] = useState(null);                  // { facilities, assets } once read
  const [q, setQ] = useState('');
  const [found, setFound] = useState({ q: '', rows: [] });
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => {
    let on = true;
    api.uwOwnFacilities()
      .then((d) => { if (on) setOwn({ facilities: d.facilities || [], assets: !!d.assets }); })
      .catch(() => { if (on) setOwn({ facilities: [], assets: false, failed: true }); });
    return () => { on = false; };
  }, []);

  const text = q.trim();
  useEffect(() => {
    if (text.length < 2) return undefined;
    let on = true;
    const t = setTimeout(() => {
      api.searchRecords(text, ['property'], 8)
        .then((r) => { if (on) setFound({ q: text, rows: (r?.groups || []).flatMap((g) => (g.kind === 'property' ? g.rows : [])) }); })
        .catch(() => { if (on) setFound({ q: text, rows: [] }); });
    }, 250);
    return () => { on = false; clearTimeout(t); };
  }, [text]);
  const properties = text.length >= 2 && found.q === text ? found.rows : null;

  const tie = async (key, patch, name) => {
    setBusy(key); setErr('');
    try { await onTie(await patch(), name); } catch (e) { setErr(problemOf(e)); setBusy(''); }
  };
  // A facility brings its property with it when this person could open that property.
  const pickFacility = (f) => tie(`f:${f.id}`, async () => {
    const d = await api.uwOwnFacility(f.id);
    return { facilityId: f.id, ...(d.place?.propertyAssetId ? { propertyAssetId: d.place.propertyAssetId } : {}) };
  }, f.name);
  const pickProperty = (row) => tie(`p:${row.id}`, async () => ({ propertyAssetId: row.id }), row.title);

  const nothing = own && !own.facilities.length && !own.assets;
  return (
    <Modal title="One of Ours" onClose={onClose} saveText={null} footer={(close) => <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>}>
      <div data-testid="uw-place-sheet">
        <p style={{ ...BODY, fontSize: FS.read, margin: 0, maxWidth: 720 }}>
          Say which of our places {deal.name} is about. No number changes: the Summary links to the place, and its units in Operations are offered first on the Received tab.
        </p>
        {err && <div role="alert" style={{ ...BODY, color: TONE.bad, marginTop: 10 }}>{err}</div>}
        {!own && <LoadingState label="Loading our places" />}
        {own?.failed && <div style={{ ...BODY, marginTop: 14 }}>Couldn&apos;t load our places. Close this and try again.</div>}
        {nothing && !own.failed && (
          <div style={{ ...BODY, marginTop: 14 }} data-testid="uw-place-none">
            You have no facility in Operations and no way into Asset Management, so there is no place of ours to tie this deal to. Someone who has one can tie it.
          </div>
        )}
        {own && own.facilities.length > 0 && (
          <>
            <h3 style={H3}>A Facility in Operations</h3>
            <div role="list" aria-label="Facilities">
              {own.facilities.map((f) => (
                <button key={f.id} type="button" role="listitem" className="uw-pick-row" disabled={!!busy} onClick={() => pickFacility(f)} data-testid="uw-place-facility">
                  <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>
                    {f.name}{f.id === deal.facilityId ? <span style={{ ...HINT, fontWeight: 400 }}> - tied to this deal now</span> : null}
                  </span>
                  <span style={{ ...HINT, display: 'block' }}>{busy === `f:${f.id}` ? 'Tying...' : facilityWords(f)}</span>
                </button>
              ))}
            </div>
          </>
        )}
        {own?.assets && (
          <>
            <h3 style={H3}>A Property in Asset Management</h3>
            <div style={{ ...HINT, marginBottom: 8 }}>For land or a building of ours that Operations does not run. Type its name, city or address.</div>
            <div style={{ position: 'relative', maxWidth: 420 }}>
              <Search size={14} aria-hidden="true" style={{ position: 'absolute', left: 10, top: 10, color: 'var(--muted)' }} />
              <input className="form-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search our properties" aria-label="Search our properties" style={{ paddingLeft: 30 }} data-testid="uw-place-search" />
            </div>
            <div role="list" aria-label="Properties" style={{ marginTop: 8 }}>
              {(properties || []).map((row) => (
                <button key={row.id} type="button" role="listitem" className="uw-pick-row" disabled={!!busy} onClick={() => pickProperty(row)} data-testid="uw-place-property">
                  <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>
                    {row.title}{row.id === deal.propertyAssetId ? <span style={{ ...HINT, fontWeight: 400 }}> - tied to this deal now</span> : null}
                  </span>
                  <span style={{ ...HINT, display: 'block' }}>{busy === `p:${row.id}` ? 'Tying...' : row.detail || 'Asset Management'}</span>
                </button>
              ))}
              {properties && !properties.length && <div style={{ ...HINT, fontSize: FS.body, padding: '12px 0' }}>No property of ours matches that.</div>}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
