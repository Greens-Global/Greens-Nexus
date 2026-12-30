// Settings -> Tools (Sep 26): the things an admin DOES, next to the things
// they configure - the Microsoft 365 directory sync (Act As moved to the
// profile menu's Tools section, Oct 25 2026 - components/ToolsMenu.jsx). This replaced
// the header's wrench menu (Pranshu: the extra header icon earned nothing a
// Settings tab doesn't do better); the troubleshooting card went too.
//
// Each card is gated the same way its backend route is, and hidden (not
// disabled) when the person can't use it:
//   - Microsoft 365 sync: require_hr_write + _require_unrestricted in
//     routers/hr.py, i.e. Administrator+ or a People Editor grant, and no
//     company-limited People access.
import { useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useRole } from '../contexts/RoleContext';
import { formatDateTime } from '../lib/datetime';
import { Spinner } from '../components/AsyncState';
import { openPersonProfile } from '../lib/personNav';


// ── Microsoft 365 sync: state that outlives the tab ──────────────────────────
// A sync takes a minute or two. Kept at module level so leaving the tab (or
// Settings) mid-run doesn't lose it, and coming back shows where it got to
// and how the last run ended.
let syncState = { busy: false, label: '', last: null };   // last: { ok, text, at, canLink, notPeople }
const syncListeners = new Set();
function setSync(next) {
  syncState = { ...syncState, ...next };
  syncListeners.forEach(l => l());
}
function subscribeSync(l) { syncListeners.add(l); return () => syncListeners.delete(l); }
function getSync() { return syncState; }

// The sync lists, it does not link or remove (Neil, 12/29/2026): it never
// links people in bulk and never deletes a person - it says who it found and
// a person confirms each on that person's page. The pull's summary carries
// the two lists; an older answer without them reads as nobody.
const foundPeople = (rows) => (Array.isArray(rows) ? rows.filter(r => r && (r.name || r.workEmail)) : []);

// Start the server-side two-way sync, poll it, then the best-effort photo
// pass. A 409 means a sync is already running (maybe started by someone
// else) - watch that one instead of failing.
async function runM365Sync() {
  if (syncState.busy) return;
  setSync({ busy: true, label: 'Starting…' });
  let last;
  try {
    try { await api.syncM365TwoWay(); }
    catch (err) { if (err?.status !== 409) throw err; }
    let s = null;
    for (;;) {
      await new Promise(r => setTimeout(r, 2500));
      try { s = await api.syncM365TwoWayStatus(); } catch { continue; }
      if (s.phase === 'pull') setSync({ label: 'Reading directory…' });
      else if (s.phase === 'push') setSync({ label: `Updating ${s.done} of ${s.total}…` });
      else break;
    }
    if (s?.phase === 'failed') {
      last = { ok: false, text: `Failed: ${s.errors?.[0]?.error || 'please try again'}.` };
    } else {
      const bits = [];
      const p = s?.pull || {};
      if (p.created) bits.push(`${p.created} added`);
      bits.push(`${p.updated || 0} updated`);
      bits.push(`${s?.pushedOk || 0} sent to Microsoft 365`);
      try {
        setSync({ label: 'Syncing photos…' });
        const ph = await api.syncM365Photos();
        if (ph?.updated) bits.push(`${ph.updated} photos`);
      } catch { /* photo pass is best-effort */ }
      last = { ok: true, text: `Complete: ${bits.join(' · ')}.`, canLink: foundPeople(p.canLink), notPeople: foundPeople(p.notPeople) };
    }
  } catch (err) {
    last = { ok: false, text: err?.message || 'Microsoft 365 sync failed.' };
  }
  setSync({ busy: false, label: '', last: { ...last, at: new Date() } });
}

