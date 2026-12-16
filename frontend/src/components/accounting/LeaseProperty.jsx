// Where a lease is (Neil, 12/15/2026: "it should really connect with asset
// management ... we shouldn't have to re-enter all property details and it
// should be validated by that Google Maps setup as always"). The property is
// PICKED from Asset Management - its name, address, county and Google Maps
// check are read from there, never typed again - and the only thing typed on
// the lease is the space inside it ("Ste 200"). What the list shows is put
// together from the two, so one building is written one way on every lease.
//
// The list is the place index (lib/placeIndex.js): only the properties this
// person may open in Asset Management. Someone without Asset Management, and
// a place that is not in it yet, keep the typed box ("Type It Instead").
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, MapPin } from 'lucide-react';
import PlaceLink from '../PlaceLink';
import WorkSiteLinkPanel from '../WorkSiteLinkPanel';
import { api } from '../../api';
import { useRole } from '../../contexts/RoleContext';
import { control } from './reportControls';

const label = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const quiet = { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5 };
const linkBtn = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontWeight: 600, color: 'var(--wk-brand-ink, #15803d)', cursor: 'pointer' };

/** "910 S El Camino Real, San Clemente, CA 92672" - the parts Asset Management has, in the US order. */
export function addressLine(p) {
  if (!p) return '';
  const tail = [p.state, p.zip].filter(Boolean).join(' ');
  return [p.address, p.city, tail].map((x) => String(x || '').trim()).filter(Boolean).join(', ');
}
/** The county, said one way: "Orange" and "Orange County" are "Orange County"; "County of San Diego" stays. */
export const countyText = (p) => { const c = String(p?.county || '').trim(); return !c ? '' : /\bcounty\b/i.test(c) ? c : `${c} County`; };

/** What the list calls a lease at a picked property: the street, the space, the city - the property's name when it has no
 *  street. The SERVER writes it on the save (place_links.lease_label); this is the same rule, shown before the save. */
export function leaseLabel(p, space) {
  if (!p) return '';
  const street = String(p.address || '').split(',')[0].trim();     // the street alone: the city has its own box
  return [street || String(p.name || '').trim(), String(space || '').trim(), street ? String(p.city || '').trim() : ''].filter(Boolean).join(', ');
}

/** The suite or unit inside a label typed before ("910 SECR - Ste 201A, San Clemente" -> "Ste 201A"), to offer - never to
 *  apply by itself. The word, then a short code: one with a digit in it, or a letter or two ("Ste A"). The server's
 *  place_links.space_in is the same rule and both run backend/lease_place_cases.json. */
