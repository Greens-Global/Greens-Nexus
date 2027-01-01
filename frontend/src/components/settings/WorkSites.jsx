// Settings > Work Sites: the one library, its form, and a company's own sites.
// Split out of views/HR.jsx on 12/30/2026, moved as it was.
import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Plus, Search, X, Check, Pencil, CheckCircle, Building2, Trash2, AlertTriangle,
  ChevronDown, Link2, ExternalLink,
} from 'lucide-react';
import { api } from '../../api';
import { formatDate } from '../../lib/datetime';
import { formatDistance, metersToFeet, feetToMeters } from '../../lib/distance';
import { dialog } from '../../ui/dialog';
import { HOLD_MAJOR_MS } from '../../ui/HoldButton';
import { SkeletonBlocks, ErrorBanner, Spinner } from '../AsyncState';
import WorkSiteAddressMap from '../WorkSiteAddressMap';
import WorkSiteLinkPanel from '../WorkSiteLinkPanel';
import { googleMapsUrl } from '../../lib/addressSearch';
import WorkSiteFenceCheck from '../WorkSiteFenceCheck';
import AnchoredMenu from '../AnchoredMenu';
import { useRole } from '../../contexts/RoleContext';
import { FL } from '../../people/recordBits';
import { useGroupDirty } from '../../lib/groupDirty';
import { confirmDiscard } from '../../lib/dialogGuard';

// ── Work sites (Neil, Sep 25) - ONE global library (Settings -> Company
// Settings -> Work Site Library), and each company picks the sites its people
// punch at from it: all of them, some, or one (Sacred Natural has one site, so
// its people must not resolve to a Greens office). A site added from a
// company's tab lands in the library too, so it is entered once and every
// other company can pick it. Replaces the Sep 18 single-company `company` tag,
// where claiming a site for one company took it away from every other.
// address_verified: the coordinates came from an address picked in the search
// (Sep 30). verifiedAt is the saved state.
// Google Maps link (Sep 30): location_source 'google_link' + map_link = the
// point came from a pasted Google Maps link (or coordinates) - the accurate
// path for addresses the search misplaces. loc_changed = the point was set in
// this edit, so the source/link are sent (a radius-only edit leaves them).
// addr_manual: the address is being typed by hand (the link had none, or HR
// chose to); link_address: the address the last pasted link gave. Library
// forms also carry company_ids (Oct 1); a company's own tab does not.
const SITE_BLANK = { name: '', address: '', latitude: '', longitude: '', radius_m: 150, office_ips: '', notes: '', address_verified: false, verifiedAt: '', verifiedBy: '',
  location_source: '', map_link: '', link_point: null, loc_changed: false, addr_manual: false, link_address: '' };
const siteForm = s => ({ name: s.name, address: s.address || '', latitude: s.latitude || '', longitude: s.longitude || '', radius_m: s.radiusM ?? 150, office_ips: s.officeIps || '', notes: s.notes || '', address_verified: false,
  verifiedAt: s.addressVerifiedAt || '', verifiedBy: s.addressVerifiedBy || '',
  location_source: s.locationSource || '', map_link: s.mapLink || '', link_point: null, loc_changed: false,
  addr_manual: false, link_address: '',
  saved_point: s.latitude && s.longitude && Number.isFinite(Number(s.latitude)) ? [Number(s.latitude), Number(s.longitude)] : null });