// ── Layout ───────────────────────────────────────────────────────────────────
function ToolCard({ icon: Icon, title, sub, children, testId }) {
  return (
    <section data-testid={testId} style={{ border: '1px solid var(--line)', borderRadius: 12, background: 'var(--card)', padding: 18, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <span style={{ width: 30, height: 30, borderRadius: 8, background: 'var(--paper)', border: '1px solid var(--line)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
          <Icon size={14} style={{ color: 'var(--ink)' }} />
        </span>
        <span style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>{title}</h3>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.5 }}>{sub}</div>
        </span>
      </div>
      <div style={{ marginTop: 14 }}>{children}</div>
    </section>
  );
}


// One group of people the sync found: a title in words, one quiet line on
// what to do, then a row a person between hairlines. A name opens that
// person's page in People, where the link or the removal is their press.
function FoundPeople({ testId, title, note, people }) {
  if (!people.length) return null;
  return (
    <div data-testid={testId} style={{ marginTop: 16 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{title}</div>
      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.5 }}>{note}</div>
      <div style={{ marginTop: 8 }}>
        {people.map((p, i) => (
          <div key={p.id || p.workEmail || i} style={{ display: 'flex', alignItems: 'baseline', gap: '2px 12px', flexWrap: 'wrap', padding: '7px 0', borderTop: '1px solid var(--line)', fontSize: 13, minWidth: 0 }}>
            {p.workEmail ? (
              <button type="button" className="nx-place-link" title="Open their page in People" onClick={() => openPersonProfile(p.workEmail)}>
                <span className="nx-place-link-text">{p.name || p.workEmail}</span>
              </button>
            ) : <span>{p.name}</span>}
            {p.workEmail && p.name && <span style={{ fontSize: 12, color: 'var(--muted)', overflowWrap: 'anywhere' }}>{p.workEmail}</span>}
            {p.why && <span style={{ fontSize: 12, color: 'var(--muted)' }}>{p.why}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function SettingsTools() {
  const { can, myGrantedModules, canAccessModule, hrScope } = useRole();
  const canActAs = !!can?.('manager') || !!myGrantedModules?.has('act-as');
  const sync = useSyncExternalStore(subscribeSync, getSync, getSync);

  const canSync = !!canAccessModule?.('hr', 'administrator', 'editor') && !Array.isArray(hrScope);

  return (
    <div>
      {/* One quiet line, never a boxed strip (Neil, 11/17/2026 design rule). */}
      <p style={{ margin: '0 0 16px', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
        <strong style={{ color: 'var(--ink)', fontWeight: 600 }}>Actions, not settings.</strong> Nothing here changes how Nexus is set up.
        {canActAs && ' Act As is in your profile menu (top right), under Tools.'}
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))', gap: 14, alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
          {canSync && (
            <ToolCard testId="tool-m365" icon={RefreshCw} title="Microsoft 365 Directory Sync"
              sub="Sync employee records and profile photos between Nexus and the Microsoft 365 directory. It runs in the background, so you can leave this page.">
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <button className="primary-btn" onClick={runM365Sync} disabled={sync.busy}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {sync.busy ? <Spinner size={14} /> : <RefreshCw size={14} />}
                  {sync.busy ? 'Syncing…' : 'Sync Now'}
                </button>
                {sync.busy && <span aria-live="polite" style={{ fontSize: 13, color: 'var(--muted)' }}>{sync.label}</span>}
              </div>
              {!sync.busy && sync.last && (
                <div aria-live="polite" style={{ fontSize: 12, marginTop: 10, color: sync.last.ok ? 'var(--muted)' : 'hsl(var(--color-red))' }}>
                  Last run {formatDateTime(sync.last.at)}: {sync.last.text}
                </div>
              )}
              {!sync.busy && sync.last?.ok && (
                <>
                  <FoundPeople testId="sync-can-link" people={sync.last.canLink || []}
                    title={`${(sync.last.canLink || []).length} can be linked to their Microsoft 365 account`}
                    note="Open a person and press Link Microsoft Account - it asks first what the first sync will move." />
                  <FoundPeople testId="sync-not-people" people={sync.last.notPeople || []}
                    title={`${(sync.last.notPeople || []).length} ${(sync.last.notPeople || []).length === 1 ? 'looks' : 'look'} like a shared mailbox or a room in Microsoft 365`}
                    note="Nothing was removed. Remove one from Nexus on their page if they are not a person." />
                </>
              )}
            </ToolCard>
          )}
          {!canSync && (
            <div style={{ fontSize: 13, color: 'var(--muted)' }}>No tools here for your access.</div>
          )}
        </div>
      </div>
    </div>
  );
}
