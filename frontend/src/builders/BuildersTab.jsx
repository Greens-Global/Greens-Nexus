// What's New > Builders (Neil, 12/16/2026): who built Nexus - Administrators
// only. The figures come from the server (GET /whats-new/builders), counted
// from git by the API deploy on the commit it shipped; nothing is worked out
// here but words and shares.
//
// The 11/17 look: one sentence for the headline, a register with hairlines,
// a share as a word with one thin bar (a chart mark, not an accent), the last
// 12 weeks as small columns, sections as titles over hairlines - no tiles,
// no pills, no medals.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { NX, FONT, btn } from '../tasks/theme';
import { Avatar, useIsMobile } from '../tasks/components';
import { LoadingState } from '../components/AsyncState';
import { NAV } from '../components/Sidebar';
import { EXTRA_MODULES, FOUNDATION, SHELL } from '../nexusMap/about';
import { formatDate, formatDateTime } from '../lib/datetime';

export const PERIODS = [
  { key: 'all', label: 'All Time' },
  { key: 'd90', label: 'Last 90 Days' },
  { key: 'd30', label: 'Last 30 Days' },
];
const num = (n) => Number(n || 0).toLocaleString('en-US');
const pct = (part, whole) => (whole ? Math.round((1000 * part) / whole) / 10 : 0);
const pctWords = (p) => `${p >= 10 ? Math.round(p) : p}%`;
const firstName = (row) => String(row.name || '').split(/[\s,]/)[0] || row.name;

export function moduleLabel(key) {
  if (key === SHELL) return FOUNDATION.find((f) => f.key === SHELL)?.label || 'Across Nexus';
  return NAV.find((n) => n && n.view === key)?.label || EXTRA_MODULES[key]?.label || key;
}

// The headline: what Nexus is today and whose it is, one sentence.
export function headline(stats) {
  const total = stats?.totals?.today || 0;
  const named = (stats?.people || []).filter((p) => !p.unmatched && p.today > 0);
  const shares = named.map((p) => `${firstName(p)} ${pctWords(pct(p.today, total))}`);
  return { total, shares };
}

// What changed in the picked period, one quiet sentence.
export function periodLine(stats, period) {
  const rows = (stats?.people || []).map((p) => p[period] || {});
  const added = rows.reduce((s, r) => s + (r.added || 0), 0);
  const commits = rows.reduce((s, r) => s + (r.commits || 0), 0);
  const prs = rows.reduce((s, r) => s + (r.prs || 0), 0);
  const claude = rows.reduce((s, r) => s + (r.claudeAdded || 0), 0);
  const label = PERIODS.find((p) => p.key === period)?.label || '';
  return `${label}: ${num(added)} lines added in ${num(commits)} commits and ${num(prs)} pull requests - ${pctWords(pct(claude, added))} of those lines written with Claude.`;
}

function Weeks({ weeks = [], max }) {
  const h = 22;
  return (
    <svg width={weeks.length * 6} height={h} role="img" aria-label={`Lines added each of the last ${weeks.length} weeks`} style={{ display: 'block' }}>
      {weeks.map((v, i) => {
        const bh = max ? Math.max(v ? 1.5 : 0, (h * v) / max) : 0;
        return <rect key={i} x={i * 6} y={h - bh} width={4} height={bh} rx={1} fill={NX.primary} opacity={i === weeks.length - 1 ? 1 : 0.55} />;
      })}
    </svg>
  );
}

function ShareBar({ value }) {
  return (
    <div aria-hidden style={{ height: 4, borderRadius: 2, background: NX.border2, width: 120, overflow: 'hidden' }}>
      <div style={{ width: `${Math.min(100, value)}%`, height: '100%', background: NX.primary }} />
    </div>
  );
}

const th = { textAlign: 'right', fontSize: 12, fontWeight: 600, color: NX.dim, padding: '8px 10px', whiteSpace: 'nowrap', borderBottom: `1px solid ${NX.border}` };
const td = { textAlign: 'right', fontSize: 13, color: NX.ink, padding: '12px 10px', whiteSpace: 'nowrap', borderBottom: `1px solid ${NX.border2}`, fontVariantNumeric: 'tabular-nums' };