// What a save sends: never the form-only keys, and the location source/link
// only when the point was set in this edit.
const siteBody = f => {
  const { link_point, loc_changed, addr_manual, link_address, verifiedAt, verifiedBy, saved_point, pin_adjusted, location_source, map_link, ...rest } = f;   // eslint-disable-line no-unused-vars
  // The form keeps exact meters (the editor works in feet); the API stores whole meters.
  return { ...rest, radius_m: Math.round(Number(f.radius_m)) || 150, ...(loc_changed ? { location_source, map_link } : {}) };
};
// What tells an edit from none: what a save would send, the companies in any order.
const siteKey = f => JSON.stringify({ ...siteBody(f), company_ids: [...(f.company_ids || [])].sort() });
// The list badge: a site whose point came from the old map pin is re-checked
// once by searching its address (Sep 30) - nothing moves until someone does.
function SiteVerifyBadge({ s }) {
  if (s.latitude && s.longitude && s.locationSource === 'google_link') {
    return (
      <a href={s.mapLink && /^https?:/i.test(s.mapLink) ? s.mapLink : googleMapsUrl(s.latitude, s.longitude)} target="_blank" rel="noreferrer"
        onClick={e => e.stopPropagation()} title="Placed from a Google Maps link - open it"
        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '1px 8px', borderRadius: 999, verticalAlign: 'middle',
          background: 'rgba(37,99,235,0.1)', color: 'var(--dk-blue-ink, #1d4ed8)', textDecoration: 'none' }}>
        <Link2 size={10} /> Google Maps
      </a>
    );
  }
  if (s.latitude && s.longitude && s.addressVerifiedAt) return null;
  const noPoint = !(s.latitude && s.longitude);
  return (
    <span title={noPoint ? 'Not placed yet - edit the location and paste its Google Maps link.' : 'This location was placed with the old map pin. Edit it and paste its Google Maps link to confirm where it is.'}
      style={{ display: 'inline-block', marginLeft: 8, fontSize: 11, fontWeight: 700, padding: '1px 8px', borderRadius: 999, verticalAlign: 'middle',
        background: 'rgba(180,83,9,0.12)', color: 'var(--dk-amber-ink, #b45309)' }}>
      {noPoint ? 'No Location' : 'Verify Location'}
    </span>
  );
}
const siteLine = s => [s.address, (s.latitude && s.longitude) ? `${s.latitude}, ${s.longitude} · ${formatDistance(s.radiusM)}` : ''].filter(Boolean).join(' · ') || '-';

// Radius guidance (competitor research, Sep 30): phone GPS drifts ~50 m, so a
// fence under 100 m flags people who are on-site; most sites want 100-300 m.
// Entered and shown in FEET (Oct 2 - US units); stored in meters as before.
const RADIUS_PRESETS_FT = [330, 500, 650, 1000, 1650];
const ftOf = m => Math.round(metersToFeet(m));

// ── The location form (Neil, Oct 1) ─────────────────────────────────────────
// ONE way to place a location: paste the building's Google Maps link. Its
// address fills itself from the same link, written the US way ("25260 N
// Centre City Pkwy, Escondido, CA 92026"), and is typed by hand only when the
// link carries none ("there should be an option to put in a manual address").
// The address search is gone ("keep this very, very simple"). Every input -
// and the how-to - sits on the left, the map on the right; the pin can still
// be nudged, measured from the link's point. The last 30 days of punches are
// an opt-in check, off by default ("that should not be there by default").
const PUNCHES_PREF = 'nexus:locations:showPunches';

function SwitchRow({ on, onChange, label, hint }) {
  return (
    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer' }}>
      <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={onChange}
        style={{ position: 'relative', width: 34, height: 20, borderRadius: 999, border: 'none', cursor: 'pointer', flexShrink: 0, marginTop: 1,
          background: on ? 'hsl(var(--color-green-solid))' : 'var(--line)', transition: 'background .15s' }}>
        <span style={{ position: 'absolute', top: 2, left: on ? 16 : 2, width: 16, height: 16, borderRadius: '50%', background: '#fff',
          transition: 'left .15s', boxShadow: '0 1px 2px rgba(0,0,0,0.2)' }} />
      </button>
      <span style={{ fontSize: 13 }}>
        <span style={{ fontWeight: 700, color: 'var(--ink)' }}>{label}</span>
        {hint && <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 1 }}>{hint}</span>}
      </span>
    </label>
  );
}

