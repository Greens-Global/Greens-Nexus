/*
THESIS: the home screen reads like a premium work OS (canon, owner-pinned:
monday.com-grade) - a personal command center, not a grid of identical
widgets.
OWN-WORLD: white cards on #f6f7fb, Inter type, brand #2b45e1 (Stella cobalt), colored icon
chips carrying meaning, soft shadows, friendly copy. Light always.
STORY: an employee reads their day in five seconds - greeting, session chip,
one stat tile, the "needs your attention" list - then acts.
FIRST VIEWPORT: greeting + session/timezone meta → one stat tile → attention
queue (left) + team pulse / quick actions (right). Primary action = top queue
row.
FORM: category standard played straight at full fidelity (user's canon call,
Jul 28); craft bar monday.com.
*/
import { Fragment, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMsal } from '@azure/msal-react';
import {
  ArrowUpRight, CheckCircle2, CheckSquare, ChevronRight, House,
} from 'lucide-react';
import { useRole } from '../contexts/RoleContext';
import { api } from '../api';
import { myTasksFootnote, MY_TASKS_RULE } from './myTasksCount';
import { useTimeStatus } from '../lib/useTimeStatus';
import { useIsMobile } from '../lib/useIsMobile';
import HomeTimeClock from './HomeTimeClock.jsx';
import { useWorldClockPicks, headerClocks, LOCAL_TZ, canonicalTz } from '../lib/worldClockZones';
import { formatDate, formatDayLong, formatTimeIn, formatWeekday, toDateInputValue } from '../lib/datetime';
import { useQuery } from '@tanstack/react-query';
import { queryClient } from '../lib/queryClient';
import { homeMoment, headline, headlineFit, openVisit, firstToday, clearedJustNow } from './homeGreeting';
import GreetingMark from './GreetingMark.jsx';
import WeatherMark from './WeatherMark.jsx';
import { burstConfetti } from '../ui/Confetti';
import { LoadingState, CountSkeleton } from '../components/AsyncState';
import { useNotifications } from '../contexts/NotificationContext.jsx';
import { useActionCounts, actionCountsKnown, tabCount } from '../lib/useActionCounts';
import { MoreRow } from './listParts.jsx';
import { toSignNow } from './signatures';

// Who is on the clock, opened in place from Team Pulse (Neil, 12/16/2026) -
// its own chunk, loaded on the first tap.
const ClockedInSheet = lazy(() => import('./essentials/ClockedInSheet.jsx'));
import { useFavoriteLinks, openFavorite, FavoriteTileGrid } from './favoriteLinks.jsx';
// The same composer the customizable dashboard's Quick Actions widget uses -
// it brings its own TasksProvider, so the modal works outside the Tasks view.

const reduceMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

const navTo = (view, sub) =>
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view, sub } }));

