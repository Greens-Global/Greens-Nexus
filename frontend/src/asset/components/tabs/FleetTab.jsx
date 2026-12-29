// Asset Management > Fleet (Neil, 11/17/2026): every vehicle and piece of heavy equipment in
// one list - status, plate, who has it, the odometer (the highest believable reading on file,
// lib/nextService.currentOdometer), the last service, and the registration and insurance dates
// (red once passed). List or Gallery.
//
// Two lists, not one (12/27/2026): vehicles and equipment keep different facts, and in one table
// more than half of every row was "Not set", "-" or an orange "No date". Each list shows only
// the columns something is on file for, nothing on file is one faint dash, and the line at the
// top says how many dates are missing - its words open them.

import { useMemo, useState } from 'react';
import { List, LayoutGrid } from 'lucide-react';
import { inferAssetKind } from '../../lib/vehicleFields.js';
import { fleetStatusColor, fleetMeter } from '../../lib/fleetCards.js';
import { currentOdometer } from '../../lib/nextService.js';
import { parseStoredDate } from '../../lib/criticalItems.js';
import { isoOf, plural } from '../../lib/datesModel.js';
import { snapMap } from '../../lib/assetMetrics.js';
import { formatDate, daysUntil } from '../../lib/format.js';
import { isFleet } from '../../lib/tabSignals.js';
import { C, Sentence, FirstLine, Toolbar, SearchBox, Segmented, FilterMenu, passesFilters, Table, RowButton, NameCell, LinkButton, Quiet, Faint, td } from './tabParts.jsx';
import { AssetPhoto } from '../shared/AssetPhoto.jsx';

const text = (v) => String(v ?? '').trim();

/** "Ford · Expedition · White" (equipment: make, model, type). */
export function fleetFacts(a) {
  return inferAssetKind(a) === 'equipment'
    ? [a.make, a.model, a.equipType].map(text).filter(Boolean).join(' · ')
    : [a.make, a.model, a.color].map(text).filter(Boolean).join(' · ');
}

/** The newest service date on file (the service log, else the asset's own field), as ISO. */
export function lastServiceOf(a, store) {
  let best = '';
  for (const r of (store && store.vservice) || []) {
    if (r.propertyId !== a.id) continue;
    const iso = isoOf(r.date);
    if (iso && iso > best) best = iso;
  }
  return best || isoOf(a.lastServiceDate);
}

/** A dated fact's state: { state: 'none' | 'suspect' | 'passed' | 'ok', iso, raw }. */
export function dateState(raw) {
  const v = text(raw);
  if (!v) return { state: 'none', raw: '' };
  const p = parseStoredDate(v);
  if (!p) return { state: 'none', raw: v };
  if (p.suspect) return { state: 'suspect', raw: v };
  const days = daysUntil(v);
  return { state: days != null && days < 0 ? 'passed' : 'ok', iso: isoOf(v), raw: v };
}

function DateCell({ s }) {
  if (!s || s.state === 'none') return <Faint />;
  if (s.state === 'suspect') return <span style={{ color: C.live }} title={s.raw}>Check this date</span>;
  return <span style={{ color: s.state === 'passed' ? C.red : C.ink, fontWeight: s.state === 'passed' ? 600 : 400, fontVariantNumeric: 'tabular-nums' }}>{formatDate(s.iso)}</span>;
}

const mono = { fontVariantNumeric: 'tabular-nums' };
const onFile = (s) => !!s && s.state !== 'none';
// One column each: `has` decides whether the list shows it at all, `label` names it on a phone row.
const STATUS = { key: 's', label: 'Status', has: (r) => !!r.status, cell: (r) => (r.status ? <span style={{ color: fleetStatusColor(r.status), fontWeight: 500 }}>{r.status}</span> : <Faint />) };
const ASSIGNED = { key: 'a', label: 'Assigned To', has: (r) => !!r.assigned, cell: (r) => r.assigned || <Faint /> };
const SERVICE = { key: 'l', label: 'Last Service', phone: 'Serviced', has: (r) => !!r.lastService, cell: (r) => (r.lastService ? <span style={mono}>{formatDate(r.lastService)}</span> : <Faint />) };
const INSURANCE = { key: 'i', label: 'Insurance', phone: 'Insurance', has: (r) => onFile(r.ins), cell: (r) => <DateCell s={r.ins} /> };
export const FLEET_LISTS = [
  { kind: 'vehicle', title: 'Vehicles', first: 'Vehicle', cols: [
    STATUS,
    { key: 'p', label: 'Plate', has: (r) => !!r.plate, cell: (r) => r.plate || <Faint /> },
    ASSIGNED,
    { key: 'o', label: 'Odometer', has: (r) => !!r.meter, cell: (r) => (r.meter ? <span style={mono}>{r.meter}</span> : <Faint />) },
    SERVICE,
    { key: 'r', label: 'Registration', phone: 'Registration', has: (r) => onFile(r.reg), cell: (r) => <DateCell s={r.reg} /> },
    INSURANCE,
  ] },
  { kind: 'equipment', title: 'Heavy Equipment', first: 'Equipment', cols: [
    STATUS,
    { key: 'p', label: 'Serial', phone: 'Serial', has: (r) => !!r.plate, cell: (r) => (r.plate ? r.plate.replace(/^Serial /, '') : <Faint />) },
    ASSIGNED,
    { key: 'o', label: 'Hours', has: (r) => !!r.meter, cell: (r) => (r.meter ? <span style={mono}>{r.meter}</span> : <Faint />) },
    SERVICE, INSURANCE,
  ] },
];