// Which companies' people punch in at this location (Neil, Oct 1: "option A
// should be all ... or you select some", right here instead of backing into
// each company's settings). A multi-select dropdown (Neil, Oct 2): All at the
// top, then every company with a checkbox. All = every company there is
// today; a company added later picks it from its own Locations tab.
function LocationCompanyPicker({ entities, value, onChange }) {
  const btnRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ids = entities.map(e => e.id);
  const picked = new Set(value);
  const isAll = ids.length > 0 && ids.every(id => picked.has(id));
  const some = !isAll && value.length > 0;
  const names = entities.filter(e => picked.has(e.id)).map(e => e.name);
  const summary = isAll ? 'All Companies'
    : names.length === 0 ? 'Select companies'
    : names.length <= 2 ? names.join(', ')
    : `${names.slice(0, 2).join(', ')} +${names.length - 2} more`;
  const needle = q.trim().toLowerCase();
  const shown = needle ? entities.filter(e => (e.name || '').toLowerCase().includes(needle)) : entities;
  const toggle = id => onChange(picked.has(id) ? value.filter(x => x !== id) : [...value, id]);
  const row = { display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: '7px 10px', border: 'none', borderRadius: 7,
    background: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, color: 'var(--ink)', textAlign: 'left' };
  const box = (on, partial = false) => (
    <span aria-hidden style={{ width: 16, height: 16, borderRadius: 4, flexShrink: 0, display: 'grid', placeItems: 'center',
      border: `1.5px solid ${on || partial ? 'hsl(var(--color-green))' : 'var(--line)'}`, background: on ? 'hsl(var(--color-green-solid))' : 'var(--card)' }}>
      {on ? <Check size={11} color="#fff" strokeWidth={3} /> : partial ? <span style={{ width: 8, height: 2, borderRadius: 1, background: 'hsl(var(--color-green-solid))' }} /> : null}
    </span>
  );
  return (
    <div>
      <label style={FL} id="loc-companies-label">COMPANIES</label>
      <button ref={btnRef} type="button" aria-haspopup="listbox" aria-expanded={open} aria-labelledby="loc-companies-label"
        onClick={() => { setOpen(o => !o); setQ(''); }} className="form-input"
        style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit',
          color: value.length ? 'var(--ink)' : 'var(--muted)' }}>
        <Building2 size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary}</span>
        <ChevronDown size={14} style={{ color: 'var(--muted)', flexShrink: 0, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />
      </button>
      <AnchoredMenu anchorRef={btnRef} open={open} onClose={() => setOpen(false)} align="start"
        style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 10, boxShadow: '0 10px 30px rgba(0,0,0,0.14)',
          padding: 6, minWidth: Math.max(240, btnRef.current?.offsetWidth || 0), maxHeight: 360, overflowY: 'auto' }}>
        <div role="listbox" aria-multiselectable="true" aria-label="Companies">
          {entities.length > 8 && (
            <input className="form-input" autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search companies"
              style={{ width: '100%', fontSize: 13, marginBottom: 6 }} />
          )}
          {!needle && (
            <>
              <button type="button" role="option" aria-selected={isAll} onClick={() => onChange(isAll ? [] : ids)} style={{ ...row, fontWeight: 700 }}
                onMouseEnter={e => { e.currentTarget.style.background = 'var(--mist)'; }} onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}>
                {box(isAll, some)} All
              </button>
              <div style={{ height: 1, background: 'var(--line)', margin: '4px 2px' }} />
            </>
          )}
          {shown.map(e => (
            <button key={e.id} type="button" role="option" aria-selected={picked.has(e.id)} onClick={() => toggle(e.id)} style={row}
              onMouseEnter={ev => { ev.currentTarget.style.background = 'var(--mist)'; }} onMouseLeave={ev => { ev.currentTarget.style.background = 'none'; }}>
              {box(picked.has(e.id))} {e.name}
            </button>
          ))}
          {shown.length === 0 && <div style={{ padding: '8px 10px', fontSize: 13, color: 'var(--muted)' }}>No companies match.</div>}
        </div>
      </AnchoredMenu>
      <p style={{ fontSize: 12, color: value.length ? 'var(--muted)' : 'var(--dk-amber-ink, #b45309)', margin: '6px 0 0' }}>
        {isAll ? 'People at every company can punch in here. A company added later picks it from its own Locations tab.'
          : value.length ? `${value.length} of ${entities.length} compan${entities.length === 1 ? 'y' : 'ies'} - their people can punch in here.`
          : 'No company yet - it stays in the library until one is picked.'}
      </p>
    </div>
  );
}

