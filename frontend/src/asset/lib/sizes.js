// A property's building size and lot size as numbers a total may use (12/27/2026: the register
// said "525,038,004,268,000 rentable square feet"). Two slips were behind it: a size typed with
// words ("145,000 SF, plus 30,689 SF of parking") had every digit run together when it was
// saved, and one that was simply mistyped was added up like the rest. So the size is read from
// the words on file - the first number in them - and one that cannot be right is left out of
// every total and named for someone to fix. Nothing on file is changed here.
import { toNumber, normLabel, acresOf } from './format.js';

export const MAX_SF = 20_000_000;    // the largest building in the world is about 14 million sq ft
export const MAX_ACRES = 1000;       // no single parcel of ours is near it; 3,540 "acres" is a store's square feet

function typed(asset, label) {
  const want = normLabel(label);
  for (const g of asset?.snapshot || []) for (const f of g.fields || []) {
    if (normLabel(f.label) === want && String(f.value ?? '').trim()) return String(f.value).trim();
  }
  return '';
}

/** { sf, raw, suspect } - the building's square feet; `sf` is 0 when it cannot be right. */
export function buildingSize(asset) {
  const words = typed(asset, 'Existing Building SF');
  const raw = words || String(asset?.nrsf ?? '');
  const n = toNumber(words) || toNumber(asset?.nrsf);
  return n > MAX_SF ? { sf: 0, raw, suspect: true } : { sf: n, raw, suspect: false };
}

/** { acres, raw, suspect } - the asset's own lot; `acres` is 0 when it cannot be right. */
export function lotSize(asset) {
  const n = acresOf(asset?.acreage, asset?.acreageUnit);
  return n > MAX_ACRES ? { acres: 0, raw: `${asset.acreage} acres`, suspect: true } : { acres: n, raw: String(asset?.acreage ?? ''), suspect: false };
}

/** The sizes on file that cannot be right: [{ field, raw }]. */
export function badSizes(asset) {
  const out = [];
  const b = buildingSize(asset);
  const l = lotSize(asset);
  if (b.suspect) out.push({ field: 'Existing Building SF', what: 'Building size', raw: `${toNumber(b.raw).toLocaleString('en-US')} sq ft` });
  if (l.suspect) out.push({ field: 'Lot Size (SF / Acres)', what: 'Lot size', raw: l.raw });
  return out;
}