/** Everything a fleet row shows, worked out once per render. */
export function fleetRow(a, store) {
  const kind = inferAssetKind(a);
  const snap = snapMap(a);
  const vehicle = kind === 'vehicle';
  return {
    a,
    kind,
    status: text(a.devStage),
    plate: vehicle ? text(a.plate) : (text(a.serialNumber) ? `Serial ${text(a.serialNumber)}` : ''),
    assigned: text(a.manager),
    meter: vehicle ? fleetMeter(a, currentOdometer(a, store || {})) : fleetMeter(a),
    lastService: lastServiceOf(a, store),
    reg: vehicle ? dateState(a.regExpiration || snap['registration expiration']) : null,
    ins: dateState(a.insExpiration || snap['policy expiration']),
  };
}

const needsDate = (r) => (r.reg && r.reg.state !== 'ok' && r.reg.state !== 'passed') || (r.ins.state !== 'ok' && r.ins.state !== 'passed');
const hasPassed = (r) => (r.reg && r.reg.state === 'passed') || r.ins.state === 'passed';

function statusWords(rows) {
  const counts = new Map();
  rows.forEach((r) => { const k = r.status || 'Not set'; counts.set(k, (counts.get(k) || 0) + 1); });
  if (counts.size === 1 && counts.has('In Service')) return rows.length === 1 ? 'in service' : 'every one in service';
  return [...counts.entries()].sort((x, y) => y[1] - x[1]).map(([k, n]) => `${n} ${k === 'Not set' ? 'with no status' : k.toLowerCase()}`).join(', ');
}

function fleetCount(rows) {
  const v = rows.filter((r) => r.kind === 'vehicle').length;
  const e = rows.length - v;
  return [v && plural(v, 'vehicle'), e && plural(e, 'piece of equipment', 'pieces of equipment')].filter(Boolean).join(' and ');
}