function WorkSiteForm({ f, set, busy, onBack, onSave, hint, siteId = '', entities = null }) {
  // The form as it opened: it is mounted once per location. Back, and leaving
  // the subject or the company, ask before typed work goes (CLAUDE.md).
  const [opened] = useState(() => siteKey(f));
  const dirty = siteKey(f) !== opened;
  useGroupDirty(dirty, onSave);
  const back = async () => { if (!dirty || await confirmDiscard()) onBack(); };
  const [checkPoints, setCheckPoints] = useState(null);
  const [focus, setFocus] = useState(null);
  // Off by default (Neil); remembered per viewer once turned on.
  const [showPunches, setShowPunches] = useState(() => { try { return localStorage.getItem(PUNCHES_PREF) === '1'; } catch { return false; } });
  const togglePunches = () => {
    const next = !showPunches;
    setShowPunches(next);
    if (!next) setCheckPoints(null);
    try { localStorage.setItem(PUNCHES_PREF, next ? '1' : '0'); } catch { /* storage blocked - just this visit */ }
  };
  const r = Number(f.radius_m) || 0;          // meters, as stored
  const [ftDraft, setFtDraft] = useState(null);   // the feet box while typing
  const setFeet = (ft) => set('radius_m', feetToMeters(ft));
  const hasPoint = f.latitude !== '' && f.longitude !== '' && Number.isFinite(Number(f.latitude)) && Number.isFinite(Number(f.longitude));
  const status = f.loc_changed && f.location_source === 'google_link'
    ? (f.pin_adjusted ? 'Pin fine-tuned from the Google Maps point. Save to keep it.' : 'Placed from the Google Maps link. Save to keep it.')
    : f.loc_changed && f.pin_adjusted ? 'Pin fine-tuned on the map. Save to keep it.'
    : f.location_source === 'google_link' && hasPoint ? `Placed from a Google Maps link${f.verifiedAt ? ` on ${formatDate(f.verifiedAt)}` : ''}${f.verifiedBy ? ` by ${f.verifiedBy}` : ''}.`
    : f.verifiedAt && hasPoint ? `Placed from its address on ${formatDate(f.verifiedAt)}. Paste its Google Maps link to confirm it.`
    : hasPoint ? 'Placed with the old map pin. Paste its Google Maps link to confirm where it is.'
    : 'Not placed yet. Paste the Google Maps link of the building.';
  const good = f.loc_changed || (f.location_source === 'google_link' && hasPoint);
  const linkAddress = f.link_address || '';
  return (
    <div style={{ padding: '18px 4px', display: 'flex', gap: 28, flexWrap: 'wrap', alignItems: 'flex-start' }}>
      {/* Left: every input, top to bottom in the order they are filled in. */}
      <div style={{ flex: '1 1 380px', maxWidth: 500, display: 'flex', flexDirection: 'column', gap: 16 }}>
        {hint && <p style={{ fontSize: 12, color: 'var(--muted)', margin: 0 }}>{hint}</p>}
        <div>
          <label style={FL}>NAME *</label>
          <input className="form-input" style={{ width: '100%' }} value={f.name} autoFocus placeholder="e.g. Green Storage Escondido"
            onChange={e => set('name', e.target.value)} />
        </div>

        <div>
          <label style={FL}>GOOGLE MAPS LINK</label>
          <WorkSiteLinkPanel link={f.map_link} point={f.link_point} savedPoint={siteId ? f.saved_point : null} searchFor={f.map_link ? '' : f.address}
            onResolved={({ link, point }) => {
              set('latitude', point.lat.toFixed(6)); set('longitude', point.lng.toFixed(6));
              set('location_source', 'google_link'); set('map_link', link); set('link_point', point);
              set('loc_changed', true); set('address_verified', false); set('pin_adjusted', false);
              // The link's address replaces whatever was there - it is the
              // source of truth. None in the link: HR types it.
              set('link_address', point.address || '');
              if (point.address) { set('address', point.address); set('addr_manual', false); } else set('addr_manual', true);
              if (!f.name.trim() && point.placeName) set('name', point.placeName);
              setFocus({ lat: point.lat, lng: point.lng, key: Date.now() });
            }} />
        </div>

        <div>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
            <label style={FL} htmlFor="loc-address">ADDRESS</label>
            {(f.addr_manual || hasPoint || f.address) && (
              <button type="button" onClick={() => {
                  if (f.addr_manual && linkAddress) set('address', linkAddress);
                  set('addr_manual', !f.addr_manual);
                }}
                style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>
                {f.addr_manual ? (linkAddress ? "Use the Link's Address" : 'Done') : 'Enter Manually'}
              </button>
            )}
          </div>
          <input id="loc-address" className="form-input" value={f.address} readOnly={!f.addr_manual}
            onChange={e => set('address', e.target.value)}
            placeholder={f.addr_manual ? 'e.g. 25260 N Centre City Pkwy, Escondido, CA 92026' : 'Filled in from the Google Maps link'}
            style={{ width: '100%', ...(f.addr_manual ? null : { background: 'var(--mist)' }) }} />
          {f.addr_manual && f.loc_changed && !linkAddress && (
            <p style={{ fontSize: 12, color: 'var(--dk-amber-ink, #b45309)', margin: '5px 0 0' }}>The link does not include an address - type it in.</p>
          )}
          <div style={{ fontSize: 12, marginTop: 6, color: good ? 'hsl(var(--color-green))' : 'var(--dk-amber-ink, #b45309)', lineHeight: 1.45 }}>
            {status}
            {/* The link's result card shows the point while it is fresh. */}
            {hasPoint && !f.link_point && (
              <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}> {Number(f.latitude).toFixed(6)}, {Number(f.longitude).toFixed(6)}</span>
            )}
            {hasPoint && (
              <> <a href={f.location_source === 'google_link' && /^https?:/i.test(f.map_link || '') ? f.map_link : googleMapsUrl(f.latitude, f.longitude)}
                target="_blank" rel="noreferrer" style={{ color: 'var(--wk-brand-ink, #2b45e1)', fontWeight: 600, whiteSpace: 'nowrap' }}>
                Open in Google Maps <ExternalLink size={10} /></a></>
            )}
          </div>
        </div>

        {entities && (
          <LocationCompanyPicker entities={entities} value={f.company_ids || []} onChange={ids => set('company_ids', ids)} />
        )}

        <div>
          <label style={FL}>NOTES</label>
          <textarea className="form-input" rows={2} style={{ width: '100%', resize: 'vertical', fontFamily: 'Inter,sans-serif', fontSize: 13 }}
            value={f.notes} onChange={e => set('notes', e.target.value)} placeholder="e.g. Punch in at the office by the front gate" />
        </div>

        {hasPoint && (
          <div>
            <SwitchRow on={showPunches} onChange={togglePunches} label="Show Punches Here"
              hint="The last 30 days of punches near this location, and which fall inside the circle - dots on the map." />
            {showPunches && (
              <WorkSiteFenceCheck lat={f.latitude} lng={f.longitude} radiusM={f.radius_m} siteId={siteId}
                moved={!!siteId} onPoints={setCheckPoints} />
            )}
          </div>
        )}

        <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
          <button className="secondary-btn" onClick={back} disabled={busy}>Back</button>
          <button className="primary-btn" onClick={onSave} disabled={!f.name.trim() || busy} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, opacity: (!f.name.trim() || busy) ? 0.6 : 1 }}>
            {busy ? <Spinner size={14} /> : <CheckCircle size={14} />} Save
          </button>
        </div>
      </div>

      {/* Right: the map, kept in view while the inputs scroll. */}
      <div style={{ flex: '1 1 380px', minWidth: 300, position: 'sticky', top: 12, alignSelf: 'flex-start' }}>
        <WorkSiteAddressMap lat={f.latitude} lng={f.longitude} radiusM={f.radius_m}
          showSearch={false} focus={focus} checkPoints={showPunches ? checkPoints : null}
          anchorLabel={f.location_source === 'google_link' ? 'the Google Maps point' : 'the saved point'}
          adjustable={!!(f.loc_changed || (f.verifiedAt && hasPoint))}
          onAdjust={({ lat, lng }) => {
            set('latitude', lat.toFixed(6)); set('longitude', lng.toFixed(6));
            set('pin_adjusted', true); set('loc_changed', true);
            if (!f.location_source) set('location_source', 'address');
          }} />
        {/* The circle's size sits with the circle (Neil, Oct 2). */}
        <div style={{ marginTop: 14 }}>
          <label style={FL}>GEOFENCE RADIUS</label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <input type="range" min={165} max={3300} step={25} value={Math.min(3300, Math.max(165, ftOf(r || 150)))} aria-label="Geofence radius slider"
              onChange={e => { setFtDraft(null); setFeet(Number(e.target.value)); }} style={{ flex: 1, accentColor: 'hsl(217,91%,50%)' }} />
            <input className="form-input" type="number" min={80} max={16400} value={ftDraft ?? (f.radius_m === '' ? '' : ftOf(r))} aria-label="Geofence radius in feet"
              onChange={e => { setFtDraft(e.target.value); setFeet(e.target.value); }} onBlur={() => setFtDraft(null)} style={{ width: 84 }} />
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>ft</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' }}>
            {RADIUS_PRESETS_FT.map(v => {
              const on = ftOf(r) === v;
              return (
                <button key={v} type="button" onClick={() => { setFtDraft(null); setFeet(v); }} aria-pressed={on}
                  style={{ padding: '2px 9px', borderRadius: 999, border: `1px solid ${on ? 'hsl(217,91%,50%)' : 'var(--line)'}`, background: on ? 'rgba(37,99,235,0.1)' : 'var(--card)',
                    color: on ? 'var(--dk-blue-ink, #1d4ed8)' : 'var(--ink)', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>{v.toLocaleString('en-US')} ft</button>
              );
            })}
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>{r > 0 ? `= ${formatDistance(2 * r)} across` : ''}</span>
          </div>
          <p style={{ fontSize: 12, margin: '6px 0 0', color: r > 0 && r < 100 ? 'var(--dk-amber-ink, #b45309)' : 'var(--muted)', display: 'flex', gap: 5, alignItems: 'flex-start' }}>
            {r > 0 && r < 100
              ? <><AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 2 }} /> Under 330 ft, normal phone GPS drift will mark people who are on-site as Out of Location.</>
              : 'Most locations work well at 330-1,000 ft. For a large property, put the pin in the middle of it and widen the circle to cover where people work.'}
          </p>
        </div>
        {/* A desk computer has no GPS and can guess its place hundreds of feet off;
            on this network a rough fix counts as here (Pranshu, 12/01/2026). */}
        <div style={{ marginTop: 14 }}>
          <label style={FL} htmlFor="site-office-ips">OFFICE INTERNET ADDRESS</label>
          <input id="site-office-ips" className="form-input" value={f.office_ips || ''} placeholder="Learned automatically"
            onChange={e => set('office_ips', e.target.value)} style={{ width: '100%' }} />
          <p style={{ fontSize: 12, margin: '6px 0 0', color: 'var(--muted)' }}>
            Usually left blank: Nexus learns this location's network by itself from phone punches made here. A computer without GPS that punches from it counts as here; a phone's GPS still decides, and Location Off stays Location Off. Type an address only for a brand-new location nobody has punched at by phone yet. Separate several with commas.
          </p>
        </div>
      </div>
    </div>
  );
}

