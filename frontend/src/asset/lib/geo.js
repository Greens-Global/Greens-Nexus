// Map helpers for the portfolio map and the per-asset map card.
//
// Geocoding moved to the server on Oct 21 2026 (backend/asset_geocode.py):
// each asset's address is looked up once there and the point lives on the
// asset as `geo: { lat, lng, for }`. The browser no longer calls Nominatim -
// it was a policy violation and sent the portfolio's addresses from every
// viewer's machine. What is left here is pure: a point from a pasted Google
// Maps link, and the one rule for where an asset's pin comes from.
//
// Since 12/02/2026 the Google Maps link is the main way an asset is placed
// (Neil): the server reads the link with the same reader HR Work Sites and
// Construction use and writes `geo: { lat, lng, source: 'link', link }`.

import { snapMap } from './format.js';

/** The asset's Google Maps link: `mapUrl`, else an older snapshot's "Google Maps Link" row. */
export function linkOf(asset) {
  return String(asset?.mapUrl || snapMap(asset || {})['google maps link'] || '').trim();
}

const isPoint = (g) => !!g && typeof g.lat === 'number' && typeof g.lng === 'number';

/**
 * Where an asset's pin comes from, `[lat, lng]` or null:
 *   1. the server's reading of the asset's Google Maps link (the exact place),
 *   2. a coordinate read here from the link (a link saved this minute, before the server's
 *      reading came back - the same order the server reads it in),
 *   3. the point the server looked up from the address.
 */
export function pinFor(asset) {
  const link = linkOf(asset);
  const geo = asset?.geo;
  if (link && isPoint(geo) && geo.source === 'link' && geo.link === link) return [geo.lat, geo.lng];
  const linked = coordFromUrl(link);
  if (linked) return linked;
  if (isPoint(geo) && geo.source !== 'link') return [geo.lat, geo.lng];
  return null;
}

/** The asset's Google Maps link could not be read (the server's note); the address placed it. */
export function linkUnreadable(asset) {
  const link = linkOf(asset);
  return !!link && asset?.geo?.badLink === link;
}

/** Does the asset have anything the server could place (a street or a city)? */
export function hasAddress(asset) {
  return !!(asset?.address || asset?.city);
}

const NUM = String.raw`-?\d{1,3}(?:\.\d+)?`;
const valid = (lat, lng) => (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90
  && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0) ? [lat, lng] : null);

/**
 * `[lat, lng]` out of a Google Maps link or a pasted pair of coordinates, without the network,
 * in the order backend/maps_link.py reads them: the PLACE's own pin (`!3d<lat>!4d<lng>`), then
 * a dropped pin (`?q=`, `/place/<lat>,<lng>`), and only then where the map view was centered
 * (`@lat,lng`, `?ll=`) - which can sit hundreds of feet off the building. A short share link
 * (maps.app.goo.gl) carries no point until the server opens it: null.
 */
export function coordFromUrl(url) {
  if (!url) return null;
  let s = String(url).trim();
  try { s = decodeURIComponent(s); } catch { /* keep it as typed */ }

  const pair = s.match(new RegExp(String.raw`^\(?\s*(${NUM})\s*[,;\s]\s*(${NUM})\s*\)?$`));
  if (pair) return valid(+pair[1], +pair[2]);

  const places = [...s.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)].reverse();
  for (const m of places) {
    const v = valid(+m[1], +m[2]);
    if (v) return v;
  }

  const pin = s.match(new RegExp(String.raw`[?&](?:q|query|destination|daddr)=\+?(${NUM})\s*,\s*\+?(${NUM})`))
    || s.match(new RegExp(String.raw`/(?:place|search|dir)/\+?(${NUM}),\s*\+?(${NUM})`));
  if (pin) return valid(+pin[1], +pin[2]);

  const view = s.match(new RegExp(String.raw`[?&](?:ll|center|sll)=(${NUM}),(${NUM})`))
    || s.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (view) return valid(+view[1], +view[2]);

  return null;
}
