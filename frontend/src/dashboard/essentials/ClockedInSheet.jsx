// Who is on the clock right now (Neil, 12/16/2026: "it takes us to a page
// that doesn't show all the people clocked in. It should filter the list by
// all people who are clocked in now or present the data in a meaningful
// manner"). The Dashboard's two Clocked In Now entries - Home's Team Pulse
// row and the Team Clocked-In tile - open THIS in place: a sheet from the
// right on a computer, the full screen on a phone (the shared Modal).
//
// One read, api.getMyTeamToday() - the My Team tile's own (routers/my_team.py),
// and the rule the count on the tile now comes from too, so the number that
// was tapped is the number of rows here. People on the clock are grouped by
// the work site they clocked in at; the rest of the team is one switch away
// (Late, On Leave, Out - the My Team tile's own words). A row opens the
// person, as it does on that tile.
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';

import { api } from '../../api';
import { formatTime } from '../../lib/datetime';
import { FS } from '../../lib/typeScale';
import { openPersonProfile } from '../../lib/personNav';
import { pollWhileVisible } from '../../lib/pollWhileVisible';
import { LoadingState, ErrorBanner } from '../../components/AsyncState';
import { Modal, Avatar } from '../../tasks/components.jsx';
import { NX } from '../../tasks/theme';
import { bucketMeta, TILES, REFRESH_MS } from './MyTeam.jsx';

export const NO_SITE = 'No Site Recorded';

const plural = (n, one, many) => (n === 1 ? one : many);

/** The people on the clock, cut by where they clocked in: the site with the
 *  most people first, then by name; people with no site last. */
export function bySite(people) {
  const groups = new Map();
  for (const p of people || []) {
    const key = (p.site || '').trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups.entries()]
    .map(([site, rows]) => ({ site, rows }))
    .sort((a, b) => (!a.site) - (!b.site) || b.rows.length - a.rows.length || a.site.localeCompare(b.site));
}

/** The sheet's first line, in words. */
export function clockSentence(counts, scheduled) {
  const c = counts || {};
  const inNow = c.in || 0;
  const team = inNow + (c.out || 0) + (c.onLeave || 0) + (c.late || 0);
  if (!team) return 'No one reports to you in People yet.';
  const rest = [];
  if (scheduled && c.late) rest.push(`${c.late} late`);
  if (c.onLeave) rest.push(`${c.onLeave} on leave`);
  if (c.out) rest.push(`${c.out} not clocked in`);
  const lead = inNow
    ? `${inNow} of your ${team} ${plural(team, 'person', 'people')} ${plural(inNow, 'is', 'are')} on the clock`
    : `None of your ${team} ${plural(team, 'person is', 'people are')} on the clock`;
  return `${lead}${rest.length ? ` - ${rest.join(', ')}` : ''}.`;
}

// The Tasks module's segmented switch: a track, the picked one raised.
function Seg({ value, onChange, options }) {
  return (
    <span role="radiogroup" aria-label="Show" style={{ display: 'inline-flex', alignItems: 'center', gap: 2, padding: 2, borderRadius: 9, maxWidth: '100%', background: 'color-mix(in srgb, var(--nx-ink) 8%, transparent)' }}>
      {options.map((o) => {
        const on = value === o.key;
        return (
          <button key={o.key} type="button" role="radio" aria-checked={on} aria-label={`${o.label}: ${o.count}`} onClick={() => onChange(o.key)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 36, padding: '0 12px', border: 'none', borderRadius: 7, cursor: 'pointer', fontFamily: 'inherit',
              fontSize: FS.body, fontWeight: 600, whiteSpace: 'nowrap', background: on ? NX.surface : 'transparent', color: on ? NX.ink : NX.dim,
              boxShadow: on ? '0 1px 2px rgba(0,0,0,0.10)' : 'none' }}>
            <span style={{ fontVariantNumeric: 'tabular-nums', color: o.alert ? 'hsl(var(--color-red))' : 'inherit' }}>{o.count}</span>
            {o.label}
          </button>
        );
      })}
    </span>
  );
}

