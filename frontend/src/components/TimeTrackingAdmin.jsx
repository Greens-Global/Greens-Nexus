import { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ShieldCheck, Check, MonitorSmartphone, Copy, Ban, TriangleAlert, Trash2, Activity, ChevronDown, Video, X, Radio, MousePointer2, Eye, Wrench } from 'lucide-react';
import { api } from '../api';
import { Avatar, PersonSelect } from '../tasks/components';
import ScreenshotsAdmin from './ScreenshotsAdmin';
import TimeInsights from './TimeInsights';
import { MonitoringAlertsPanel } from './MonitoringAlerts';
import LiveView from './LiveView';
import LiveCrewMap from './LiveCrewMap';
import Locations from '../views/Locations';
import { WorkforceViewBar, ViewNotice } from './workforce/WorkforceViews';
import { WorkforceViewProvider, useWorkforceView, useWorkforceViews } from './workforce/viewContext';
import Scorecard from './workforce/Scorecard';
import { useRole } from '../contexts/RoleContext';
import { Spinner, LoadingState, ErrorBanner, SkeletonBlocks } from './AsyncState';
import { pollWhileVisible } from '../lib/pollWhileVisible';
import PageTrail from '../components/PageTrail';
import { dialog } from '../ui/dialog';
import { HOLD_RECORD_MS } from '../ui/HoldButton';
import { formatTime } from '../lib/datetime';
import ComputerUsedBy from './workforce/ComputerUsedBy';
import { DateInput } from '../ui/DateInput';
import SaveRow from './SaveRow';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';