export function spaceIn(text) {
  const m = /(?:\b(ste|suite|unit|bldg|building|space)\b\s*\.?|(#))\s*((?=[a-z-]*\d)[a-z0-9][a-z0-9-]*|[a-z]{1,2}\b)/i.exec(String(text || ''));
  if (!m) return '';
  const tail = m[3].toUpperCase();
  return m[2] ? `#${tail}` : `${{ ste: 'Ste', suite: 'Ste', unit: 'Unit', bldg: 'Bldg', building: 'Bldg', space: 'Space' }[m[1].toLowerCase()]} ${tail}`;
}

const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function PropertyCombo({ id, properties, picked, onPick }) {
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState('');
  const [active, setActive] = useState(0);
  const blur = useRef(null);
  useEffect(() => () => clearTimeout(blur.current), []);
  const options = useMemo(() => {
    const want = words(find);
    const hit = (p) => { const hay = `${p.name} ${addressLine(p)} ${p.partOf || ''}`.toLowerCase(); return want.every((w) => hay.includes(w)); };
    return (want.length ? properties.filter(hit) : properties).slice(0, 60);
  }, [properties, find]);
  const choose = (p) => { onPick(p); setOpen(false); setFind(''); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((a) => Math.min(a + 1, options.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter' && open && options[active]) { e.preventDefault(); choose(options[active]); }
    else if (e.key === 'Escape' && open) { e.stopPropagation(); e.nativeEvent?.stopImmediatePropagation?.(); setOpen(false); setFind(''); }
  };
  return (
    <div style={{ position: 'relative' }}>
      <input id={id} type="text" role="combobox" aria-expanded={open} aria-controls={`${id}-list`} aria-autocomplete="list" autoComplete="off"
        value={open ? find : (picked?.name || '')} placeholder={picked ? picked.name : 'Find it by name, street or city'}
        onChange={(e) => { setFind(e.target.value); setOpen(true); setActive(0); }} onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
        onBlur={() => { blur.current = setTimeout(() => { setOpen(false); setFind(''); }, 150); }} onKeyDown={onKey}
        style={{ ...control, width: '100%', paddingRight: 26 }} />
      <ChevronDown size={14} aria-hidden="true" style={{ position: 'absolute', right: 8, top: 9, color: 'var(--text-muted)', pointerEvents: 'none' }} />
      {open && (
        <div id={`${id}-list`} role="listbox" aria-label="Properties in Asset Management" onMouseDown={(e) => e.preventDefault()}
          style={{ position: 'absolute', left: 0, right: 0, top: '100%', zIndex: 20, marginTop: 2, maxHeight: 300, overflowY: 'auto', background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 8, boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.12))', padding: 4 }}>
          {options.map((p, i) => (
            <button key={p.id} type="button" role="option" aria-selected={p.id === picked?.id} onClick={() => choose(p)} onMouseEnter={() => setActive(i)}
              style={{ display: 'block', width: '100%', border: 'none', background: i === active ? 'var(--wk-brand-tint, #e8ecfd)' : 'none', borderRadius: 6, padding: '5px 8px', font: 'inherit', cursor: 'pointer', textAlign: 'left', color: 'var(--text-primary)' }}>
              <span style={{ display: 'block', fontSize: 13, fontWeight: 600 }}>{p.name}{p.partOf ? <span style={{ fontWeight: 400, color: 'var(--text-secondary)' }}> - a parcel of {p.partOf}</span> : null}</span>
              <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)' }}>{addressLine(p) || 'No address in Asset Management yet'}</span>
            </button>
          ))}
          {!options.length && <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: 6 }}>No property in Asset Management matches.</div>}
        </div>
      )}
    </div>
  );
}

/**
 * @param l        the lease being edited (propertyAssetId, space, propertyName, region, landlord)
 * @param set      (patch) => void
 * @param places   the place index (usePlaces())
 * @param typedAs  what the lease was called before it was tied to a property
 * @param suggest  the property the server's rule thinks this is, or ''
 * @param typed    the two boxes as before (Property or Space, Region) - drawn under "Type It Instead"
 */
export default function LeaseProperty({ l, set, places, typedAs = '', suggest = '', typed }) {
  const picked = places.properties.find((p) => p.id === l.propertyAssetId) || null;
  const hidden = !!l.propertyAssetId && !picked;             // tied to a property this person cannot open
  const [typing, setTyping] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);             // a link saved on the property in this sitting
  const [linkError, setLinkError] = useState('');
  const [filled, setFilled] = useState({});
  // The link is saved on the PROPERTY, so only someone who may edit Asset Management is offered the check.
  const role = useRole();
  const mayCheck = role?.canAccessModule ? role.canAccessModule('property-asset', 'administrator', 'editor') : false;
  const saveLink = (p, link) => {
    setLinkError('');
    return api.saveAssetMapLink(p.id, link)
      .then(() => { setChecked(true); setChecking(false); places.reload?.(); })
      .catch((e) => setLinkError(e?.message || 'Could not save the link on the property.'));
  };
  const offer = !picked && !hidden ? places.properties.find((p) => p.id === suggest) || null : null;
  // Until one is picked the lease still opens the one place that keeps its books (place_links.property_for_lease).
  const onBooks = !picked && !hidden && !offer ? places.properties.find((p) => p.id === places.forEntity?.(l.entityCode)) || null : null;

  // The label, the county and an empty landlord follow the property - a landlord somebody typed is never replaced.
  const tie = (p, space = l.space) => {
    const patch = { propertyAssetId: p.id, space: space || '', propertyName: leaseLabel(p, space), region: countyText(p) };
    const marks = {};
    if (p.owner && (!String(l.landlord || '').trim() || filled.landlord)) { patch.landlord = p.owner; marks.landlord = true; }
    set(patch); setFilled(marks); setTyping(false); setChecking(false); setChecked(false); setLinkError('');
  };
  const untie = () => { set({ propertyAssetId: '', space: '' }); setTyping(true); };

  if (typing || hidden) {
    return (
      <>
        {typed}
        <div style={{ gridColumn: '1 / -1', ...quiet }}>
          {hidden ? 'This lease is tied to a property you cannot open in Asset Management.' : <>Typed by hand, so it is not tied to Asset Management. <button type="button" style={linkBtn} onClick={() => setTyping(false)}>Pick the Property Instead</button></>}
        </div>
      </>
    );
  }

  const onMaps = picked && (picked.mapsChecked || checked);
  return (
    <div style={{ gridColumn: '1 / -1', display: 'grid', gap: 6 }} data-testid="lease-property">
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(120px, 1fr)', gap: 10 }}>
        <div>
          <label style={label} htmlFor="lease-property-asset">Property</label>
          <PropertyCombo id="lease-property-asset" properties={places.properties} picked={picked} onPick={(p) => tie(p)} />
        </div>
        <div>
          <label style={label} htmlFor="lease-space">Suite or Unit</label>
          <input id="lease-space" type="text" maxLength={60} value={l.space || ''} placeholder="Ste 200" disabled={!picked}
            onChange={(e) => set({ space: e.target.value, propertyName: leaseLabel(picked, e.target.value) })} style={{ ...control, width: '100%' }} />
        </div>
      </div>

      {picked && (
        <div style={{ display: 'grid', gap: 2 }}>
          <div style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'flex-start' }}>
            <MapPin size={14} aria-hidden="true" style={{ flexShrink: 0, marginTop: 3, color: 'var(--text-muted)' }} />
            <span>{[addressLine(picked) || 'No address in Asset Management yet', countyText(picked)].filter(Boolean).join(' \u00B7 ')}</span>
          </div>
          <div style={{ fontSize: 13, paddingLeft: 20 }}>
            {onMaps
              ? <span style={{ color: 'var(--ok-fg, #15803d)', fontWeight: 600 }}><Check size={13} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> Checked on Google Maps</span>
              : <span style={{ color: 'var(--warn-fg)' }}>Not checked on Google Maps yet.{mayCheck ? <> <button type="button" style={linkBtn} onClick={() => setChecking((v) => !v)}>Check It Now</button></> : null}</span>}
          </div>
          <div style={{ ...quiet, paddingLeft: 20 }}>
            From <PlaceLink propertyId={picked.id}>{picked.name}</PlaceLink> in Asset Management{picked.partOf ? `, a parcel of ${picked.partOf}` : ''}. The list shows this lease as <strong style={{ color: 'var(--text-primary)' }}>{leaseLabel(picked, l.space)}</strong>. <button type="button" style={{ ...linkBtn, fontWeight: 400, color: 'var(--text-secondary)', textDecoration: 'underline' }} onClick={untie}>Type It Instead</button>
          </div>
          {filled.landlord && <div style={{ ...quiet, paddingLeft: 20 }}>Landlord filled from the property&apos;s owner. Change it below for a sublease.</div>}
          {checking && !onMaps && (
            <div style={{ paddingLeft: 20, marginTop: 4 }}>
              <div style={quiet}>Paste the place&apos;s Google Maps link. It is saved on the property, so every module reads the same checked address.</div>
              <WorkSiteLinkPanel link="" point={null} savedPoint={null} what="property" searchFor={addressLine(picked)} resolve={api.resolveAssetLink}
                onResolved={({ link, point }) => saveLink(picked, point?.url || link)} />
              {linkError && <div role="alert" style={{ fontSize: 12, color: 'var(--bad-fg)', marginTop: 4 }}>{linkError}</div>}
            </div>
          )}
        </div>
      )}

      {!picked && offer && (
        <div style={{ fontSize: 13 }}>
          {typedAs ? <>Typed today as &quot;{typedAs}&quot;. </> : null}This looks like <strong>{offer.name}</strong>{addressLine(offer) ? ` - ${addressLine(offer)}` : ''}. <button type="button" style={linkBtn} onClick={() => tie(offer, spaceIn(typedAs))}>Use It</button>
        </div>
      )}
      {!picked && !offer && typedAs && <div style={quiet}>Typed today as &quot;{typedAs}&quot;. Pick its property above and the address comes with it.</div>}
      {onBooks && (
        <div style={quiet}>
          Until one is picked, this lease opens {onBooks.name} - the one property on entity {l.entityCode}. <button type="button" style={linkBtn} onClick={() => tie(onBooks, spaceIn(typedAs))}>Use It</button>
        </div>
      )}

      {!picked && (
        <div style={quiet}>
          Not in Asset Management yet? <button type="button" style={linkBtn} onClick={() => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'property-asset', sub: 'asset-portfolio' } }))}>Add the Property There</button> or <button type="button" style={linkBtn} onClick={() => setTyping(true)}>Type It Instead</button>
        </div>
      )}
    </div>
  );
}