// One shared 1-second heartbeat: timezone meta + the session timer.
function useNow() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function useCountUp(target, ms = 650) {
  const [val, setVal] = useState(reduceMotion() ? target : 0);
  const done = useRef(false);
  useEffect(() => {
    if (done.current || reduceMotion() || !target) { setVal(target ?? 0); return; }
    done.current = true;                     // count up once, never re-tick
    let raf; const t0 = performance.now();
    const tick = (t) => {
      const p = Math.min(1, (t - t0) / ms);
      setVal(Math.round(target * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return val;
}

// One clock from headerClocks: "7:42 PM" for the viewer's own time,
// "California 4:42 PM PDT" / "India 8:12 AM" for the others.
// The home zone (clock.away - the person's own zone while the device is
// elsewhere) wears a small house and says so to a screen reader.
const ZoneClock = ({ clock, now }) => (
  <>
    {clock.away && <House size={12} className="dk-zone-home" aria-hidden="true" />}
    {clock.away && <span className="dk-sr">Home time: </span>}
    {/* A phone shows the short label ("CA") and drops the abbreviation
        (style.css); a computer the full one. */}
    {clock.label && <><span className="dk-zl">{clock.label}</span>{clock.short && <span className="dk-zl-short">{clock.short}</span>} </>}
    <b>{formatTimeIn(now, clock.tz)}{clock.abbr && <span className="dk-zabbr"> {clock.abbr}</span>}</b>
  </>
);


const timeAgo = (ts) => {
  if (!ts) return '';
  const mins = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
};

// The ONE stat band (Neil, 11/08/2026): a gradient band as wide as the
// queue under it - Open Tasks (chip, big number, label, sub line) on the
// left, and on the right the three counts that used to be white tiles of
// their own (checked out, equipment, to sign) as small stat items, each a
// button to where its tile's arrow went. The band is a div so the count
// buttons are not buttons inside a button.
// `failed`: the big count did not load; a link with `failed` did not either.
// Those show a hyphen / are left out and ONE line says so with Try Again -
// never a 0, and never a placeholder that stays forever.
function Stat({ i, label, value, sub, tip, chip, Icon, onGo, links = [], failed = false, onRetry }) {
  const n = useCountUp(value ?? 0);
  const loaded = value != null;   // a placeholder until the count is in, never a 0
  const anyFailed = failed || links.some((l) => l.failed);
  return (
    <div className="dk-stat dk-stat--hero dk-hero dk-rise" style={{ '--i': i }}>
      <button type="button" className="dk-hero-main" onClick={onGo} title={tip}>
        <span className={`dk-chip dk-chip--${chip}`}><Icon /></span>
        <span className="dk-hero-text">
          <span className="dk-stat-num">{loaded ? n : failed ? '-' : <CountSkeleton />}</span>
          <span className="dk-stat-label">{label}</span>
          <span className="dk-stat-sub">{sub}</span>
        </span>
        <ArrowUpRight size={15} className="dk-stat-arrow" />
      </button>
      <span className="dk-hero-links">
        {links.filter((l) => !l.failed).map((l) => (
          <button key={l.label} type="button" className="dk-hero-link" onClick={l.go} title={l.tip}>
            <span className="dk-hero-k">{l.label}</span>
            <span className="dk-hero-n">{l.value == null ? <CountSkeleton /> : l.value}</span>
          </button>
        ))}
        {anyFailed && (
          <span className="dk-hero-k" role="alert">
            Couldn't load {failed ? 'your counts' : links.filter((l) => l.failed).map((l) => l.label).join(', ')}.
            {onRetry && <> <button type="button" className="dk-hero-link" style={{ display: 'inline', fontWeight: 600, textDecoration: 'underline' }} onClick={onRetry}>Try Again</button></>}
          </span>
        )}
      </span>
    </div>
  );
}

// The headline waits this long for the time clock's answer before it speaks,
// so it does not say one thing and then another.
const GREETING_WAIT_MS = 800;

// The greeting + session header, on its own so the Dashboard page can wear it
// over EVERY layout - the designed Home below it AND saved custom-view grids
// (saving a default view used to swallow the greeting with the rest of Home;
// Visesh, Aug 12). `summary` is the line under it - the attention-count
// sentence, on Home and on every saved view alike (AttentionGreeting; Neil,
// 12/01/2026: "I want it to show up" on a custom view).
export function DeskGreeting({ summary = null, desk = null, right = null, menu = null }) {
  const { accounts } = useMsal();
  const { actingAs, myHomeZone } = useRole();
  const now = useNow();
  const picks = useWorldClockPicks();
  // Own time bare, California beside it only when it differs, then the My
  // Profile picks (headerClocks). Recomputed once a minute - a DST switch
  // lands on a minute boundary.
  const minute = Math.floor(now.getTime() / 60000);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const clocks = useMemo(() => headerClocks(picks, now, undefined, myHomeZone), [picks, minute, myHomeZone]);
  // While acting as someone, the greeting greets THEM - this whole screen is
  // their day, and "Good Evening, Visesh" on Pranshu's dashboard read wrong.
  const firstName = ((actingAs?.targetName || accounts[0]?.name) ?? 'there').split(' ')[0];

  // The phone header lays the greeting's two lines beside the big clock and
  // the controls (style.css, max-width 640px); each line stops short of what
  // is beside it, so their real widths are handed to the CSS here. The zones
  // line comes and goes (travel, a DST switch), so the effect re-runs then.
  const headRef = useRef(null);
  const hasZones = clocks.length > 1;
  useLayoutEffect(() => {
    const head = headRef.current;
    if (!head || typeof ResizeObserver === 'undefined') return undefined;
    const tools = head.querySelector('.dk-toolbar');
    const clock = head.querySelector('.dk-clock');
    const zones = head.querySelector('.dk-head-right > .dk-zones');
    const measure = () => {
      head.style.setProperty('--dk-zones-w', `${zones ? Math.ceil(zones.getBoundingClientRect().width) : 0}px`);
      if (tools) head.style.setProperty('--dk-tools-w', `${Math.ceil(tools.getBoundingClientRect().width)}px`);
      if (clock) head.style.setProperty('--dk-clock-w', `${Math.ceil(clock.getBoundingClientRect().width)}px`);
    };
    const ro = new ResizeObserver(measure);
    if (tools) ro.observe(tools);
    if (clock) ro.observe(clock);
    if (zones) ro.observe(zones);
    measure();
    return () => ro.disconnect();
  }, [hasZones]);

  // "Working late, Neil." (Neil, 12/28/2026) - what is true of them right now (homeGreeting.js).
  const { status, loaded, failed } = useTimeStatus();
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setWaited(true), GREETING_WAIT_MS);
    return () => clearTimeout(id);
  }, []);
  // Acting as someone, this browser's visits are not theirs.
  const seenEmail = actingAs ? '' : accounts[0]?.username || '';
  const [visit, setVisit] = useState({ turn: 0, daysAway: 0, trip: '' });
  useEffect(() => { setVisit(openVisit(seenEmail, new Date(), { zone: LOCAL_TZ, home: canonicalTz(myHomeZone) || '' })); }, [seenEmail, myHomeZone]);
  const today = toDateInputValue(now);
  const occasionQ = useQuery({
    queryKey: ['my-occasion', today, actingAs?.targetEmail || ''],
    queryFn: () => api.getMyOccasion().then((r) => r ?? null),
    staleTime: Infinity, retry: false,
  }, queryClient);
  const occasion = occasionQ.data || null;
  const speak = ((loaded || failed) && desk != null && !occasionQ.isPending) || waited;
  // The desk is read once, when the headline speaks, so a new approval does
  // not reword it - but clearing the last thing does (Nothing waiting).
  const [deskThen, setDeskThen] = useState(null);
  useLayoutEffect(() => {
    if (!speak) return;
    const cleared = !!desk && !!seenEmail && clearedJustNow(seenEmail, desk.waiting);
    setDeskThen((d) => (cleared ? (d?.cleared ? d : { ...desk, cleared }) : d && !d.cleared ? d : desk || d || {}));
  }, [speak, desk, seenEmail]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const moment = useMemo(() => homeMoment({ now, status, visit, desk: deskThen, occasion }), [minute, status, visit, deskThen, occasion]);
  const { phrase, note, mark, years, festive, hush } = headline(moment, visit.turn);
  const h1Ref = useRef(null);
  // On a phone the whole headline shares one row with the clock (headlineFit);
  // when even its smallest size does not fit, the name goes on a line of its
  // own. On a computer the h1 wraps, so it never needs more than its room.
  useLayoutEffect(() => {
    const head = headRef.current, h1 = h1Ref.current, hi = h1?.querySelector('.dk-hi');
    if (!head || !hi || typeof ResizeObserver === 'undefined') return undefined;
    const fit = () => {
      head.style.setProperty('--dk-fit', '1');
      head.classList.remove('is-two');
      const px = parseFloat(getComputedStyle(h1).fontSize) || 0;
      let { scale, lines } = headlineFit({ room: h1.clientWidth, needs: h1.scrollWidth, px });
      if (lines === 2) {
        head.classList.add('is-two');
        const room = hi.clientWidth, needs = hi.scrollWidth;
        scale = room && needs > room ? Math.floor(((room - 1) / needs) * 100) / 100 : 1;
      }
      head.style.setProperty('--dk-fit', String(scale));
    };
    const ro = new ResizeObserver(fit);
    ro.observe(head);
    const clock = head.querySelector('.dk-clock');
    if (clock) ro.observe(clock);
    fit();
    return () => ro.disconnect();
  }, [phrase, firstName, festive]);
  const celebrate = speak && festive && !!occasion?.confetti && !!seenEmail;
  useEffect(() => {
    if (!celebrate || !firstToday(seenEmail)) return;
    burstConfetti(h1Ref.current?.getBoundingClientRect());
  }, [celebrate, seenEmail]);
  // "Wednesday, Oct 14" - through the shared date helpers (lib/datetime.js).
  const dateLine = formatDayLong(now);

  return (
    <div ref={headRef} className="dk-head dk-rise" style={{ '--i': 0 }}>
      <div className="dk-head-left">
        {/* The date sits ABOVE the greeting, small, like a dateline (Neil,
            11/04/2026); the line under the greeting is the summary. */}
        <div className="dk-head-date">{dateLine}</div>
        {/* One line. The weather, or a holiday's picture, is a computer's: on a phone it crowded the words (Neil, 12/31/2026; style.css). */}
        <div className="dk-head-line">
        {!mark && !years && <WeatherMark actingAs={!!actingAs} />}
        <h1 ref={h1Ref} key={phrase} className={speak ? 'dk-say' : 'dk-say is-waiting'}>
          <span className="dk-hi"><GreetingMark mark={mark} years={years} />{phrase},</span> <span className="dk-hi-name">{firstName}{festive ? '!' : '.'}</span>
        </h1>
        </div>
        {/* The summary; on a phone the home clocks sit at the top right
            (style.css), so nothing else rides here. */}
        <div className="dk-head-sub">{speak && note ? <span className="dk-note">{note} </span> : null}{hush ? null : summary}</div>
      </div>
      <div className="dk-head-right">
        {/* The viewer's own time, as big as the greeting, on the row ABOVE the
            controls - the 12px zones line under the toolbar was too small to
            read (Neil, Oct 7). On a phone the clock
            keeps the top-right corner beside the greeting (style.css regrids
            the header there); only the small zones hide. */}
        {/* The other clocks on their own line ABOVE the big one, quieter, like
            the dateline across from it (Neil, 12/15/2026; under it before -
            11/13/2026: in Texas he did not see California BESIDE the big
            clock). Home comes first, with its house. */}
        {clocks.length > 1 && (
          <div className="dk-zones">
            {clocks.slice(1).map((c, i) => (
              <Fragment key={c.tz}>
                {i > 0 && <span className="dk-zone-sep" />}
                <span className={c.away ? 'dk-zone is-home' : c.home ? 'dk-zone' : 'dk-zone is-pick'} title={c.away ? 'Your home time zone' : undefined}><ZoneClock clock={c} now={now} /></span>
              </Fragment>
            ))}
          </div>
        )}
        <div className="dk-clock-row">
          <div className="dk-clock">{formatTimeIn(now, clocks[0].tz)}</div>
        </div>
        {/* View picker + Customize, moved up here from their own title band
            (Neil, Sep 15) - repeating "Dashboard" under the tab strip plus a
            whole separate control row was pure clutter, stealing real estate
            the greeting/stats should get instead. The session chip that sat
            here is the Time Clock card now (HomeTimeClock, 12/04/2026). */}
        <div className="dk-toolbar" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {right}
          {/* The Customize menu (portaled; its button is in `right`). */}
          {menu}
        </div>
      </div>
    </div>
  );
}

// Favorites (Neil, Oct 28 2026: "a widget that has all the favorite links in
// it from the links tab") - every bookmark from the Links tab, the same grid
// as the custom dashboard's Favorites widget (favoriteLinks.jsx). A long list
// scrolls inside the card so the rail keeps its shape.
function FavoritesCard({ myEmail }) {
  const { loading, favorites } = useFavoriteLinks();
  const openLinks = () => navTo('dashboard', 'links');
  return (
    <div className="dk-card dk-rise" style={{ '--i': 6 }}>
      <div className="dk-pane-head">
        Favorites
        <button type="button" className="dk-fav-open" onClick={openLinks}>{favorites.length ? `${favorites.length} in Links` : 'Open Links'}</button>
      </div>
      <div className="dk-fav-body">
        {loading ? <LoadingState compact /> : favorites.length ? (
          <FavoriteTileGrid links={favorites} onOpen={(l) => openFavorite(l, myEmail)} />
        ) : (
          <p className="dk-fav-empty">Bookmark an app in Links and it shows up here.</p>
        )}
      </div>
    </div>
  );
}

// What needs you today, and the sentence that says it: ONE count for Home
// and every saved view (12/01/2026). Signatures waiting on you + actionable
// unread bells + approvals (approvals_inbox, the Approvals tab's own number).
// Each thing counts ONCE: that number already has the documents to sign in it,
// so they come out of it here and stand as "to sign", and the bell of an
// approval or of a document counted here is not counted again.
function useAttention({ kpis = {}, kpisError = null, notifications = [] }) {
  const actionCounts = useActionCounts();
  const [sigs, setSigs] = useState(null);   // null = not read yet
  const [sigsFailed, setSigsFailed] = useState(false);   // the read failed: "To Sign" is unknown, not 0
  const loadSigs = useCallback(() => {
    api.mySignatures().then(r => { setSigsFailed(false); setSigs(toSignNow(r)); })
      .catch(() => { setSigsFailed(true); setSigs([]); });
  }, []);
  useEffect(() => { loadSigs(); }, [loadSigs]);
  const countsFailed = !!kpisError?.kpis;

  const pendingSigs = sigs ? sigs.length : null;
  const inboxTotal = tabCount(actionCounts, 'dashboard', 'approvals');
  const approvalsWaiting = Math.max(0, inboxTotal - (pendingSigs || 0));
  const isSignBell = (n) => n.action?.view === 'myhr' && String(n.action?.sub || '').startsWith('sign:');
  const isApprovalBell = (n) => n.action?.view === 'dashboard' && String(n.action?.sub || '').startsWith('approvals');
  const unread = notifications.filter(n => !n.read && !n.closed);
  const allActionable = unread.filter(n => n.action && !n.actioned && !(inboxTotal > 0 && isApprovalBell(n))
    && !(pendingSigs > 0 && isSignBell(n)));
  // Everything that needs you, not just the rows that fit: the count, the
  // summary sentence and the "+N more" row all say the real number.
  const attentionTotal = (pendingSigs || 0) + allActionable.length + approvalsWaiting;

  // "All caught up" only when it is true: not while the band below counts
  // open tasks (the same number, kpis.my_open_tasks: in progress, overdue or
  // due in the next 30 days), and not when a count did not load.
  const openTasks = Number(kpis.my_open_tasks) || 0;
  // The count says what it is made of, each part a way in (Neil, 12/12/2026:
  // "it's not clickable ... I don't even know what the 7 items are"). A saved
  // view has no Needs Your Attention list, so the sentence is the menu: the
  // approvals open Approvals, the signatures Workday, the bells the bell.
  const { openPanel } = useNotifications() || {};
  const parts = [
    approvalsWaiting > 0 && { key: 'approvals', text: `${approvalsWaiting} approval${approvalsWaiting === 1 ? '' : 's'}`, go: () => navTo('dashboard', 'approvals') },
    pendingSigs > 0 && { key: 'sign', text: `${pendingSigs} to sign`, go: () => navTo('myhr') },
    allActionable.length > 0 && { key: 'bells', text: `${allActionable.length} notification${allActionable.length === 1 ? '' : 's'}`, go: () => (openPanel ? openPanel() : navTo('dashboard')) },
  ].filter(Boolean);
  const partWords = parts.map((p, i) => (
    <Fragment key={p.key}>
      {i === 0 ? '' : i === parts.length - 1 ? ' and ' : ', '}
      <button type="button" className="dk-head-link" onClick={p.go}>{p.text}</button>
    </Fragment>
  ));
  const summary = attentionTotal > 0
    ? <>You have <b>{attentionTotal} item{attentionTotal === 1 ? '' : 's'}</b> that need{attentionTotal === 1 ? 's' : ''} your attention today{parts.length ? <>: {partWords}</> : null}.</>
    : openTasks > 0
      ? <>You have <b>{openTasks} open task{openTasks === 1 ? '' : 's'}</b>.</>
      : (countsFailed || sigsFailed) ? null : <>You're all caught up.</>;

  // For the headline, only once every part of it is a real number.
  const deskKnown = sigs != null && !sigsFailed && !countsFailed && kpis.my_open_tasks != null && actionCountsKnown();
  const desk = useMemo(() => (deskKnown ? { waiting: attentionTotal, openTasks } : null), [deskKnown, attentionTotal, openTasks]);

  return { desk, sigs, sigsFailed, loadSigs, countsFailed, approvalsWaiting, allActionable, pendingSigs, attentionTotal, summary };
}

// Where Home goes to one column (style.css, .dk-main at 980px): the Time
// Clock card then leads under the greeting, full width, instead of heading
// the right column.
const ONE_COLUMN = '(max-width: 980px)';

// The greeting over a saved view's grid, with the same sentence as Home.
// A phone keeps the Time Clock card under it on every view (it has no left
// menu clock); a computer has that clock, and the card in Home's right column.
export function AttentionGreeting({ kpis, kpisError, notifications, right = null, menu = null }) {
  const { summary, desk } = useAttention({ kpis, kpisError, notifications });
  const oneColumn = useIsMobile(ONE_COLUMN);
  return (<>
    <DeskGreeting summary={summary} desk={desk} right={right} menu={menu} />
    {oneColumn && <div className="dk-tc-under"><HomeTimeClock /></div>}
  </>);
}


export default function DeskHome({ kpis = {}, kpisError = null, onRetryKpis, notifications = [], markRead, headerRight = null, headerMenu = null }) {
  const { can, myEmail } = useRole();
  const now = useNow();
  // `|| {}`: null outside NotificationProvider (render tests).
  const { openPanel } = useNotifications() || {};
  const oneColumn = useIsMobile(ONE_COLUMN);

  // Live extras: session state (the My-hours strip), pending signatures, team
  // KPIs (managers). All read-only, all existing endpoints, all safe to fail
  // quietly. DeskGreeting reads the same shared time status for its own chip
  // (lib/useTimeStatus - one request for both, and for the floating timer).
  const { status } = useTimeStatus();
  const { desk, sigs, sigsFailed, loadSigs, countsFailed, approvalsWaiting, allActionable, pendingSigs, attentionTotal, summary } =
    useAttention({ kpis, kpisError, notifications });
  const [teamKpis, setTeamKpis] = useState(null);
  const [whoIn, setWhoIn] = useState(false);   // the Clocked In Now sheet
  useEffect(() => {
    if (can('supervisor')) api.dashKpis('team').then(r => setTeamKpis(r?.kpis || null)).catch(() => {});
  }, [can]);
  const retryCounts = () => { if (countsFailed) onRetryKpis?.(); if (sigsFailed) loadSigs(); };

  const last = status?.lastPunch;
  // Stale open shift (clock-in >16h, server treats it as closed) reads as clocked out here too.
  const clockedIn = !!(last && last.kind !== 'out') && !status?.staleOpenShift;
  const elapsed = clockedIn && last?.at
    ? Math.max(0, Math.floor((now.getTime() - new Date(last.at + 'Z').getTime()) / 1000))
    : 0;

  // Approvals waiting on you come from the ONE count (approvals_inbox, the
  // same number as the Approvals tab's badge) - Home used to say "You're all
  // caught up" beside "Approvals 2" (phone review, 11/13/2026).
  const actionable = useMemo(() => allActionable.slice(0, 6), [allActionable]);

  // "Needs your attention": signatures first (hard blockers), then actionable
  // unread notifications.
  const queue = useMemo(() => {
    const rows = [];
    if (approvalsWaiting > 0) rows.push({
      key: 'approvals',
      pill: 'Approve', tone: 'orange',
      title: approvalsWaiting === 1 ? '1 Approval Waiting on You' : `${approvalsWaiting} Approvals Waiting on You`,
      sub: 'Approvals',
      time: '',
      go: () => navTo('dashboard', 'approvals'),
    });
    (sigs || []).slice(0, 3).forEach(s => rows.push({
      key: `sig-${s.partyId ?? s.id}`,
      pill: 'Sign', tone: 'green',
      title: s.title || 'Document awaiting your signature',
      sub: 'Nexus Sign · waiting on you',
      time: timeAgo(s.createdAt),
      go: () => navTo('myhr'),
    }));
    actionable.forEach(n => rows.push({
      key: `ntf-${n.id}`,
      pill: /approv|request/i.test(`${n.type} ${n.title}`) ? 'Approve'
        : /overdue|return/i.test(`${n.type} ${n.title}`) ? 'Overdue'
        : 'Review',
      tone: /overdue|reject|urgent|alert/i.test(`${n.type} ${n.title}`) ? 'red'
        : /approv|request/i.test(`${n.type} ${n.title}`) ? 'orange'
        : 'blue',
      title: n.title || 'Notification',
      // Bell bodies carry **bold** markers; this one-line preview is plain text.
      sub: (n.body || '').replace(/\*\*/g, ''),
      time: timeAgo(n.timestamp),
      go: () => { markRead?.(n.id); if (n.action?.view) navTo(n.action.view, n.action.sub); },
    }));
    return rows.slice(0, 7);
  }, [sigs, actionable, markRead, approvalsWaiting]);

  // The approvals row stands for every approval it counts.
  const hiddenCount = Math.max(0, attentionTotal - queue.length - (approvalsWaiting > 1 ? approvalsWaiting - 1 : 0));
  // Where the rest live: the bell holds every notification; signatures are
  // on My HR. Notifications left out first, since there are usually more.
  const hiddenNotifs = allActionable.length - queue.filter(r => r.key.startsWith('ntf-')).length;
  const viewAll = () => { if (hiddenNotifs > 0 && openPanel) openPanel(); else navTo('myhr'); };

  const counts = [
    // `value` stays undefined until /kpis (or the signature fetch) lands, so
    // the band shows a CountSkeleton there, never a placeholder 0.
    { label: 'Checked Out', value: kpis.my_checkouts, failed: countsFailed, tip: 'Checked-Out Items - with you right now', go: () => navTo('inventory', 'checkouts') },
    { label: 'Equipment', value: kpis.my_assignments, failed: countsFailed, tip: 'My Equipment - permanently assigned', go: () => navTo('inventory') },
    { label: 'To Sign', value: pendingSigs, failed: sigsFailed, tip: 'Signatures Needed - waiting on you', go: () => navTo('myhr') },
  ];

  return (
    <div className="dk-home">
      {/* ── Greeting + session ── */}
      <DeskGreeting summary={summary} desk={desk} right={headerRight} menu={headerMenu} />
      {oneColumn && <HomeTimeClock />}

      {/* ── Stat band + attention queue (left column) + rail ──
          The band lives in the left column with the queue (Neil,
          11/08/2026) so the rail starts level with it. */}
      <div className="dk-main">
        <div className="dk-col">
        <Stat i={1} label="Open Tasks" value={kpis.my_open_tasks} sub={myTasksFootnote(kpis) || 'Due soon or in progress'}
          tip={`Open Tasks - ${MY_TASKS_RULE}${myTasksFootnote(kpis) ? `. ${myTasksFootnote(kpis)}` : ''}`}
          chip="blue" Icon={CheckSquare} onGo={() => navTo('tasks')} links={counts} failed={countsFailed} onRetry={retryCounts} />
        <div className="dk-card dk-queue dk-rise" style={{ '--i': 2 }}>
          {/* No count badge, no "newest first" (Neil, 11/08/2026): the
              greeting already says how many need you. */}
          <div className="dk-pane-head">Needs Your Attention</div>
          {queue.length === 0 ? (
            <div className="dk-clear">
              <span className="dk-clear-icon"><CheckCircle2 size={22} /></span>
              <h3>You're All Caught Up</h3>
              <p>New approvals, signatures, and alerts will land here as they come in.</p>
            </div>
          ) : (<>
            {queue.map(row => (
              <button key={row.key} className="dk-queue-row" onClick={row.go}>
                <span className={`dk-pill dk-pill--${row.tone}`}>{row.pill}</span>
                <span className="dk-queue-body">
                  <span className="dk-queue-title">{row.title}</span>
                  {row.sub && <span className="dk-queue-sub">{row.sub}</span>}
                </span>
                {row.time && <span className="dk-queue-time">{row.time}</span>}
                <ChevronRight size={15} />
              </button>
            ))}
            <MoreRow count={hiddenCount} onClick={viewAll} label={`View All (${attentionTotal})`} />
          </>)}
        </div>
        </div>

        <div className="dk-rail">
          {!oneColumn && <HomeTimeClock />}
          {can('supervisor') && teamKpis && (
            <div className="dk-card dk-rise" style={{ '--i': 3 }}>
              <div className="dk-pane-head">Team Pulse</div>
              {/* Opens the list of who is on the clock, in place - it used to
                  land on the person's own Time Clock (Neil, 12/16/2026). */}
              <button className="dk-team-row" onClick={() => setWhoIn(true)} aria-haspopup="dialog">
                <span className="dk-dot dk-dot--up" /> Clocked In Now
                <b>{teamKpis.clocked_in_now ?? 0}</b>
              </button>
              {/* Managers approve purchases; a supervisor has none to open. */}
              {can('manager') && (
                <button className="dk-team-row" onClick={() => navTo('myhr', 'purchase')}>
                  Requisitions to Approve
                  <b className={teamKpis.pending_requisitions > 0 ? 'dk-hot' : ''}>{teamKpis.pending_requisitions ?? 0}</b>
                </button>
              )}
              <button className="dk-team-row" onClick={() => navTo('timeclock')}>
                Time Off to Review
                <b className={teamKpis.time_off_pending > 0 ? 'dk-hot' : ''}>{teamKpis.time_off_pending ?? 0}</b>
              </button>
            </div>
          )}
          {whoIn && <Suspense fallback={null}><ClockedInSheet onClose={() => setWhoIn(false)} /></Suspense>}

          {/* My hours - last 7 days from the timeStatus call already made above.
              Today's bar is solid brand; earlier days a lighter cobalt. */}
          {(() => {
            const days = status?.days || {};
            const off = now.getTimezoneOffset() * 60000;
            const series = [];
            for (let i = 6; i >= 0; i--) {
              const d = new Date(now.getTime() - off - i * 86400000);
              const key = d.toISOString().slice(0, 10);
              const local = new Date(d.getTime() + off);
              series.push({ key, date: local, min: days[key]?.workedMin || 0, wd: formatWeekday(local, 'short').slice(0, 2), today: i === 0 });
            }
            // Today's closed segments exclude the live session - add it so the
            // card agrees with the running timer (paused while on break).
            if (clockedIn && last?.kind !== 'break_start') series[6].min += Math.floor(elapsed / 60);
            const total = series.reduce((a, s) => a + s.min, 0);
            if (total === 0 && !clockedIn) return null;   // no time-clock use - skip the card
            const max = Math.max(480, ...series.map(s => s.min));
            const fmtH = (m) => `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
            return (
              <div className="dk-card dk-rise" style={{ '--i': 4 }}>
                <div className="dk-pane-head">My Hours <span className="dk-meta">last 7 days · {fmtH(total)}</span></div>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 88, padding: '14px 16px 10px' }}>
                  {series.map(s => (
                    <div key={s.key} title={`${formatDate(s.date)} - ${fmtH(s.min)}`}
                      style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: 5, minWidth: 0, height: '100%' }}>
                      <div style={{ width: '62%', maxWidth: 22, height: Math.max(s.min ? 6 : 3, (s.min / max) * 56), borderRadius: 99,
                        background: !s.min ? 'var(--mist)' : s.today ? 'var(--wk-brand)' : '#b9c4f4' }} />
                      <span style={{ fontSize: 11, fontWeight: s.today ? 700 : 500, color: s.today ? 'var(--wk-brand-ink)' : 'var(--wk-faint)' }}>{s.wd}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {/* The Quick Actions card is gone (Neil, 11/13/2026: "no longer
              needed") - the green bolt in the top header starts a task, a
              ticket or a request from every screen. */}

          <FavoritesCard myEmail={myEmail} />
        </div>
      </div>

    </div>
  );
}