export function CompanyWorkSitesTab({ entity, sites: found, failed = false, onChanged, toastOk, toastErr }) {
  const [mode, setMode] = useState(null); // null | 'new' | site.id
  const [f, setF] = useState(SITE_BLANK);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  const sites = found || [];
  const onCompany = s => (s.companies || []).includes(entity.id);
  const mySites = sites.filter(onCompany);
  const library = sites.filter(s => !onCompany(s));
  const needle = q.trim().toLowerCase();
  const libraryShown = needle ? library.filter(s => `${s.name} ${s.address || ''}`.toLowerCase().includes(needle)) : library;

  const startNew = () => { setF(SITE_BLANK); setMode('new'); };
  const startEdit = s => { setF(siteForm(s)); setMode(s.id); };

  async function save() {
    if (!f.name.trim() || busy) return false;
    setBusy(true);
    try {
      const body = siteBody(f);
      // New from here = into the library AND onto this company's list.
      if (mode === 'new') await api.createWorkSite({ ...body, company: entity.id }); else await api.updateWorkSite(mode, body);
      await onChanged(); toastOk('Location saved.'); setMode(null); setBusy(false);
      return true;
    } catch (e) { toastErr(e?.message || 'Could not save location.'); }
    setBusy(false);
    return false;
  }
  async function unlink(s) {
    if (!await dialog.confirm(`Remove "${s.name}" from ${entity.name}? ${entity.name} employees will no longer punch at it. It stays in the Location Library for other companies.`, { title: 'Remove location', confirmText: 'Remove', danger: true })) return;
    try { await api.removeCompanyWorkSite(entity.id, s.id); await onChanged(); toastOk(`Removed from ${entity.name}.`); }
    catch (e) { toastErr(e?.message || 'Could not remove.'); }
  }
  async function add(list) {
    if (!list.length || busy) return; setBusy(true);
    try {
      await api.addCompanyWorkSites(entity.id, list.map(s => s.id)); await onChanged();
      toastOk(list.length === 1 ? `Added ${list[0].name}.` : `Added ${list.length} locations.`);
    } catch (e) { toastErr(e?.message || 'Could not add.'); }
    setBusy(false);
  }

  if (mode) {
    const shared = mode !== 'new' && (sites.find(s => s.id === mode)?.companies || []).length > 1;
    return <WorkSiteForm f={f} set={set} busy={busy} onBack={() => setMode(null)} onSave={save} siteId={mode === 'new' ? '' : mode}
      hint={mode === 'new' ? `Saved to the Location Library and added to ${entity.name}.` : shared ? 'Other companies use this location too - changes apply to them as well.' : ''} />;
  }

  if (failed && !sites.length) return <ErrorBanner message="Couldn't load locations right now." onRetry={onChanged} />;
  if (!found) return <SkeletonBlocks count={3} height={48} borderRadius={10} />;
  return (
    <div style={{ padding: '18px 4px' }}>
      <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 12px' }}>{entity.name} employees can only punch at these geofenced sites.</p>
      {mySites.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '20px 16px', color: 'var(--muted)', fontSize: 13, border: '1px dashed var(--line)', borderRadius: 10 }}>No locations for {entity.name} yet - add them from the library below.</div>
      ) : mySites.map(s => (
        <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 10px', borderBottom: '1px solid var(--line)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 700 }}>{s.name}<SiteVerifyBadge s={s} /></div>
            <div style={{ fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{siteLine(s)}</div>
          </div>
          <button className="secondary-btn" onClick={() => startEdit(s)} style={{ padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 5 }}><Pencil size={13} /> Edit</button>
          <button className="secondary-btn" onClick={() => unlink(s)} style={{ padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 5, color: 'hsl(var(--color-red))' }}><X size={13} /> Remove</button>
        </div>
      ))}
      <div style={{ paddingTop: 14 }}>
        <button className="primary-btn" onClick={startNew} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Plus size={14} /> Add New Location</button>
      </div>

      {library.length > 0 && (
        <div style={{ marginTop: 28, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 200 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>Add From Location Library</div>
              <p style={{ fontSize: 12, color: 'var(--muted)', margin: '2px 0 0' }}>Locations already in Nexus that {entity.name} doesn't use yet.</p>
            </div>
            <div style={{ position: 'relative' }}>
              <Search size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
              <input className="form-input" value={q} onChange={e => setQ(e.target.value)} placeholder="Search locations" style={{ paddingLeft: 28, width: 200, fontSize: 13 }} />
            </div>
            <button className="secondary-btn" onClick={() => add(libraryShown)} disabled={busy || !libraryShown.length} style={{ padding: '5px 10px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <Plus size={13} /> Add All ({libraryShown.length})
            </button>
          </div>
          <div style={{ marginTop: 8 }}>
            {libraryShown.length === 0 ? (
              <div style={{ fontSize: 13, color: 'var(--muted)', padding: '12px 10px' }}>No locations match "{q}".</div>
            ) : libraryShown.map(s => (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '9px 10px', borderBottom: '1px solid var(--line)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{s.name}</div>
                  <div style={{ fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.address || '-'}</div>
                </div>
                <button className="secondary-btn" onClick={() => add([s])} disabled={busy} style={{ padding: '5px 10px', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={13} /> Add</button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Work Site Library (Neil, Sep 25) - every work site, entered once; each
// company then picks its own from its Work Sites tab. Lives under Settings ->
// Global Settings, not inside any one company.
export function WorkSiteLibrary({ toastOk, toastErr }) {
  const [sites, setSites] = useState(null);
  const [entities, setEntities] = useState([]);
  const canDelete = !!useRole()?.can?.('owner');      // the server's rule: a Super Administrator
  const [mode, setMode] = useState(null); // null | 'new' | site.id
  const [f, setF] = useState(SITE_BLANK);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const set = (k, v) => setF(p => ({ ...p, [k]: v }));
  // A failed read says so with Retry - never "No locations yet." (People
  // review, 12/29/2026). A list already on screen stays under the notice.
  const [loadErr, setLoadErr] = useState(false);
  const load = useCallback(() => { setLoadErr(false); return api.getWorkSites().then(setSites).catch(() => setLoadErr(true)); }, []);
  useEffect(() => { load(); api.getEntities().then(setEntities).catch(() => {}); }, [load]);
  const entityName = id => entities.find(en => en.id === id)?.name || '';

  async function save() {
    if (!f.name.trim() || busy) return false;
    setBusy(true);
    try {
      const body = siteBody(f);
      if (mode === 'new') await api.createWorkSite(body); else await api.updateWorkSite(mode, body);
      await load(); toastOk('Location saved.'); setMode(null); setBusy(false);
      return true;
    } catch (e) { toastErr(e?.message || 'Could not save the location.'); }
    setBusy(false);
    return false;
  }
  async function remove(s) {
    const used = (s.companies || []).map(entityName).filter(Boolean);
    const msg = used.length ? `Delete "${s.name}"? It is removed from ${used.join(', ')} too.` : `Delete "${s.name}"?`;
    // Gone for good, from every company that uses it: held (Hold to confirm).
    await dialog.confirm(msg, {
      title: 'Delete Location', confirmText: 'Delete', doneText: 'Deleted', hold: true, holdMs: HOLD_MAJOR_MS,
      onConfirm: async () => {
        try { await api.deleteWorkSite(s.id); }
        catch (e) { throw new Error(e?.message || 'Could not delete.', { cause: e }); }
        await load(); toastOk('Location deleted.');
      },
    });
  }

  const loadFailed = loadErr && <ErrorBanner message="Couldn't load locations right now." onRetry={load} />;
  if (sites === null) return loadFailed || <SkeletonBlocks count={3} height={48} borderRadius={10} />;
  if (mode) {
    const used = mode === 'new' ? [] : (sites.find(s => s.id === mode)?.companies || []);
    return <WorkSiteForm f={f} set={set} busy={busy} onBack={() => setMode(null)} onSave={save} siteId={mode === 'new' ? '' : mode}
      entities={entities}
      hint={used.length > 1 ? 'Several companies use this location - changes apply to all of them.' : ''} />;
  }
  const needle = q.trim().toLowerCase();
  const shown = needle ? sites.filter(s => `${s.name} ${s.address || ''}`.toLowerCase().includes(needle)) : sites;
  // Every company there is - read as "All Companies" rather than a long list.
  const usedText = (s) => {
    const ids = s.companies || [];
    if (entities.length > 1 && entities.every(en => ids.includes(en.id))) return 'Used by All Companies';
    const used = ids.map(entityName).filter(Boolean);
    return used.length ? `Used by ${used.join(', ')}` : 'Not used by any company yet';
  };
  return (
    <div>
      {loadFailed && <div style={{ marginBottom: 10 }}>{loadFailed}</div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
        <p style={{ flex: 1, minWidth: 200, fontSize: 12, color: 'var(--muted)', margin: 0 }}>Every location, entered once. Pick the companies whose people punch in at each one - here, or under Locations with the company picked.</p>
        <div style={{ position: 'relative' }}>
          <Search size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
          <input className="form-input" value={q} onChange={e => setQ(e.target.value)} placeholder="Search locations" style={{ paddingLeft: 28, width: 200, fontSize: 13 }} />
        </div>
        <button className="primary-btn" onClick={() => { setF({ ...SITE_BLANK, company_ids: [] }); setMode('new'); }} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Plus size={14} /> Add Location</button>
      </div>
      {shown.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '20px 16px', color: 'var(--muted)', fontSize: 13, border: '1px dashed var(--line)', borderRadius: 10 }}>{sites.length ? `No locations match "${q}".` : 'No locations yet.'}</div>
      ) : shown.map(s => {
        const usedLine = usedText(s);
        return (
          <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 10px', borderBottom: '1px solid var(--line)' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>{s.name}<SiteVerifyBadge s={s} /></div>
              <div style={{ fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{siteLine(s)}</div>
              <div style={{ fontSize: 12, color: (s.companies || []).length ? 'var(--ink)' : 'var(--muted)', marginTop: 2 }}>{usedLine}</div>
            </div>
            <button className="secondary-btn" onClick={() => { setF({ ...siteForm(s), company_ids: [...(s.companies || [])] }); setMode(s.id); }} style={{ padding: '5px 10px', display: 'inline-flex', alignItems: 'center', gap: 5 }}><Pencil size={13} /> Edit</button>
            {canDelete && <button onClick={() => remove(s)} title="Delete" style={{ background: 'none', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer', color: 'hsl(var(--color-red))', display: 'flex', padding: 7 }}><Trash2 size={13} /></button>}
          </div>
        );
      })}
    </div>
  );
}