export function FleetTab({ actions, store, assets, openAsset, goTab }) {
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState({});
  const [mode, setMode] = useState('list');
  const [review, setReview] = useState(false);

  const rows = useMemo(() => (assets || []).filter((a) => a && !a.deleted && isFleet(a))
    .map((a) => fleetRow(a, store))
    .sort((x, y) => text(x.a.name).localeCompare(text(y.a.name))), [assets, store]);

  const q = query.trim().toLowerCase();
  const get = (k, r) => (k === 'status' ? r.status || 'Not set' : r.kind);
  const shown = rows.filter((r) => passesFilters(r, filters, get)
    && (!review || needsDate(r) || hasPassed(r))
    && (!q || [r.a.name, r.a.plate, r.a.vin, r.a.serialNumber, r.assigned, r.a.make, r.a.model, r.a.color].map(text).join(' ').toLowerCase().includes(q)));

  if (!rows.length) return <FirstLine actions={actions}><Quiet>No vehicles or heavy equipment yet - add one with + New.</Quiet></FirstLine>;

  const missing = rows.filter(needsDate).length;
  const passed = rows.filter(hasPassed).length;
  const noMeter = rows.filter((r) => !r.meter).length;
  const noPlate = rows.filter((r) => r.kind === 'vehicle' && !r.plate).length;
  const vehicles = rows.filter((r) => r.kind === 'vehicle').length;
  const counts = [...new Set(rows.map((r) => r.status || 'Not set'))].map((s) => ({ value: s, label: s, count: rows.filter((r) => (r.status || 'Not set') === s).length }));
  const kinds = [['vehicle', 'Vehicles'], ['equipment', 'Heavy Equipment']].map(([v, l]) => ({ value: v, label: l, count: rows.filter((r) => r.kind === v).length })).filter((o) => o.count);

  const needs = [
    passed > 0 && <span key="p" style={{ color: C.red, fontWeight: 600 }}>{plural(passed, 'has a date that has', 'have a date that has')} passed</span>,
    missing > 0 && <LinkButton key="m" tone="ink" style={{ fontWeight: 400, whiteSpace: 'normal', textAlign: 'left' }} onClick={() => goTab?.('dates', { mode: 'missing' })}>{missing} {missing === 1 ? 'has' : 'have'} no registration or insurance date on file</LinkButton>,
    vehicles > 0 && noMeter === rows.length && noPlate === vehicles && <span key="n">none has an odometer reading or a plate</span>,
    vehicles > 0 && noPlate > 0 && noPlate < vehicles && <span key="pl">{plural(noPlate, 'vehicle has', 'vehicles have')} no plate</span>,
    (passed > 0 || missing > 0) && <LinkButton key="r" onClick={() => setReview((v) => !v)}>{review ? 'Show All' : 'Review'}</LinkButton>,
  ];

  return (
    <div data-tab="fleet">
      <FirstLine actions={actions}><Sentence parts={[`${fleetCount(rows)} - ${statusWords(rows)}`]} /></FirstLine>
      <Sentence size={13} parts={needs} style={{ fontWeight: 400, marginTop: 4 }} />
      <Toolbar right={<Segmented label="View" value={mode} onChange={setMode}
        options={[{ key: 'list', label: 'List', icon: <List size={14} /> }, { key: 'gallery', label: 'Gallery', icon: <LayoutGrid size={14} /> }]} />}>
        <SearchBox value={query} onChange={setQuery} placeholder="Search plate, VIN, driver" />
        <FilterMenu groups={[{ key: 'status', title: 'Status', options: counts }, { key: 'kind', title: 'Kind', options: kinds.length > 1 ? kinds : [] }]} value={filters} onChange={setFilters} />
      </Toolbar>

      {!shown.length ? <Quiet>No vehicles match.</Quiet> : mode === 'gallery' ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '24px 20px', marginTop: 12 }}>
          {shown.map((r) => (
            <button key={r.a.id} type="button" onClick={() => openAsset?.(r.a.id)}
              style={{ border: 'none', background: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit', color: C.ink }}>
              <AssetPhoto asset={r.a} contain size={34} className="am-tile-photo" />
              <span style={{ display: 'block', fontSize: 15, fontWeight: 600, marginTop: 10 }}>{r.a.name || 'Unnamed'}</span>
              <span style={{ display: 'block', fontSize: 12, color: C.muted, marginTop: 2 }}>{[fleetFacts(r.a), r.plate].filter(Boolean).join(' · ') || 'No details on file'}</span>
              <span style={{ display: 'block', fontSize: 12, marginTop: 4, color: r.status ? fleetStatusColor(r.status) : C.faint, fontWeight: 500 }}>
                {r.status || 'No status'}{r.assigned ? <span style={{ color: C.muted, fontWeight: 400 }}>{` · ${r.assigned}`}</span> : null}
              </span>
            </button>
          ))}
        </div>
      ) : (
        FLEET_LISTS.map((list) => {
          const own = shown.filter((r) => r.kind === list.kind);
          if (!own.length) return null;
          const cols = list.cols.filter((c) => own.some(c.has));
          return (
            <section key={list.kind} aria-label={list.title} style={{ marginTop: 22 }}>
              <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>{list.title} <span style={{ fontSize: 13, fontWeight: 400, color: C.muted }}>{own.length}</span></h3>
              <Table label={list.title} head={[{ key: 'v', label: list.first, style: { width: '30%' } }, ...cols.map((c) => ({ key: c.key, label: c.label }))]} minWidth={760}>
                <tbody>
                  {own.map((r) => (
                    <RowButton key={r.a.id} label={r.a.name} onOpen={() => openAsset?.(r.a.id)}>
                      <td style={td}><NameCell asset={r.a} contain name={r.a.name || 'Unnamed'} sub={fleetFacts(r.a)} /></td>
                      {cols.map((c) => <td key={c.key} data-say={c.phone} style={td}>{c.cell(r)}</td>)}
                    </RowButton>
                  ))}
                </tbody>
              </Table>
            </section>
          );
        })
      )}
    </div>
  );
}

export default FleetTab;