export default function BuildersTab({ actions = null }) {
  const isMobile = useIsMobile();
  const [stats, setStats] = useState(null);
  const [error, setError] = useState('');
  const [period, setPeriod] = useState('all');
  const [howOpen, setHowOpen] = useState(false);
  useEffect(() => {
    let live = true;
    api.whatsNewBuilders().then((r) => { if (live) setStats(r || { available: false }); })
      .catch((e) => { if (live) setError(e?.message || 'Could not load Builders.'); });
    return () => { live = false; };
  }, []);

  // Work Claude wrote that matched no pull request is a row only when it is
  // big enough to matter (a thousand lines); How This Is Counted says why.
  const everyone = useMemo(() => (stats?.people || []).filter((p) => (p.today > 0 || (p.all?.commits || 0) > 0) && (!p.unmatched || p.today >= 1000)), [stats]);
  // All Time ranks by the code in Nexus today; a window ranks by what was
  // added in it.
  const people = useMemo(() => (period === 'all' ? everyone
    : [...everyone].sort((a, b) => (b[period]?.added || 0) - (a[period]?.added || 0))), [everyone, period]);
  const weekMax = useMemo(() => Math.max(1, ...people.map((p) => Math.max(...(p.weeks || [0])))), [people]);
  if (error) return <div style={{ padding: 24, fontSize: 13, color: NX.redInk }}>{error}</div>;
  if (!stats) return <LoadingState label="Loading Builders" minHeight={320} />;
  if (!stats.available) {
    return (
      <div style={{ padding: isMobile ? 16 : '16px 24px', fontFamily: FONT }}>
        <div style={{ display: 'flex', alignItems: 'center', minHeight: 36 }}>{actions}</div>
        <p style={{ fontSize: 14, color: NX.dim }}>The counts are made when the server is deployed, and this server was deployed without them. They will be here after the next deploy.</p>
      </div>
    );
  }
  const { total } = headline(stats);
  const builders = everyone.filter((p) => !p.unmatched).length;
  const totalAdded = people.reduce((s, p) => s + (p[period]?.added || 0), 0);
  const modules = (stats.modules || []).slice(0, 14);
  const named = new Map(people.map((p) => [p.login, p]));

  return (
    <div data-builders style={{ padding: isMobile ? '14px 12px' : '14px 24px 32px', fontFamily: FONT, color: NX.ink }}>
      {/* The first line: the headline, the period and the module's buttons. */}
      <div data-builders-first-line style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 14, rowGap: 8, minHeight: 36 }}>
        <span style={{ fontSize: 14 }}>
          <b style={{ fontWeight: 700 }}>Nexus is {num(total)} lines of code today</b>
          <span style={{ color: NX.dim }}>, built by {builders} people since {formatDate(stats.since)}</span>
        </span>
        <div role="radiogroup" aria-label="Period" style={{ display: 'inline-flex', gap: 2, marginLeft: isMobile ? 0 : 'auto' }}>
          {PERIODS.map((p) => (
            <button key={p.key} type="button" role="radio" aria-checked={period === p.key} onClick={() => setPeriod(p.key)}
              style={{ ...btn('ghost'), fontWeight: 600, color: period === p.key ? NX.ink : NX.dim, background: period === p.key ? NX.hover : 'transparent' }}>{p.label}</button>
          ))}
        </div>
        {actions}
      </div>
      <p style={{ margin: '6px 0 0', fontSize: 13, color: NX.dim, lineHeight: 1.5 }}>
        {periodLine(stats, period)}
      </p>
      <p style={{ margin: '2px 0 18px', fontSize: 12, color: NX.faint, lineHeight: 1.5 }}>
        {period === 'all' ? 'Ranked by the code in Nexus today' : `Ranked by lines added in the ${PERIODS.find((x) => x.key === period)?.label.toLowerCase()}`}. Counted from the code on the server at {String(stats.sha || '').slice(0, 7)}, {formatDateTime(stats.builtAt)}.{' '}
        <button type="button" onClick={() => setHowOpen((v) => !v)} aria-expanded={howOpen}
          style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', color: NX.blueInk, cursor: 'pointer' }}>How This Is Counted</button>
      </p>
      {howOpen && (
        <div data-builders-how style={{ margin: '-8px 0 18px', maxWidth: 820, fontSize: 13, color: NX.dim, lineHeight: 1.6, borderTop: `1px solid ${NX.border}`, borderBottom: `1px solid ${NX.border}`, padding: '10px 0' }}>
          <div><b style={{ color: NX.ink }}>Code in Nexus Today</b> is who wrote each line still in Nexus, so work that was later rewritten does not count twice.</div>
          <div><b style={{ color: NX.ink }}>Lines Added, Commits</b> count everything written in the period, including what was later replaced.</div>
          <div><b style={{ color: NX.ink }}>Pull Requests</b> are the ones merged into a working branch, not the releases into production.</div>
          <div><b style={{ color: NX.ink }}>Written With Claude</b> is work Claude Code committed under its own name, credited to the person whose pull request it shipped in. Work a person wrote with Claude under their own name counts as theirs.</div>
          <div>Work Claude committed in a pull request nobody could be matched to is shown on its own row once it passes a thousand lines.</div>
          <div>Lock files, generated files, the bundled PDF engine and pictures are left out. Lines measure volume, not difficulty.</div>
        </div>
      )}

      <h2 style={{ margin: '0 0 6px', fontSize: 15, fontWeight: 700 }}>The Team</h2>
      <div style={{ overflowX: 'auto' }}>
        <table data-builders-table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 900 }}>
          <thead>
            <tr>
              <th style={{ ...th, textAlign: 'left', width: 28 }}>#</th>
              <th style={{ ...th, textAlign: 'left' }}>Person</th>
              <th style={{ ...th, textAlign: 'left' }}>Code in Nexus Today</th>
              <th style={th}>Lines Added</th>
              <th style={th}>Commits</th>
              <th style={th}>Pull Requests</th>
              <th style={th}>Written With Claude</th>
              <th style={{ ...th, textAlign: 'left', paddingRight: 0 }}>Last 12 Weeks</th>
            </tr>
          </thead>
          <tbody>
            {people.map((p) => {
              const r = p[period] || {};
              const share = pct(p.today, total);
              return (
                <tr key={p.login} data-builder={p.login}>
                  <td style={{ ...td, textAlign: 'left', color: NX.faint }}>{p.unmatched ? '' : people.filter((x) => !x.unmatched).indexOf(p) + 1}</td>
                  <td style={{ ...td, textAlign: 'left' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                      {!p.unmatched && <Avatar email={p.email} name={p.name} size={28} />}
                      <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                        <span style={{ fontWeight: 600, color: p.unmatched ? NX.dim : NX.ink }}>{p.name}</span>
                        {/* Across Nexus is everyone's ground - the modules say more. */}
                        {(p.modules || []).some(([k]) => k !== SHELL) && (
                          <span style={{ fontSize: 12, color: NX.faint }}>Most in {(p.modules || []).filter(([k]) => k !== SHELL).slice(0, 3).map(([k]) => moduleLabel(k)).join(', ')}</span>
                        )}
                      </span>
                    </span>
                  </td>
                  <td style={{ ...td, textAlign: 'left' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ fontWeight: 700, minWidth: 44 }}>{pctWords(share)}</span>
                      <ShareBar value={share} />
                      <span style={{ color: NX.dim }}>{num(p.today)} lines</span>
                    </div>
                  </td>
                  <td style={td}>{num(r.added)}<span style={{ color: NX.faint }}>{totalAdded ? ` - ${pctWords(pct(r.added, totalAdded))}` : ''}</span></td>
                  <td style={td}>{num(r.commits)}</td>
                  <td style={td}>{num(r.prs)}</td>
                  <td style={{ ...td, color: NX.dim }}>{r.added ? pctWords(pct(r.claudeAdded, r.added)) : '-'}</td>
                  <td style={{ ...td, textAlign: 'left' }}><Weeks weeks={p.weeks} max={weekMax} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <h2 style={{ margin: '28px 0 2px', fontSize: 15, fontWeight: 700 }}>Who Built Each Module</h2>
      <p style={{ margin: '0 0 6px', fontSize: 13, color: NX.dim }}>The code in each module today, and whose it is - the first name is who knows it best.</p>
      <div data-builders-modules>
        {modules.map((m) => (
          <div key={m.key} style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '220px 120px 1fr', gap: isMobile ? 2 : 12, alignItems: 'baseline', padding: '9px 0', borderBottom: `1px solid ${NX.border2}`, fontSize: 13 }}>
            <span style={{ fontWeight: 600 }}>{moduleLabel(m.key)}</span>
            <span style={{ color: NX.dim, fontVariantNumeric: 'tabular-nums' }}>{num(m.lines)} lines</span>
            <span style={{ color: NX.dim }}>
              {m.people.filter(([, n]) => pct(n, m.lines) >= 1).slice(0, 4).map(([login, n], j) => {
                const who = named.get(login);
                const name = who ? (who.unmatched ? 'Claude, Not Matched' : firstName(who)) : login;
                return <span key={login}>{j ? ', ' : ''}<span style={j === 0 ? { color: NX.ink, fontWeight: 600 } : undefined}>{name} {pctWords(pct(n, m.lines))}</span></span>;
              })}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
