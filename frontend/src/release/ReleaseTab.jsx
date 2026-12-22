// What's New > Release (Neil, 12/21/2026): what is on dev and not in
// production, and whether it is ready. Super Administrators only (the server
// answers 403 to anyone else).
//
// It only reads. The release is a pull request merged by a person on GitHub -
// never add a merge or a "sync to production" here (backend/release_readiness.py
// says why). A part GitHub would not answer is said, and never reads as ready.
import { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { api } from '../api';
import { NX, FONT, btn } from '../tasks/theme';
import { useIsMobile } from '../tasks/components';
import { LoadingState, ErrorBanner } from '../components/AsyncState';
import { formatDateTime } from '../lib/datetime';
import { pollWhileVisible } from '../lib/pollWhileVisible';

const PART_WORDS = {
  waiting: 'what is waiting', onlyMain: 'fixes made straight in production', checks: 'the automatic checks',
  tables: 'the database tables', pull: 'the open release', lastRelease: 'the last release',
};
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The page in one line: { text, tone: 'good' | 'bad' | '' , rest }.
export function verdict(r) {
  const total = r.waiting?.total;
  const waiting = total == null ? '' : `${count(total, 'update')} waiting for production`;
  if (r.ready) return { text: 'Ready for Production', tone: 'good', rest: `${waiting}, and every check passed.` };
  const why = [];
  if (r.checks?.failed.length) why.push(`${count(r.checks.failed.length, 'check')} failed`);
  if (r.onlyMain?.length) why.push(`${count(r.onlyMain.length, 'production fix', 'production fixes')} not on dev yet`);
  if (r.checks?.running.length) why.push(`${count(r.checks.running.length, 'check')} still running`);
  if (r.checks && !r.checks.passed.length && !r.checks.failed.length && !r.checks.running.length) why.push('no checks have run');
  if (r.unread?.length) why.push(`GitHub did not answer for ${r.unread.map((k) => PART_WORDS[k] || k).join(', ')}`);
  if (total === 0) {
    return { text: 'Production Is Up to Date', tone: '', rest: `Nothing on dev is waiting.${why.length ? ` On dev: ${why.join(', ')}.` : ''}` };
  }
  return { text: 'Not Ready Yet', tone: 'bad', rest: `${[why.join(', '), waiting].filter(Boolean).join('. ')}.` };
}

const link = { color: NX.blueInk, textDecoration: 'none' };
const Out = ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer" style={link}>{children}</a>;

function Row({ label, children }) {
  const isMobile = useIsMobile();
  return (
    <div style={{ display: isMobile ? 'block' : 'flex', gap: 16, padding: '12px 0', borderBottom: `1px solid ${NX.border2}`, fontSize: 13, lineHeight: 1.55 }}>
      <div style={{ width: 230, flexShrink: 0, fontWeight: 600 }}>{label}</div>
      <div style={{ minWidth: 0, color: NX.dim }}>{children}</div>
    </div>
  );
}
const Unread = () => <span style={{ color: NX.redInk }}>GitHub did not answer, so this could not be checked.</span>;
const H = { margin: '26px 0 4px', fontSize: 15, fontWeight: 700, paddingBottom: 8, borderBottom: `1px solid ${NX.border}` };

export default function ReleaseTab({ actions = null }) {
  const isMobile = useIsMobile();
  const [r, setR] = useState(null);
  const [error, setError] = useState('');
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    const ask = () => api.whatsNewRelease().then((a) => { if (live) { setR(a); setError(''); } })
      .catch((e) => { if (live) setError(e?.message || "Couldn't load Release."); });
    ask();
    const stop = pollWhileVisible(ask, 2 * 60 * 1000);
    return () => { live = false; stop(); };
  }, [tries]);

  const page = { padding: isMobile ? '14px 12px' : '14px 24px 32px', fontFamily: FONT, color: NX.ink };
  if (error) return <div style={page}><ErrorBanner message={error} onRetry={() => { setError(''); setTries((n) => n + 1); }} /></div>;
  if (!r) return <LoadingState label="Loading Release" minHeight={320} />;
  if (!r.enabled) {
    return (
      <div style={page}>
        <div style={{ display: 'flex', minHeight: 36 }}>{actions}</div>
        <p style={{ fontSize: 14, color: NX.dim }}>This server is not connected to GitHub, so it cannot tell what is waiting for production.</p>
      </div>
    );
  }
  const v = verdict(r);
  const tone = { good: NX.primaryInk, bad: NX.redInk }[v.tone] || NX.ink;
  const rows = r.waiting?.rows || [];
  return (
    <div data-release style={page}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 14, rowGap: 8, minHeight: 36 }}>
        <span data-release-verdict style={{ fontSize: 14, minWidth: 0 }}>
          <b style={{ fontWeight: 700, color: tone }}>{v.text}</b><span style={{ color: NX.dim }}> - {v.rest}</span>
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
          {(r.waiting?.total !== 0 || r.pull) && (
            <a href={r.github} target="_blank" rel="noopener noreferrer" style={{ ...btn('outline'), textDecoration: 'none' }}>
              {r.pull ? `Open Release #${r.pull.number} on GitHub` : 'Start the Release on GitHub'}<ExternalLink size={14} aria-hidden="true" />
            </a>
          )}
          {actions}
        </span>
      </div>
      <p style={{ margin: '6px 0 0', fontSize: 13, color: NX.dim, lineHeight: 1.5 }}>
        {r.lastRelease && <>Production last changed {formatDateTime(r.lastRelease)}. </>}
        Nexus only reads this. A person merges the release on GitHub, where the record is kept.
      </p>

      <h2 style={H}>Before You Release</h2>
      <Row label="Automatic Checks on Dev">
        {!r.checks ? <Unread /> : (<>
          {r.checks.failed.length > 0 && <div style={{ color: NX.redInk }}>Failed: {r.checks.failed.map((c, i) => <span key={c.name}>{i > 0 && ', '}<Out href={c.url}>{c.name}</Out></span>)}</div>}
          {r.checks.running.length > 0 && <div>Still running: {r.checks.running.map((c) => c.name).join(', ')}</div>}
          <div>{r.checks.passed.length ? `${count(r.checks.passed.length, 'check')} passed.` : 'No check has passed on this version.'}</div>
        </>)}
      </Row>
      <Row label="Production Fixes Not on Dev">
        {!r.onlyMain ? <Unread /> : !r.onlyMain.length ? 'None. Dev has every fix that is in production.' : (<>
          <div style={{ color: NX.redInk }}>Bring these into dev first, so the release does not undo them.</div>
          {r.onlyMain.map((f, i) => <div key={f.number || i}>{f.title}{f.number ? ` #${f.number}` : ''}</div>)}
        </>)}
      </Row>
      <Row label="New Database Tables">
        {!r.tables ? <Unread /> : !r.tables.length ? 'None.' : (<>
          <div style={{ color: NX.ink, overflowWrap: 'anywhere' }}>{r.tables.join(', ')}</div>
          <div>The server makes them and closes them to the public when it starts. Run the Supabase security check after the release to confirm it.</div>
        </>)}
      </Row>

      <h2 style={H}>Waiting for Production</h2>
      {!r.waiting ? <div style={{ padding: '12px 0', fontSize: 13 }}><Unread /></div>
        : !rows.length ? <p style={{ fontSize: 13, color: NX.dim }}>Nothing. Everything on dev is in production.</p>
          : rows.map((p, i) => (
            <div key={p.number || p.url || i} style={{ padding: '10px 0', borderBottom: `1px solid ${NX.border2}` }}>
              <div style={{ fontSize: 14, fontWeight: 500, lineHeight: 1.4 }}>{p.title}</div>
              <div style={{ marginTop: 2, fontSize: 12, color: NX.dim }}>
                {[p.author, p.mergedAt ? formatDateTime(p.mergedAt) : ''].filter(Boolean).join(' · ')}{' · '}
                <Out href={p.url}>{p.number ? `#${p.number}` : 'On GitHub'}</Out>
              </div>
            </div>
          ))}
      {r.waiting && r.waiting.total > rows.length && rows.length > 0 && (
        <p style={{ fontSize: 13, color: NX.dim }}>The newest {rows.length} of {r.waiting.total}. The rest are on GitHub.</p>
      )}
    </div>
  );
}