function PersonRow({ p, kind, onOpen }) {
  const since = kind === 'in' ? (p.since ? `Since ${formatTime(p.since)}` : 'Clocked in') : bucketMeta(kind, p);
  return (
    <button type="button" className="dash-link-row" onClick={() => onOpen(p.email)} data-testid="clock-row"
      style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', minHeight: 56, padding: '8px 4px', border: 'none', borderBottom: `1px solid ${NX.border2}`,
        background: 'none', cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', color: NX.ink, boxSizing: 'border-box' }}>
      <Avatar email={p.email} name={p.name} size={34} card={false} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: FS.read, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name || p.email}</span>
        {p.title && <span style={{ display: 'block', fontSize: FS.label, color: NX.dim, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.title}</span>}
      </span>
      <span style={{ flexShrink: 0, textAlign: 'right', fontSize: FS.body, color: kind === 'late' ? 'hsl(var(--color-red))' : NX.dim, fontVariantNumeric: 'tabular-nums' }}>
        <span style={{ display: 'block' }}>{since}</span>
        {kind === 'in' && p.onBreak && <span style={{ display: 'block', fontWeight: 600, color: NX.ink }}>On Break</span>}
      </span>
    </button>
  );
}

const groupHead = { display: 'flex', alignItems: 'baseline', gap: 8, padding: '18px 4px 6px', borderBottom: `1px solid ${NX.border}` };

export default function ClockedInSheet({ onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [show, setShow] = useState('in');
  const alive = useRef(true);

  const load = useCallback(() => {
    api.getMyTeamToday()
      .then((r) => { if (alive.current) { setData(r || null); setError(''); } })
      .catch((e) => { if (alive.current) setError(e?.message || "Couldn't load who is on the clock."); });
  }, []);
  useEffect(() => {
    alive.current = true;
    load();
    const stop = pollWhileVisible(load, REFRESH_MS);
    return () => { alive.current = false; stop(); };
  }, [load]);

  const counts = data?.counts;
  const options = TILES
    .filter((t) => t.key === 'in' || (counts?.[t.key] || 0) > 0)
    .filter((t) => t.key !== 'late' || data?.scheduleAvailable)
    .map((t) => ({ key: t.key, label: t.key === 'in' ? 'Clocked In' : t.label, count: counts?.[t.key] || 0, alert: t.key === 'late' }));
  const kind = options.some((o) => o.key === show) ? show : 'in';
  const rows = data?.[kind] || [];
  const groups = useMemo(() => (kind === 'in' ? bySite(rows) : []), [kind, rows]);
  const sited = groups.some((g) => g.site);
  const open = (email) => { onClose(); openPersonProfile(email); };

  return (
    <Modal title="Clocked In Now" onClose={onClose} width={560}>
      <div data-testid="clocked-in-sheet" style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
        {!data && !error && <LoadingState label="Loading who is on the clock" />}
        {!data && error && <ErrorBanner message={error} onRetry={load} />}
        {data && (
          <>
            <p style={{ margin: '2px 4px 12px', fontSize: FS.read, color: NX.ink, lineHeight: 1.45, flexShrink: 0 }}>
              {clockSentence(counts, data.scheduleAvailable)}
              {data.at && <span style={{ color: NX.dim }}> As of {formatTime(data.at)}.</span>}
            </p>
            {error && <ErrorBanner message="Couldn't refresh - this is the last list that loaded." onRetry={load} />}
            {options.length > 1 && <div style={{ padding: '0 4px 4px', overflowX: 'auto', flexShrink: 0 }}><Seg value={kind} onChange={setShow} options={options} /></div>}
            {/* The sentence and the switch stay put; the names scroll. */}
            <div className="nx-fill" style={{ minHeight: 0, overflowY: 'auto' }}>
              {rows.length === 0 && (
                <p style={{ margin: '18px 4px', fontSize: FS.body, color: NX.dim }}>
                  {kind === 'in' ? 'No one on your team is on the clock right now.' : 'No one here right now.'}
                </p>
              )}
              {kind === 'in' && groups.map((g) => (
                <section key={g.site || '-'} aria-label={g.site || NO_SITE}>
                  {/* One group with no site at all is just the list - no heading. */}
                  {(sited || groups.length > 1) && (
                    <div style={groupHead}>
                      <span style={{ fontSize: FS.title, fontWeight: 700, color: NX.ink }}>{g.site || NO_SITE}</span>
                      <span style={{ fontSize: FS.body, color: NX.dim, fontVariantNumeric: 'tabular-nums' }}>{g.rows.length}</span>
                    </div>
                  )}
                  {g.rows.map((p) => <PersonRow key={p.email} p={p} kind="in" onOpen={open} />)}
                </section>
              ))}
              {kind !== 'in' && rows.map((p) => <PersonRow key={p.email} p={p} kind={kind} onOpen={open} />)}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