// Human "last seen" from a seconds delta.
function relSeen(secs) {
  if (secs == null) return 'never';
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86400)}d ago`;
}

// Shared status light. `pulse` gives it a glowing, breathing ring in its own
// color (via currentColor in the nexusDotPulse keyframe); static otherwise.
function Dot({ color, pulse, dim, title }) {
  return (
    <span title={title} aria-label={title} style={{
      width: 10, height: 10, borderRadius: '50%', flexShrink: 0,
      background: color, color, opacity: dim ? 0.5 : 1,
      animation: pulse ? 'nexusDotPulse 1.5s ease-out infinite' : 'none',
    }} />
  );
}

// Enrolled-PC light: live (online or capturing) => green glow; offline => gray.
function StatusDot({ online, capturing, secs }) {
  const title = capturing ? 'Capturing now'
    : online ? 'Online (not on shift)'
    : `Offline - last seen ${relSeen(secs)}`;
  return <Dot color={online ? 'hsl(var(--color-green))' : 'var(--muted)'} pulse={online} dim={!online} title={title} />;
}

// Who is on this PC now, and pairing health (Visesh, Aug 26; shared computers,
// 12/11/2026). One quiet line under the computer's name - plain colored text,
// never a chip. A warning is amber with its icon: the agent fell back to the
// owner (pairing not binding), a binding outlived its shift, or - on a shared
// PC - someone clocked in from its network without pairing any computer.
const PAIR_FIX = 'Allow Chrome on this computer to reach the Nexus agent (127.0.0.1:47615, local network access).';
export function PairingLine({ d }) {
  const ps = d.pairingStatus;
  const line = { display: 'flex', alignItems: 'center', gap: 5, marginTop: 4, fontSize: 12 };
  const warn = (text, title) => (
    <div title={title} style={{ ...line, color: 'var(--dk-amber-ink, #a16207)' }}>
      <TriangleAlert size={12} style={{ color: 'hsl(var(--color-amber))', flexShrink: 0 }} />{text}
    </div>
  );
  if (ps === 'bound') {
    const since = d.activeSince ? ` since ${formatTime(`${d.activeSince.slice(0, 19)}Z`)}` : '';
    return <div style={{ ...line, color: 'hsl(var(--color-green))', fontWeight: 600 }}>Now: {d.activeName || d.activeEmail}{since}</div>;
  }
  if (ps === 'owner_fallback')
    return warn('Capturing the owner - this computer is not pairing',
      `Whoever else clocks in here would be recorded as the owner. ${PAIR_FIX}`);
  if (ps === 'stale_binding')
    return warn(`Still set to ${d.activeName || 'someone'}, who is not clocked in`,
      'It frees on their next clock-out or the nightly auto clock-out.');
  if (d.unpairedNearby)
    return warn('Someone clocked in on this network but this computer did not pair', PAIR_FIX);
  if (d.shared && d.online)
    return <div style={{ ...line, color: 'var(--muted)' }}>Nobody clocked in here</div>;
  return null;
}

// ── Monitoring policy (admin) ─────────────────────────────────────────────────
// Central control of what Nexus records while people are clocked in. Capture
// runs in the browser (Chrome screen sharing) - there is no desktop agent - so
// this policy governs the in-app capture: whether it's on, how often it grabs a
// frame, and what activity signals it keeps. Employees see this notice and
// acknowledge it the first time they clock in each day.

const MON_TOGGLES = [
  ['enabled',      'Monitoring enabled',       'Master switch - turns disclosed monitoring on for everyone clocked in.'],
  ['trackScreens', 'Capture screens',          'Periodic screenshots of the shared work screen while the person is clocked in.'],
  ['trackWindows', 'Track apps and windows',   'Records which app or window is active - titles only, not their contents.'],
  ['trackSites',   'Track websites',           'The desktop agent notes which website is open in a browser - the site name only, never the page, a search or what is on it.'],
  ['trackInput',   'Track activity level',     'Overall activity level - never keystrokes.'],
  ['randomize',    'Randomize capture timing', 'Jitter each interval by ±25% so the exact capture moment can’t be predicted.'],
];

// Idle and unusual-activity minutes (Neil, 12/07/2026; backend agent_stretches.py).
// 0 turns that one off; otherwise 5 to 480. None of them ever changes hours.
const MON_MINUTES = [
  ['idlePromptMin',   'Idle prompt',             'The desktop agent shows a quiet "No activity" note after this many idle minutes. 0 = no note.', 10],
  ['idleAlertMin',    'Idle alert',              'One bell to the manager (if they can see monitoring) once a day\'s idle passes this. Hours never change.', 45],
  ['unusualAlertMin', 'Unusual activity alert',  'Monitoring Alerts lists input on a machine-regular beat (a mouse jiggler) that lasts this long.', 30],
];

// Compact on/off switch matching the inline-style idiom used across the portal.
function PolicySwitch({ on, onToggle }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={onToggle}
      style={{ flexShrink: 0, width: 40, height: 22, borderRadius: 999, border: 'none', cursor: 'pointer', padding: 2,
        background: on ? 'hsl(var(--color-green-solid))' : 'var(--line)', transition: 'background .15s ease' }}>
      <span style={{ display: 'block', width: 18, height: 18, borderRadius: '50%', background: '#fff',
        transform: on ? 'translateX(18px)' : 'translateX(0)', transition: 'transform .15s ease', boxShadow: '0 1px 2px rgba(0,0,0,0.25)' }} />
    </button>
  );
}

// ── Company computers (desktop monitoring agent) ──────────────────────────────
// The one reusable install command + the list of enrolled PCs. The agent is
// disclosed (visible tray, named process); the command is identical on every PC
// and each machine self-enrolls its own identity at install time.
export function AgentInstall({ onOpenShots }) {
  const [info, setInfo] = useState(null);      // { configured, command, note } | null loading | false error
  const [usedBy, setUsedBy] = useState(null);  // the computer whose Used By sheet is open
  const [devices, setDevices] = useState(null);
  const [people, setPeople] = useState([]);
  const [copied, setCopied] = useState(false);
  const [copiedU, setCopiedU] = useState(false);
  const [savedId, setSavedId] = useState('');   // device id that just saved its owner
  const [showHow, setShowHow] = useState(false); // collapse the install/uninstall commands

  const loadDevices = useCallback(() => {
    api.timeAgentDevices()
      .then(r => setDevices((r.devices || []).filter(d => !(d.label || '').toLowerCase().includes('phone'))))
      .catch(() => setDevices([]));
  }, []);
  useEffect(() => {
    // A view-only Employee Tracking grant can watch/see computers but not install
    // or manage them (that needs a full grant / Administrator) - the endpoint 403s.
    api.timeAgentInstallCommand().then(setInfo).catch(e => setInfo(e && e.status === 403 ? 'forbidden' : false));
    loadDevices();
    // Refresh the roster so the status dots track live (heartbeat is every 60s).
    const stop = pollWhileVisible(loadDevices, 20000);
    // Curated Nexus People list for the "assign owner" picker (never M365/GAL).
    api.getPeopleDirectory()
      .then(rows => setPeople((rows || []).map(u => ({ email: (u.email || '').toLowerCase(), name: u.name || u.display_name || u.email })).filter(p => p.email)))
      .catch(() => setPeople([]));
    return stop;
  }, [loadDevices]);

  function remove(id, label) {
    return dialog.confirm(`Remove ${label || 'this computer'} from the list?\n\nThis deletes its Nexus record. If the agent is still installed, uninstall it on the PC separately.`, {
      title: 'Remove Computer?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Remove', doneText: 'Removed',
      // A refusal shows under the button and the computer stays listed.
      onConfirm: async () => { await api.timeAgentDeleteDevice(id); loadDevices(); },
    });
  }

  async function assign(id, email) {
    // Optimistic: reflect the pick immediately, reconcile from the server.
    setDevices(ds => ds && ds.map(d => d.id === id ? { ...d, email, name: (people.find(p => p.email === email) || {}).name || '' } : d));
    try {
      await api.timeAgentAssignDevice(id, email);
      setSavedId(id);
      setTimeout(() => setSavedId(cur => (cur === id ? '' : cur)), 2200);
    } finally { loadDevices(); }
  }

  function copyTo(text, setter) {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      setter(true);
      setTimeout(() => setter(false), 1800);
    }).catch(() => {});
  }

  async function revoke(id) {
    try { await api.timeAgentRevoke(id); loadDevices(); } catch { /* stays listed; retry */ }
  }

  const card = { border: '1px solid var(--line)', borderRadius: 14, padding: '16px 18px', background: 'var(--card)', marginTop: 16 };
  // View-only Employee Tracking grant: can see the enrolled list, but not install
  // or manage computers (those endpoints require a full grant / Administrator).
  const viewOnly = info === 'forbidden';

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <MonitorSmartphone size={16} style={{ color: 'hsl(var(--color-blue))' }} />
        <span style={{ fontSize: 13, fontWeight: 800 }}>Company Computers</span>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 12, color: 'var(--muted)', lineHeight: 1.55 }}>
        Installs the Nexus monitoring agent on a company PC. It's the <b>same command on every machine</b> -
        each PC enrolls its own identity automatically. The agent is disclosed: a visible tray icon that turns
        green while capturing, a named process in Task Manager, and it records only while someone is clocked in.
      </p>

      {viewOnly ? (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', background: 'var(--mist)', border: '1px solid var(--line)', borderRadius: 10, padding: '10px 12px', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
          <ShieldCheck size={14} style={{ color: 'hsl(var(--color-blue))', flexShrink: 0, marginTop: 1 }} />
          <span>You have <b>view-only</b> access to Employee Tracking. Installing, assigning, and removing computers needs a full grant (or Administrator). You can still watch screens and view the enrolled list below.</span>
        </div>
      ) : (<>
      {/* Install/uninstall commands live under a toggle - the day-to-day need is
          the enrolled list below, not the copy-paste commands. */}
      <button onClick={() => setShowHow(v => !v)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: '1px solid var(--line)',
          borderRadius: 8, cursor: 'pointer', padding: '6px 11px', fontSize: 12, fontWeight: 700, color: 'var(--ink)', fontFamily: 'Inter, sans-serif' }}>
        <ChevronDown size={13} style={{ transform: showHow ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />
        {showHow ? 'Hide install steps' : 'How to install / remove a computer'}
      </button>

      {showHow && (<div style={{ marginTop: 12 }}>
      {info === null ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <Spinner size={14} /> Loading install command…
        </div>
      ) : info === false ? (
        <div style={{ fontSize: 13, color: 'var(--dk-red-ink, #b91c1c)' }}>Could not load the install command.</div>
      ) : (<>
        {!info.configured && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', background: 'hsla(var(--color-orange),0.1)', border: '1px solid hsla(var(--color-orange),0.35)', borderRadius: 10, padding: '9px 12px', marginBottom: 10 }}>
            <TriangleAlert size={14} style={{ color: 'hsl(var(--color-orange))', flexShrink: 0, marginTop: 1 }} />
            <span style={{ fontSize: 12, color: 'var(--ink)', lineHeight: 1.5 }}>
              Not fully configured yet - the server is missing the hosted installer URL, bundle URL, or enrollment
              key, so the placeholders below won't run. Set <code>NEXUS_AGENT_INSTALL_URL</code>,{' '}
              <code>NEXUS_AGENT_BUNDLE_URL</code>, and <code>NEXUS_AGENT_ENROLL_KEY</code> on the backend.
            </span>
          </div>
        )}

        <div style={{ position: 'relative', border: '1px solid var(--line)', borderRadius: 10, background: 'var(--mist)' }}>
          <pre style={{ margin: 0, padding: '12px 44px 12px 12px', fontSize: 12, lineHeight: 1.5, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: 'var(--ink)', overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{info.command}</pre>
          <button onClick={() => copyTo(info.command, setCopied)} title="Copy command"
            style={{ position: 'absolute', top: 8, right: 8, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer', padding: '5px 8px', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: copied ? 'hsl(var(--color-green))' : 'var(--muted)' }}>
            {copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
          </button>
        </div>
        <p style={{ margin: '9px 0 0', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
          Run it in an <b>elevated</b> (Administrator) prompt to install the employee-proof service that covers
          every profile on the PC. A normal prompt does a removable per-user install. It runs the same way pasted
          into Command Prompt or PowerShell.
        </p>

        {/* Uninstall one-liner (served straight from the API - no bundle needed). */}
        {info.uninstallCommand && (
          <div style={{ marginTop: 14 }}>
            <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: '.04em', textTransform: 'uppercase', color: 'var(--muted)', marginBottom: 6 }}>
              Uninstall command
            </div>
            <div style={{ position: 'relative', border: '1px solid var(--line)', borderRadius: 10, background: 'var(--mist)' }}>
              <pre style={{ margin: 0, padding: '12px 44px 12px 12px', fontSize: 12, lineHeight: 1.5, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', color: 'var(--ink)', overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{info.uninstallCommand}</pre>
              <button onClick={() => copyTo(info.uninstallCommand, setCopiedU)} title="Copy uninstall command"
                style={{ position: 'absolute', top: 8, right: 8, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer', padding: '5px 8px', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: copiedU ? 'hsl(var(--color-green))' : 'var(--muted)' }}>
                {copiedU ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
              </button>
            </div>
            {info.uninstallNote && (
              <p style={{ margin: '9px 0 0', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>{info.uninstallNote}</p>
            )}
          </div>
        )}
      </>)}
      </div>)}
      </>)}

      {/* Enrolled computers */}
      <div style={{ marginTop: 18, borderTop: '1px solid var(--line)', paddingTop: 14 }}>
        <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: '.04em', textTransform: 'uppercase', color: 'var(--muted)', marginBottom: 8 }}>
          Enrolled Computers
        </div>
        {devices === null ? (
          <LoadingState compact />
        ) : devices.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>No computers enrolled yet.</div>
        ) : devices.map(d => (
          <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderBottom: '1px solid var(--line)', flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 170 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <StatusDot online={d.online} capturing={d.capturing} secs={d.secondsSinceSeen} />
                <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {d.deviceName || d.label || 'Unnamed PC'}
                </span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                <span style={{ color: d.online ? 'hsl(var(--color-green))' : 'var(--muted)', fontWeight: 700 }}>
                  {d.capturing ? 'Capturing' : d.online ? 'Online' : `Offline · ${relSeen(d.secondsSinceSeen)}`}
                </span>
                {' · '}{[d.platform, d.deviceUser, d.agentVersion ? `Agent v${d.agentVersion}` : null].filter(Boolean).join(' · ') || 'company PC'}
              </div>
              {/* Who is on it now, or why nobody is (pairing health). */}
              <PairingLine d={d} />
            </div>
            <button type="button" onClick={() => setUsedBy(d)} title="Who used this computer, day by day"
              style={{ background: 'none', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer', color: 'var(--ink)', padding: '3px 9px', fontSize: 12, flexShrink: 0 }}>
              Used By
            </button>
            {/* Assign this PC to a Nexus person (its owner). Owner picker + Revoke +
                Remove need a full grant; a view-only grant sees the owner read-only. */}
            {viewOnly ? (
              <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}>
                {d.email ? <>Owner: <b style={{ color: 'var(--ink)' }}>{d.name || d.email}</b></> : 'Shared Computer'}
              </span>
            ) : (<>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <span style={{ fontSize: 11, color: 'var(--muted)' }}>Owner</span>
              <div style={{ width: 180 }}>
                <PersonSelect value={d.email || null} onChange={v => { if ((v || '') !== (d.email || '')) assign(d.id, v || ''); }} people={people} ariaLabel="Owner"
                  placeholder="Shared Computer" noneLabel="Shared Computer"
                  style={{ fontSize: 12, height: 30, padding: '0 10px', borderRadius: 10, fontWeight: 400 }} />
              </div>
              {savedId === d.id && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, fontWeight: 700, color: 'hsl(var(--color-green))' }}>
                  <Check size={12} /> Saved
                </span>
              )}
            </div>
            <button onClick={() => revoke(d.id)} title="Revoke this computer's token (disable it, keep the PC)"
              style={{ background: 'none', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer', color: 'var(--dk-red-ink, #b91c1c)', padding: '3px 8px', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, flexShrink: 0 }}>
              <Ban size={12} /> Revoke
            </button>
            <button onClick={() => remove(d.id, d.deviceName)} title="Remove this entry (after uninstalling / decommissioning)"
              style={{ background: 'none', border: '1px solid var(--line)', borderRadius: 8, cursor: 'pointer', color: 'var(--muted)', padding: '4px 7px', display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}>
              <Trash2 size={13} />
            </button>
            </>)}
          </div>
        ))}
      </div>
      {usedBy && (
        <ComputerUsedBy device={usedBy} onClose={() => setUsedBy(null)}
          onOpenShots={onOpenShots && ((email, day) => { setUsedBy(null); onOpenShots(email, day); })} />
      )}
    </div>
  );
}

// ── Live coverage (who's clocked in + how they're captured) ───────────────────
// pulse = the dot glows in motion. Everything live glows; a red "not captured"
// gap ALSO glows because it means someone is clocked in and NOT being captured -
// the alert worth the eye. Only exempt / screens-off sit as a steady, quiet dot.
const COV_META = {
  agent:       { label: 'Desktop agent', fg: 'hsl(var(--color-green))',  bg: 'hsla(var(--color-green),0.12)',  pulse: true },
  browser:     { label: 'Chrome share',  fg: 'hsl(var(--color-blue))',   bg: 'hsla(var(--color-blue),0.12)',   pulse: true },
  on_break:    { label: 'On break',      fg: 'hsl(var(--color-orange))', bg: 'hsla(var(--color-orange),0.12)', pulse: true },
  gap:         { label: 'Not captured',  fg: 'hsl(var(--color-red))',    bg: 'hsla(var(--color-red),0.12)',    pulse: true },
  exempt:      { label: 'Exempt',        fg: 'var(--muted)',             bg: 'var(--mist)',                    pulse: false },
  screens_off: { label: 'Screens off',   fg: 'var(--muted)',             bg: 'var(--mist)',                    pulse: false },
};


// Live presence badges for one person: an animated eye with the watcher count
// (click to see who, with their Nexus avatar) and an animated wrench when someone
// is giving remote support. Both quietly absent when nobody is watching/helping.
function PresenceBadges({ pres }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);   // fixed-position anchor for the portal menu
  const btnRef = useRef(null);
  const watchers = (pres && pres.watchers) || [];
  const controller = pres && pres.controller;
  // Anchor the menu to the button in VIEWPORT coords and render it in a portal, so
  // it can never be clipped by the coverage card's overflow:hidden (rounded corners).
  const openMenu = () => {
    const r = btnRef.current && btnRef.current.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    setOpen(true);
  };
  if (!watchers.length && !controller) return null;
  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
      {controller && (
        <span title={`${controller.name} is giving remote support`}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 800,
            color: 'hsl(var(--color-orange))', background: 'hsla(var(--color-orange),0.12)', padding: '3px 9px', borderRadius: 999 }}>
          <Wrench size={12} />
          <Avatar email={controller.email} name={controller.name} size={16} card={false} />
        </span>
      )}
      {watchers.length > 0 && (
        <>
          <button ref={btnRef} onClick={() => (open ? setOpen(false) : openMenu())} title={`${watchers.length} watching - click to see who`}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 800, cursor: 'pointer',
              color: 'hsl(var(--color-blue))', background: 'hsla(var(--color-blue),0.12)', border: 'none', padding: '3px 9px', borderRadius: 999 }}>
            <Eye size={13} />
            {watchers.length}
          </button>
          {open && pos && createPortal(
            <>
              <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 3000 }} />
              <div style={{ position: 'fixed', top: pos.top, right: pos.right, zIndex: 3001, minWidth: 200, maxWidth: 280,
                background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12,
                boxShadow: '0 16px 44px rgba(0,0,0,0.30)', padding: 6, transformOrigin: 'top right',
                animation: 'nexusPresPop 0.15s var(--ease-out)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px 7px' }}>
                  <Eye size={12} style={{ color: 'hsl(var(--color-blue))' }} />
                  <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--muted)' }}>Watching now</span>
                  <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 800, color: 'hsl(var(--color-blue))', background: 'hsla(var(--color-blue),0.12)', borderRadius: 999, padding: '1px 7px' }}>{watchers.length}</span>
                </div>
                {watchers.map(w => (
                  <div key={w.email}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--mist, rgba(148,163,184,0.12))')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                    style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '6px 8px', borderRadius: 8, transition: 'background 0.12s' }}>
                    <Avatar email={w.email} name={w.name} size={24} card={false} />
                    <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{w.name}</span>
                  </div>
                ))}
              </div>
            </>, document.body)}
        </>
      )}
    </div>
  );
}

function LiveCoverage({ onOpenPerson }) {
  const [watch, setWatch] = useState(null);   // {email,name} being live-viewed, or null
  const [data, setData] = useState(null);   // {people,...} | null loading | false error
  const [presence, setPresence] = useState({});   // email -> {watchers, controller}
  const load = useCallback(() => {
    api.timeMonitoringCoverage().then(setData).catch(() => setData(false));
  }, []);
  useEffect(() => {
    load();
    return pollWhileVisible(load, 20000);   // keep the roster live
  }, [load]);
  // Presence (who's watching / giving support) refreshes faster than the roster
  // so the eye/wrench badges feel live.
  useEffect(() => {
    let alive = true;
    const tick = () => api.timeLivePresence()
      .then(r => { if (alive) setPresence((r && r.bySubject) || {}); })
      .catch(() => {});
    tick();
    const stop = pollWhileVisible(tick, 5000);
    return () => { alive = false; stop(); };
  }, []);

  const { inView } = useWorkforceView();
  const everyone = (data && data.people) || [];
  const people = everyone.filter(p => inView(p.email));
  const gaps = people.filter(p => p.status === 'gap').length;

  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 14, padding: '16px 18px', background: 'var(--card)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <Activity size={16} style={{ color: 'hsl(var(--color-green))' }} />
        <span style={{ fontSize: 13, fontWeight: 800 }}>Live Coverage</span>
        <div style={{ flex: 1 }} />
        {gaps > 0 && (
          <span style={{ fontSize: 11, fontWeight: 800, color: 'hsl(var(--color-red))', background: 'hsla(var(--color-red),0.1)', padding: '2px 9px', borderRadius: 999 }}>
            {gaps} not captured
          </span>
        )}
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
        Everyone clocked in right now and how their screen is being captured - desktop agent, in-browser Chrome share,
        or a gap that needs attention. Refreshes automatically.
      </p>
      {data && <ViewNotice shown={people.length} total={everyone.length} noun="clocked in" />}
      {data === null ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          <Spinner size={14} /> Loading…
        </div>
      ) : data === false ? (
        <div style={{ fontSize: 13, color: 'var(--dk-red-ink, #b91c1c)' }}>Could not load coverage.</div>
      ) : people.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>{everyone.length ? 'No one in this view is clocked in right now.' : 'No one is clocked in right now.'}</div>
      ) : people.map(p => {
        const m = COV_META[p.status] || COV_META.gap;
        const frame = (p.secsSinceFrame != null)
          ? (p.status === 'gap' ? `last frame ${relSeen(p.secsSinceFrame)}` : `frame ${relSeen(p.secsSinceFrame)}`)
          : (p.status === 'gap' ? 'no frames yet' : '');
        return (
          <div key={p.email} style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
            <Dot color={m.fg} pulse={m.pulse} dim={!m.pulse} title={m.label} />
            <Avatar email={p.email} name={p.name} size={26} card={false} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <button
                onClick={() => onOpenPerson?.(p.email)}
                title="View today's screenshots"
                style={{ display: 'block', maxWidth: '100%', background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left',
                  fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600, color: 'var(--ink)', textDecoration: 'underline', textDecorationColor: 'var(--line)', textUnderlineOffset: 2,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {p.name}
              </button>
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                {[p.deviceName, p.agentVersion ? `Agent v${p.agentVersion}` : null, frame].filter(Boolean).join(' · ') || (p.onBreak ? 'on break' : '')}
              </div>
            </div>
            <PresenceBadges pres={presence[p.email]} />
            {p.canWatchLive && (
              <button
                onClick={() => setWatch({ email: p.email, name: p.name })}
                title="Watch this screen live"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0, fontFamily: 'Inter, sans-serif', fontSize: 11, fontWeight: 700,
                  color: 'hsl(var(--color-blue))', background: 'hsla(var(--color-blue),0.1)', border: '1px solid hsla(var(--color-blue),0.25)',
                  padding: '3px 10px', borderRadius: 999, cursor: 'pointer' }}>
                <Video size={12} /> Watch live
              </button>
            )}
            <span style={{ fontSize: 11, fontWeight: 800, color: m.fg, background: m.bg, padding: '3px 10px', borderRadius: 999, flexShrink: 0 }}>
              {m.label}
            </span>
          </div>
        );
      })}
      {watch && <LiveView email={watch.email} name={watch.name} onClose={() => setWatch(null)} />}
    </div>
  );
}

// `grant`: the module grant that shows the tab (administrator+ sees all).
// Scorecard (Neil, 10/10) has its own grant, so a manager can get the weekly
// hours scorecard without the monitoring surfaces - and vice versa.
const MON_SUBTABS = [
  { id: 'coverage',    label: 'Coverage',    grant: 'employee-tracking' },
  { id: 'activity',    label: 'Activity',    grant: 'employee-tracking' },
  { id: 'scorecard',   label: 'Scorecard',   grant: 'workforce-scorecard' },
  { id: 'locations',   label: 'Locations',   grant: 'employee-tracking' },
  { id: 'trail',       label: 'Location Trail', grant: 'employee-tracking' },
  { id: 'computers',   label: 'Computers',   grant: 'employee-tracking' },
  { id: 'screenshots', label: 'Screenshots', grant: 'employee-tracking' },
];

// ── Monitoring Policy (per company) ────────────────────────────────────────────
// Named-exported so it can be embedded as a company's "Workforce Analytics
// Policy" tab (Pranshu, Sep 19: "all companies have their different
// workforce analytics policy" - moved from one shared Admin Settings section
// into Settings -> Company Setup -> a company's own tab, beside Overview).
const POLICY_FIELDS = { enabled: 'enabled', intervalMinutes: 'interval_minutes', randomize: 'randomize', trackScreens: 'track_screens',
  trackWindows: 'track_windows', trackInput: 'track_input', trackSites: 'track_sites', idlePromptMin: 'idle_prompt_min',
  idleAlertMin: 'idle_alert_min', unusualAlertMin: 'unusual_alert_min' };

export function MonitoringPolicy({ companyId }) {
  const [saved, setSaved] = useState(null);
  const { draft: policy, patch, dirty, reset } = useDraft(saved);
  const [loadErr, setLoadErr] = useState('');
  const [saveErr, setSaveErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setSaved(null); setLoadErr('');
    api.timeCompanyMonitoringPolicy(companyId).then(p => { if (live) setSaved(p); })
      .catch(e => { if (live) setLoadErr(e?.message || 'Could not load the policy.'); });
    return () => { live = false; };
  }, [companyId, attempt]);

  // Only what changed goes up. A minutes box left blank is not a zero (0
  // turns an alert off): it has to be filled in first.
  const blank = !!policy && Object.keys(POLICY_FIELDS).some(k => policy[k] === '');
  async function savePolicy() {
    if (!policy || busy || blank) return false;
    setBusy(true); setSaveErr('');
    try {
      const body = Object.fromEntries(Object.entries(POLICY_FIELDS).filter(([k]) => String(policy[k]) !== String(saved[k]))
        .map(([k, field]) => [field, typeof saved[k] === 'boolean' ? !!policy[k] : Number(policy[k])]));
      const next = await api.timeSetCompanyMonitoringPolicy(companyId, body);
      reset();
      setSaved(next);
      return true;
    } catch (e) {
      setSaveErr(e?.message || 'Could not save the policy.');
      return false;
    } finally { setBusy(false); }
  }
  useGroupDirty(dirty, savePolicy);

  return (
    <div>
      <p style={{ margin: '0 0 14px', fontSize: 12, color: 'var(--muted)', lineHeight: 1.55 }}>
        Sets what Nexus records while this company's people are clocked in, through the desktop agent on company
        computers or the browser's screen share. Employees see this notice and acknowledge it the first time they clock in
        each day.
      </p>
      {loadErr ? <ErrorBanner message={loadErr} onRetry={() => setAttempt(n => n + 1)} />
        : !policy ? <SkeletonBlocks count={4} height={36} /> : (<>
        <div style={{ display: 'grid', gap: 10 }}>
          {MON_TOGGLES.map(([key, label, help]) => (
            <div key={key} style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
              <PolicySwitch on={!!policy[key]} onToggle={() => patch({ [key]: !policy[key] })} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 700 }}>{label}</div>
                <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>{help}</div>
              </div>
            </div>
          ))}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 2 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 700 }}>Capture interval</div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>How often a frame is captured, in minutes (1–60).</div>
            </div>
            <input className="form-input" type="number" min={1} max={60}
              value={policy.intervalMinutes ?? 5}
              aria-label="Capture interval" onChange={e => patch({ intervalMinutes: e.target.value })}
              style={{ width: 88, fontSize: 13, textAlign: 'center', flexShrink: 0 }} />
            <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}>min</span>
          </div>
          {MON_MINUTES.map(([key, label, help, dflt]) => (
            <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 700 }}>{label}</div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>{help}</div>
              </div>
              <input className="form-input" type="number" min={0} max={480} aria-label={label}
                value={policy[key] ?? dflt}
                onChange={e => patch({ [key]: e.target.value })}
                style={{ width: 88, fontSize: 13, textAlign: 'center', flexShrink: 0 }} />
              <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}>min</span>
            </div>
          ))}
        </div>
        {saveErr && <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', marginTop: 12 }}>{saveErr}</div>}
        <SaveRow dirty={dirty} busy={busy} onSave={savePolicy} onDiscard={reset} saveDisabled={blank}
          note="Changes take effect the next time someone starts a session." />
      </>)}
    </div>
  );
}

// Location Trail While Clocked In (location_trail.py): managers only, here and
// nowhere else - Neil, Oct 21 2026. The picker lists the team view's people
// so a past day can be opened for someone who is not live now.
function LocationTrail() {
  const [everyone, setPeople] = useState([]);
  const { inView } = useWorkforceView();
  useEffect(() => {
    api.getPeopleDirectory()
      .then(rows => setPeople((rows || []).map(u => ({ email: (u.email || '').toLowerCase(), name: u.name || u.display_name || u.email })).filter(p => p.email)))
      .catch(() => setPeople([]));
  }, []);
  return <LiveCrewMap people={everyone.filter(p => inView(p.email))} />;
}

// Activity/Insights (apps, sites, active vs idle, productivity) for a chosen day.
function ActivityInsights() {
  const [day, setDay] = useState(() => new Date().toISOString().slice(0, 10));
  const [everyone, setPeople] = useState([]);
  const { inView } = useWorkforceView();
  const people = everyone.filter(p => inView(p.email));
  useEffect(() => {
    api.getPeopleDirectory()
      .then(rows => setPeople((rows || []).map(u => ({ email: (u.email || '').toLowerCase(), name: u.name || u.display_name || u.email })).filter(p => p.email)))
      .catch(() => setPeople([]));
  }, []);
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Activity size={16} style={{ color: 'hsl(var(--color-purple))' }} />
        <span style={{ fontSize: 13, fontWeight: 800 }}>Activity &amp; Insights</span>
        <div style={{ flex: 1 }} />
        <DateInput ariaLabel="Day" value={day} onChange={setDay} style={{ fontSize: 12, width: 150 }} />
      </div>
      <ViewNotice shown={people.length} total={everyone.length} />
      <TimeInsights start={day} end={day} people={people} />
    </div>
  );
}

// `embedded`: a tab of Team (Neil, Oct 29 2026), under Team's own title -
// no heading of its own, the saved-views picker kept at the right; `onTab`
// puts the inner tab in the address (team/analytics:<tab>).
export default function TimeTrackingAdmin({ initialSub = 'coverage', module = false, embedded = false, onTab }) {
  const { canAccessModule } = useRole();
  // The tabs this person's grants open; a scorecard-only grant sees just that one.
  const tabs = MON_SUBTABS.filter(t => canAccessModule(t.grant, 'administrator', 'viewer'));
  // Saved team views live behind the tracking grant's API (workforce_views.py,
  // require_tracking_read) - a scorecard-only person gets no picker rather
  // than one whose every call fails.
  const canTrack = canAccessModule('employee-tracking', 'administrator', 'viewer');
  const allowed = (id) => tabs.some(t => t.id === id);
  const fallback = tabs[0]?.id || 'coverage';
  const [sub, setSub] = useState(() => (allowed(initialSub) ? initialSub : fallback));
  // Saved team views (Sep 29) - one picker in the header filters every tab.
  const views = useWorkforceViews();
  const [shotReq, setShotReq] = useState({ email: '', date: '' });   // Coverage -> Screenshots deep-link
  useEffect(() => {
    if (initialSub) setSub(allowed(initialSub) ? initialSub : fallback);
    // Opening Screenshots straight from the header/menu shows the people list -
    // clear any leftover Coverage deep-link so it doesn't reopen the last person.
    if (initialSub === 'screenshots') setShotReq({ email: '', date: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSub, tabs.length]);

  return (
    <WorkforceViewProvider value={views.ctx}>
    <div style={module || embedded
      ? { fontFamily: 'Inter,sans-serif', animation: 'fadeIn var(--transition-normal) ease-in-out' }
      : { fontFamily: 'Inter,sans-serif', maxWidth: 640, margin: '0 auto' }}>
      {module && (
        <div className="view-header" style={{ marginBottom: 0, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div className="view-title-group">
            <PageTrail title="Workforce Analytics" />
            <h2>Workforce Analytics</h2>
            <p>Disclosed monitoring - coverage, activity, locations, screenshots, and company computers</p>
          </div>
          {canTrack && <WorkforceViewBar state={views} />}
        </div>
      )}
      <style>{`@keyframes nexusDotPulse {
        0% { box-shadow: 0 0 0 0 currentColor; }
        70% { box-shadow: 0 0 0 5px transparent; }
        100% { box-shadow: 0 0 0 0 transparent; }
      }
      @keyframes nexusPresPop { from { opacity: 0; transform: translateY(-6px) scale(0.96); } to { opacity: 1; transform: translateY(0) scale(1); } }`}</style>

      {/* Sub-tabs so the monitoring screen isn't one long scroll. Embedded (Team), the people
          picker and New View end the same line instead of standing on a row of their own
          (Neil, 12/09/2026); they drop under the tabs when the window is too narrow for both. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px 16px', flexWrap: 'wrap', marginTop: module ? 18 : 0, marginBottom: 16 }}>
      <div className="scroll-tabs" style={{ display: 'flex', gap: 4, flex: '1 1 480px', minWidth: 0, borderBottom: '1px solid var(--line)' }}>
        {tabs.map(t => (
          <button key={t.id} onClick={() => { if (t.id === 'screenshots') setShotReq({ email: '', date: '' }); setSub(t.id); onTab?.(t.id); }}
            style={{ padding: '8px 14px', border: 'none', background: 'none', cursor: 'pointer',
              fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: sub === t.id ? 700 : 500,
              color: sub === t.id ? 'hsl(var(--color-green))' : 'var(--muted)',
              borderBottom: sub === t.id ? '2px solid hsl(var(--color-green))' : '2px solid transparent',
              marginBottom: -1, whiteSpace: 'nowrap' }}>
            {t.label}
          </button>
        ))}
      </div>
      {embedded && canTrack && <WorkforceViewBar state={views} />}
      </div>

      {sub === 'coverage' && allowed('coverage') && <MonitoringAlertsPanel />}
      {sub === 'coverage' && allowed('coverage') && <LiveCoverage onOpenPerson={(email) => { setShotReq({ email, date: new Date().toISOString().slice(0, 10) }); setSub('screenshots'); }} />}

      {sub === 'activity' && allowed('activity') && <ActivityInsights />}

      {sub === 'scorecard' && allowed('scorecard') && <Scorecard />}

      {sub === 'locations' && allowed('locations') && <Locations embedded />}

      {sub === 'trail' && allowed('trail') && <LocationTrail />}

      {sub === 'screenshots' && allowed('screenshots') && (
        <ScreenshotsAdmin embedded initialEmail={shotReq.email} initialDate={shotReq.date} onBack={() => { setShotReq({ email: '', date: '' }); setSub('coverage'); }} />
      )}

      {sub === 'computers' && allowed('computers') && <AgentInstall onOpenShots={(email, date) => { setShotReq({ email, date }); setSub('screenshots'); }} />}
    </div>
    </WorkforceViewProvider>
  );
}
