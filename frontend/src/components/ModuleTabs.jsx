import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Check, ChevronDown, ChevronRight, MoreHorizontal } from 'lucide-react';
import AnchoredMenu from './AnchoredMenu';
import TabInk from './TabInk';
import PageTrail, { tabLabelOf, useTrailInfo } from './PageTrail';
import { PHONE_QUERY } from '../lib/keys';
import ChangeFlash from './ChangeFlash';

/*
Module tab strip -> header center (Work OS shell, Jul 28).

Every module used to render its own `.scroll-tabs` strip inside the page body.
The Work OS shell moves that strip into the center of the top header
(Stella-style: breadcrumb left, module tabs center, actions right). Modules
keep OWNING their tab list - gating (per-tab role checks), labels, and the
activeSub wiring stay in the module. They just declare the strip through
<ModuleTabs> instead of rendering it inline:

    <ModuleTabs tabs={TABS} active={sub} onChange={onSubChange} />

tabs: [{ key, label, Icon?, badge?, hint?, count?, countTone? }] - Icon optional (Accounting's pills are
label-only); badge is an optional count pill (falsy hides it); count is a plain
number after the label, never a pill (opt-in, countTone 'red' for a call to act).

Oct 6 (Charmi and Neil, 10/04): a tab may carry `items: [{ key, label, Icon? }]`
- it then draws as a dropdown (Accounting's Dashboard > Overview / Cash /
Performance / Close). `active` stays the CHILD's key, so every existing sub
key and deep link keeps working; the group lights up when one of its items
is active and names that item beside its own label.

Oct 22 (Neil and Charmi, Accounting's bar - all opt-in, no other module
changes): an item may carry its own `items`, drawn as a row with an arrow
that opens a side flyout (Reports > Financial > Income Statement > T12, and
a flyout may hold its own); an item may carry `pageLabel`, its full name
where it stands alone, when its flyout name is short; a
tab may name a `landing` item that a click on the group opens (Dashboard ->
Overview); and `compactGroups` keeps the picked item's name OUT of the bar,
so choosing a page never widens it. `columns` (Operations' Revenue Management, 12/31/2026)
draws a group's own groups side by side under plain headings instead of as flyouts.

On desktop the strip renders in the module bar (ModuleBar below, drawn by the
shell under the top header). Below 900px the bar's tabs are hidden, so
<ModuleTabs> renders the classic in-page `.scroll-tabs` strip itself - phones
keep the swipeable tabs exactly where they were.

ONE page header (11/05/2026): every module reads the same way - the module's
name on the left, its tabs, its actions on the right, flat, one hairline under
it. The bar is ModuleBar, in the top header since 11/06/2026, and it carries
navigation only. A module's page-level buttons go through <ModuleActions> (a
portal into ModuleActionsSlot, the right end of the page's first row;
rendered in place when no shell is around, as in a unit test). Tasks keeps
its own buttons bar (`.nx-primary-bar`); Tickets keeps Create in its toolbar.
*/

const HeaderTabsContext = createContext(null);

export function HeaderTabsProvider({ children }) {
  const [entry, setEntry] = useState(null); // { tabs, active, onChange }
  const [actionsEl, setActionsEl] = useState(null); // ModuleActionsSlot, for <ModuleActions>
  return (
    <HeaderTabsContext.Provider value={{ entry, setEntry, actionsEl, setActionsEl }}>
      {children}
    </HeaderTabsContext.Provider>
  );
}

// A module's page-level actions (Add Person, Add Asset, a search box), drawn
// at the right end of the page's first row (ModuleActionsSlot). Outside the shell (no provider) they
// render where they stand, so a module rendered alone still shows them.
export function ModuleActions({ children }) {
  const ctx = useContext(HeaderTabsContext);
  if (!ctx) return children;
  return ctx.actionsEl ? createPortal(children, ctx.actionsEl) : null;
}

// Phones (<= 900px) have no bar in the header; they keep the in-page strip.
export function useNarrow() {
  const q = () => !!window.matchMedia?.(PHONE_QUERY).matches;
  const [narrow, setNarrow] = useState(q);
  useEffect(() => {
    const m = window.matchMedia?.(PHONE_QUERY);
    if (!m?.addEventListener) return undefined;
    const on = () => setNarrow(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

// The module bar (11/05/2026), in the top header on a computer (Neil,
// 11/06/2026: "on the top navigation bar instead of on the page"): the
// module's name (the page trail, with the pages above a record when there are
// any) and its published tabs - NAVIGATION ONLY. A module's buttons never ride
// the top bar (Neil, 11/06/2026: "I do not like any action buttons being on
// the top navigation bar"); they go in ModuleActionsSlot, inside the page. A
// module with a single tab shows no strip: the tab would only repeat its name.
//
// Back (Neil, 11/06/2026, option C of https://claude.ai/artifact/2KSQ3Hev8bFw8G7LTZmzAf):
// a small "<- Operations" line ABOVE the module's name says where Back goes,
// at no width. `back` = { label, view, onBack } from the shell; `nameRef` gets this
// page's own name (the lit tab, else the module) so the shell can stamp it on
// the next history entry for a move inside the module.
export function ModuleBar({ back = null, nameRef = null }) {
  const { entry } = useContext(HeaderTabsContext) || {};
  const narrow = useNarrow();
  const trail = useTrailInfo();
  const pageName = (entry?.tabs?.length > 1 && tabLabelOf(entry.tabs, entry.active)) || trail?.label || '';
  useEffect(() => { if (nameRef) nameRef.current = pageName; });
  if (narrow || (!entry && !back)) return null;
  // A record opened from inside its own module names the page above it
  // ("Portfolio", the trail's last part), never the module you are in - a
  // module that opens records in its own state has already drawn the record
  // when the move is stamped.
  const crumbs = trail?.crumbs || [];
  const inModule = back && trail && (back.view ? back.view === trail.view : back.label === trail.label);
  const backLabel = inModule && crumbs.length ? crumbs[crumbs.length - 1].label : back?.label;
  return (
    <div className="module-bar module-bar--header" data-tour="module-bar">
      <div className="module-bar-name">
        {back && (
          <button type="button" className="module-bar-back" onClick={back.onBack}
            title={backLabel ? `Back to ${backLabel}` : 'Back'} aria-label={backLabel ? `Back to ${backLabel}` : 'Back'}>
            <ArrowLeft size={12} strokeWidth={2.4} aria-hidden="true" />
            <span>{backLabel || 'Back'}</span>
          </button>
        )}
        <PageTrail className="page-trail--bar" standalone />
      </div>
      <div className="module-bar-tabs">
        {entry?.tabs.length > 1 && <HeaderStrip entry={entry} measured />}
      </div>
    </div>
  );
}

// Where <ModuleActions> land: the right end of a row at the top of the page,
// at every width, drawn by the shell inside the viewport. Hidden when empty.
export function ModuleActionsSlot() {
  const { setActionsEl } = useContext(HeaderTabsContext) || {};
  return <div className="module-actions-row" ref={setActionsEl} />;
}

// A plain number after a tab's label (Asset Management, 11/17/2026: "Maintenance 12",
// "Dates 10" in red) - opt-in through a tab's `count` (and `countTone: 'red'`). No pill,
// no box: the number is words. Every other module's tabs are drawn exactly as before.
function TabCount({ count, tone }) {
  if (!count) return null;
  return (
    <span className="hdr-tab-count" style={{ marginLeft: 6, fontSize: 12, fontWeight: tone === 'red' ? 600 : 500, fontVariantNumeric: 'tabular-nums', color: tone === 'red' ? 'hsl(var(--color-red))' : 'var(--text-muted)' }}>
      {count}
    </span>
  );
}

// The published tab strip itself: a plain strip, or the measured one with a
// More dropdown - always measured in the top header, which it shares with
// the search and the account menu.
function HeaderStrip({ entry, measured = false }) {
  const pick = (k) => entry.onChange(k);
  const ink = <TabInk key={entry.tabs.map((t) => t.key).join('|')} active={entry.active} variant="line" />;
  if (entry.overflow || measured) {
    // People's dropdown tabs keep only their own label in the bar (11/03/2026);
    // the others name their picked item as they do in the plain strip.
    const compact = !!(entry.overflow || entry.compactGroups);
    const renderTab = ({ key, label, Icon, badge, items, landing, tone, count, countTone, columns }, probe) => {
      if (items && !probe) {
        return <TabGroupButton key={key} tab={{ key, label, Icon, items, landing, badge, count, countTone, columns }} active={entry.active} className="hdr-tab" compact={compact} onSelect={pick} />;
      }
      // The probe measures what the group button will show, picked item included.
      const cur = items && !compact ? findItem(items, entry.active) : null;
      return (
        <button key={key} type="button" tabIndex={probe ? -1 : undefined}
          className={`hdr-tab${!probe && entry.active === key ? ' active' : ''}`}
          aria-current={!probe && entry.active === key ? 'page' : undefined} onMouseEnter={probe ? undefined : () => pointAt(key)}
          onClick={probe ? undefined : () => pick(key)}>
          {Icon && <Icon size={16} strokeWidth={2} />}
          <span>{label}</span>
          {cur && nameOf(cur) !== label && <span className="tab-group-current">{nameOf(cur)}</span>}
          {badge > 0 && <span className={`hdr-tab-badge${tone === 'alarm' ? ' hdr-tab-badge--alarm' : ''}`}>{badge}<ChangeFlash value={badge} /></span>}
          <TabCount count={count} tone={countTone} />
          {items && <ChevronDown size={14} className="tab-group-caret" />}
        </button>
      );
    };
    return <HeaderOverflowTabs entry={entry} ink={ink} onPick={pick} compact={!!entry.compactGroups} renderTab={renderTab} />;
  }
  return (
    <nav className={`hdr-tabs${entry.compactGroups ? ' hdr-tabs--compact' : ''}`} aria-label="Module sections" data-tour="module-tabs">
      {ink}
      {entry.tabs.map(({ key, label, Icon, badge, items, landing, tone, count, countTone }) => (items ? (
        <TabGroupButton key={key} tab={{ key, label, Icon, items, landing, count, countTone }} active={entry.active} className="hdr-tab" compact={!!entry.compactGroups} onSelect={pick} />
      ) : (
        <button key={key} type="button"
          className={`hdr-tab${entry.active === key ? ' active' : ''}`}
          aria-current={entry.active === key ? 'page' : undefined} onMouseEnter={() => pointAt(key)}
          onClick={() => pick(key)}>
          {Icon && <Icon size={16} strokeWidth={2} />}
          <span>{label}</span>
          {badge > 0 && <span className={`hdr-tab-badge${tone === 'alarm' ? ' hdr-tab-badge--alarm' : ''}`}>{badge}<ChangeFlash value={badge} /></span>}
          <TabCount count={count} tone={countTone} />
        </button>
      )))}
    </nav>
  );
}

// The currently published strip, or null (-> no module bar). The top header
// reads it only for the screen-reader page name (syncTitle).
export function useHeaderTabs() {
  return useContext(HeaderTabsContext)?.entry ?? null;
}

// mobileInline=false suppresses the <=900px in-page fallback for modules that
// already have their own phone chrome (e.g. Item Management's bottom bar).
// syncTitle: opt-in per module (Time Clock, Aug 31) - when true, TopHeader's
// breadcrumb shows the active tab's `title` (falling back to its `label`)
// instead of the module's own name, so switching tabs actually renames the
// page instead of leaving every tab reading as the module's landing tab.
// Off by default: most modules (Documents, IT, ...) deliberately keep their
// own name in the breadcrumb across tabs, and this must not change that.
//
// inline=true keeps the strip IN THE PAGE at every width and publishes nothing
// to the header, so the module can place its own tabs (the Task module renders
// them in its own bar, below the header, rather than in the header centre).
// Publishing is skipped rather than ignored: a module that draws its own strip
// and also published one would show the same tabs twice on desktop. It makes
// syncTitle moot for that module - nothing is published for TopHeader to read.
//
// compactGroups=true (Accounting, Oct 22): a dropdown tab shows only its own
// label, never "Dashboard · Overview".
//
// overflow=true (People, Oct 27 2026): the header strip shows the tabs that
// fit and folds the rest into a "More" dropdown (HeaderOverflowTabs below),
// instead of scrolling them out of sight with no scrollbar. Opt-in - every
// other module's strip is untouched. Phones keep the swipeable strip.
export default function ModuleTabs({ tabs, active, onChange, mobileInline = true, syncTitle = false, inline = false, compactGroups = false, overflow = false }) {
  const ctx = useContext(HeaderTabsContext);
  const setEntry = inline ? null : ctx?.setEntry;

  // onChange is almost always a fresh closure each render - keep it in a ref
  // so publishing only re-fires when the tab set or selection actually change.
  // (Written in an effect, not during render: clicks read it at event time,
  // long after commit, so post-render assignment is equivalent and lint-clean.)
  const onChangeRef = useRef(onChange);
  useEffect(() => { onChangeRef.current = onChange; });

  const itemsSig = (items) => (items ? ` [${items.map(i => `${i.key}:${i.label}${itemsSig(i.items)}`).join(',')}]` : '');
  const signature = tabs.map(t => `${t.key} ${t.label} ${t.title ?? ''} ${t.badge ?? ''}${t.count ? ` #${t.count}${t.countTone || ''}` : ''}${t.landing ? ` >${t.landing}` : ''}${itemsSig(t.items)}`).join('|');
  useEffect(() => {
    if (!setEntry) return;
    setEntry({ tabs, active, syncTitle, compactGroups, overflow, onChange: key => onChangeRef.current?.(key) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setEntry, signature, active, syncTitle, compactGroups, overflow]);

  useEffect(() => {
    if (!setEntry) return;
    return () => setEntry(null); // leaving the module empties the header slot
  }, [setEntry]);

  // The tab you are on is always in view (phone review, 11/13/2026): a strip
  // wider than the screen used to keep its start, so Offboarding, Runs or a
  // Workforce Analytics tab sat past the right edge and nothing on screen
  // said where you were. Only the strip scrolls - never the page.
  const stripRef = useRef(null);
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    const on = strip.querySelector('.active, [aria-current="page"], [aria-selected="true"]');
    if (!on) return;
    const pad = 24;
    const left = on.offsetLeft - strip.offsetLeft;
    const right = left + on.offsetWidth;
    if (left - pad < strip.scrollLeft) strip.scrollLeft = Math.max(0, left - pad);
    else if (right + pad > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right + pad - strip.clientWidth;
  }, [active, signature]);

  // <=900px fallback - same markup contract as the old in-page strips.
  // No tabs (Asset Management's portfolio publishes only to get the bar), or
  // one that would only repeat the module's name (Help Center): no strip.
  if ((!inline && !mobileInline) || tabs.length < 2) return null;
  return (
    <div ref={stripRef} className={`scroll-tabs module-tabs-inline${inline ? ' module-tabs-inline--always' : ''}`}>
      <TabInk key={signature} active={active} variant="line" />
      {tabs.map(({ key, label, Icon, badge, items, landing, tone, count, countTone, columns }) => (items ? (
        <TabGroupButton key={key} tab={{ key, label, Icon, items, landing, count, countTone, columns }} active={active} onSelect={(k) => onChange?.(k)} className="module-tab-inline-btn" iconSize={16} compact={compactGroups} />
      ) : (
        <button
          key={key}
          className={`module-tab-inline-btn${active === key ? ' active' : ''}`}
          onClick={() => onChange?.(key)}
        >
          {Icon && <Icon size={16} />} {label}
          {/* tone: 'alarm' (Tickets, 10/31/2026) - a count that is a call to
              act (tickets nobody owns) in amber; every other count stays quiet. */}
          {badge > 0 && <span className={`hdr-tab-badge${tone === 'alarm' ? ' hdr-tab-badge--alarm' : ''}`}>{badge}<ChangeFlash value={badge} /></span>}
          <TabCount count={count} tone={countTone} />
        </button>
      )))}
    </div>
  );
}

/** Does this list of items (flyouts included) hold the key `active`? */
const holds = (items, active) => !!items?.some((i) => i.key === active || holds(i.items, active));
/** Is `active` this tab, or one of its dropdown items? */
const tabIsActive = (tab, active) => tab.key === active || holds(tab.items, active);
/** An item's name where it stands alone (the lit tab, More): its `pageLabel`
 *  when it has one - a short name inside a flyout ("Last 12 Months" under
 *  Income Statement) - else its label. */
const nameOf = (it) => it?.pageLabel || it?.label;
/** The item `active` names, however deep in the flyouts. */
const findItem = (items, active) => {
  for (const i of items || []) {
    if (i.key === active) return i;
    const hit = findItem(i.items, active);
    if (hit) return hit;
  }
  return null;
};

// The lifted menu shadow every header / module-bar menu shares (style.css --shadow-menu, 11/16/2026).
const MENU_STYLE = { background: 'var(--bg-card, #fff)', border: '1px solid transparent', borderRadius: 10, boxShadow: 'var(--shadow-menu)', padding: 4, display: 'grid', gap: 1 };
const rowStyle = (sel, on = sel) => ({ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, padding: '8px 12px', border: 'none', borderRadius: 7, background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'none', color: on ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-primary)', font: 'inherit', fontSize: 13, fontWeight: on ? 700 : 500, textAlign: 'left', cursor: 'pointer', whiteSpace: 'nowrap' });

// A dropdown worked from the keyboard (11/17/2026: Enter opened the menu and
// left focus on the tab, with no way into the rows). Opened with Enter, Space
// or the Down arrow, focus goes to the first row; Up / Down walk the rows,
// Home / End jump to the ends, Right opens a flyout and Left closes it, Tab
// closes the menu, and a pick returns focus to the tab. Escape is
// AnchoredMenu's own: it closes the top menu and returns focus to what opened
// it. A pointer never moves focus - `keys` is set by the key that opened it.
const firstRow = (menuId) => document.getElementById(menuId)?.querySelector('[role="menuitem"]');
function rowKeys(e) {
  if (e.defaultPrevented) return;   // a flyout's own rows already took it
  const menu = e.target.closest?.('[role="menu"]');
  const rows = menu ? [...menu.querySelectorAll('[role="menuitem"]')] : [];
  if (!rows.length) return;
  const at = rows.indexOf(e.target);
  const to = e.key === 'ArrowDown' ? rows[(at + 1) % rows.length]
    : e.key === 'ArrowUp' ? rows[at <= 0 ? rows.length - 1 : at - 1]
      : e.key === 'Home' ? rows[0]
        : e.key === 'End' ? rows[rows.length - 1] : null;
  if (!to) return;
  e.preventDefault();
  to.focus();
}

// A tab with a dropdown (Oct 6). The menu is portaled (AnchoredMenu): the
// header strip scrolls sideways, and a scroller would clip a menu drawn
// inside it. Used by the header strip (TopHeader) and the phone strip above,
// each passing its own button class so it looks like its neighbors.
//
// With one menu open, pointing at the next tab moves to its menu (12/31/2026),
// as a menu bar does; `openTab` is the one that is open. A click on a tab whose
// menu the pointer just opened keeps it open - it used to be a second click.
let openTab = null;
export function TabGroupButton({ tab, active, onSelect, className, iconSize = 16, compact = false }) {
  const [open, setOpen] = useState(false);
  const btn = useRef(null);
  const menuId = useId();
  const keys = useRef(false);
  const pointed = useRef(false);
  useEffect(() => { if (open && keys.current) firstRow(menuId)?.focus(); }, [open, menuId]);
  useEffect(() => {
    if (!open) return undefined;
    const me = { close: () => setOpen(false) };
    openTab = me;
    return () => { if (openTab === me) openTab = null; };
  }, [open]);
  const { label, Icon, items, landing } = tab;   // tab.columns: its groups stand side by side, every page one click away
  const on = tabIsActive(tab, active);
  const current = compact ? null : findItem(items, active);
  const pick = (key) => { setOpen(false); if (keys.current) btn.current?.focus(); onSelect?.(key); };
  return (
    <>
      <button ref={btn} type="button" className={`${className}${on ? ' active' : ''}`} aria-haspopup="menu" aria-expanded={open}
        aria-current={on ? 'page' : undefined}
        onPointerDown={() => { keys.current = false; }}
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch' || open || !openTab) return;
          openTab.close();
          keys.current = false; pointed.current = true;
          setOpen(true);
        }}
        onPointerLeave={() => { pointed.current = false; }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') { keys.current = true; pointed.current = false; }
          else if (e.key === 'ArrowDown') { e.preventDefault(); keys.current = true; if (open) firstRow(menuId)?.focus(); else setOpen(true); }
        }}
        onClick={() => {
          // A group with a landing item opens it on the first click (Oct 22,
          // Neil: Dashboard comes up on Overview); the menu still opens.
          if (landing && !on) onSelect?.(landing);
          const keep = pointed.current;
          pointed.current = false;
          setOpen((v) => keep || !v);
        }}>
        {Icon && <Icon size={iconSize} strokeWidth={2} />}
        <span>{label}</span>
        {current && nameOf(current) !== label && <span className="tab-group-current">{nameOf(current)}</span>}
        {tab.badge > 0 && <span className="hdr-tab-badge">{tab.badge}<ChangeFlash value={tab.badge} /></span>}
        {/* A dropdown's plain number (Tickets' Other Queues, 12/05/2026) - the same opt-in as a tab's. */}
        <TabCount count={tab.count} tone={tab.countTone} />
        <ChevronDown size={14} className="tab-group-caret" style={{ opacity: 0.7, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />
      </button>
      <AnchoredMenu anchorRef={btn} open={open} onClose={() => setOpen(false)} minWidth={200} aria-label={label} style={MENU_STYLE}
        id={menuId} onKeyDown={(e) => { if (e.key === 'Tab') { btn.current?.focus(); setOpen(false); } else rowKeys(e); }}>
        {tab.columns ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, padding: 8 }}>
            {items.map((g) => (
              <div key={g.key} role="group" aria-label={g.items ? g.label : 'More'} style={{ minWidth: 200 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', padding: '4px 12px 6px' }}>{g.items ? g.label : 'More'}</div>
                <div style={{ display: 'grid', gridTemplateRows: `repeat(${Math.min(6, (g.items || [g]).length)}, auto)`, gridAutoFlow: 'column', columnGap: 4 }}>
                  <MenuRows items={g.items || [g]} active={active} onPick={pick} />
                </div>
              </div>
            ))}
          </div>
        ) : <MenuRows items={items} active={active} onPick={pick} />}
      </AnchoredMenu>
    </>
  );
}

// The rows of a dropdown. An item with `items` is a row with an arrow whose
// flyout opens beside it, on hover, click or the right arrow key; pointing at
// any other row closes it (Oct 22, Neil: "an arrow here and it pops out and
// you get a secondary menu on the side").
//
// Any other row - plain, or with a flyout of its own - takes over only once the
// pointer rests on it (12/10/2026, and 12/31/2026 for rows with a flyout): the
// way to a lower row of a flyout crosses the rows under its own, and the first
// one crossed used to swap the flyout away. Moving on toward the flyout starts
// the wait again, so a slow hand gets there too; a click never waits.
const FLYOUT_GRACE_MS = 250;
function MenuRows({ items, active, onPick }) {
  const [flyout, setFlyout] = useState(null);
  const waiting = useRef(null);
  const keep = () => { clearTimeout(waiting.current?.id); waiting.current = null; };
  useEffect(() => keep, []);
  const soon = (to) => { keep(); waiting.current = { to, id: setTimeout(() => { waiting.current = null; setFlyout(to); }, FLYOUT_GRACE_MS) }; };
  const point = (to) => { if (flyout && flyout !== to) soon(to); else { keep(); setFlyout(to); } };
  const toward = (e) => { if (waiting.current && e.movementX > 0) soon(waiting.current.to); };
  return items.map((it) => (it.items ? (
    <FlyoutRow key={it.key} item={it} active={active} onPick={onPick} open={flyout === it.key} onKeep={keep}
      onPoint={() => point(it.key)} onToward={toward} onOpen={() => { keep(); setFlyout(it.key); }} onClose={() => { keep(); setFlyout((k) => (k === it.key ? null : k)); }} />
  ) : (
    <button key={it.key} type="button" role="menuitem" aria-current={it.key === active ? 'page' : undefined}
      onMouseEnter={() => { pointAt(it.key); if (flyout) soon(null); }} onMouseMove={toward} onClick={() => onPick(it.key)} style={rowStyle(it.key === active)}>
      {it.Icon ? <it.Icon size={15} /> : null}
      <span style={{ flex: 1 }}>{it.label}</span>
      {/* hint: a muted code after the name (Accounting's journals, 11/11/2026). */}
      {it.hint ? <span aria-hidden="true" style={{ color: 'var(--text-muted)', fontSize: 11, marginLeft: 12 }}>{it.hint}</span> : null}
      {it.badge > 0 ? <span className="hdr-tab-badge">{it.badge}<ChangeFlash value={it.badge} /></span> : null}
      {it.key === active ? <Check size={14} /> : null}
    </button>
  )));
}

/** Somebody points at a tab: a module that can read ahead listens (Accounting, lib/ledgerKeep.js). */
const pointAt = (key) => window.dispatchEvent(new CustomEvent('nexus:tab-point', { detail: { key } }));

function FlyoutRow({ item, active, onPick, open, onOpen, onClose, onKeep, onPoint, onToward }) {
  const row = useRef(null);
  const menuId = useId();
  const keys = useRef(false);
  useEffect(() => { if (open && keys.current) firstRow(menuId)?.focus(); }, [open, menuId]);
  const on = holds(item.items, active);
  return (
    <>
      <button ref={row} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open}
        onMouseEnter={() => { keys.current = false; onPoint(); }} onMouseMove={onToward} onPointerDown={() => { keys.current = false; }}
        onClick={() => { if (open && keys.current) firstRow(menuId)?.focus(); onOpen(); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') keys.current = true;
          else if (e.key === 'ArrowRight') { e.preventDefault(); keys.current = true; if (open) firstRow(menuId)?.focus(); else onOpen(); }
        }}
        style={{ ...rowStyle(false, on), fontWeight: on ? 700 : 500 }}>
        {item.Icon ? <item.Icon size={15} /> : null}
        <span style={{ flex: 1 }}>{item.label}</span>
        <ChevronRight size={14} style={{ opacity: 0.7 }} />
      </button>
      <AnchoredMenu anchorRef={row} open={open} onClose={onClose} side="right" minWidth={200} aria-label={item.label} style={MENU_STYLE}
        id={menuId} onMouseEnter={onKeep} onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); onClose(); row.current?.focus(); } else rowKeys(e);
        }}>
        <MenuRows items={item.items} active={active} onPick={onPick} />
      </AnchoredMenu>
    </>
  );
}

const foldedCount = (list) => {
  const red = list.filter((t) => Number(t.count) && t.countTone === 'red');
  return { n: (red.length ? red : list).reduce((s, t) => s + (Number(t.count) || 0), 0), red: red.length > 0 };
};
/** The count More would need the most room for, whichever tabs end up folded. */
const widestCount = (tabs) => {
  const all = tabs.map((_, i) => foldedCount(tabs.slice(i)));
  const top = all.reduce((m, c) => (c.n > m.n ? c : m), { n: 0, red: false });
  return { count: top.n, tone: top.red ? 'red' : undefined };
};

// The header strip with a "More" overflow (overflow=true, People, Oct 27
// 2026). It measures every tab's natural width in an invisible copy of the
// strip, shows as many as fit the header center (leaving room for More) and
// lists the rest in the More dropdown, re-measuring when the window, the
// sidebar or a badge changes the room. An active tab inside More lights More
// up (TabInk follows it) and carries the check in its menu; the hidden tabs'
// counts add up on More.
export function HeaderOverflowTabs({ entry, onPick, renderTab, ink, compact = false }) {
  const { tabs, active } = entry;
  const measure = useRef(null);
  const [fit, setFit] = useState(tabs.length);
  // The active key is in it: a group tab names its picked item, so its width moves.
  const sig = `${active}|` + tabs.map((t) => `${t.key}:${t.label}:${t.badge ?? ''}:${t.count ?? ''}`).join('|');
  useLayoutEffect(() => {
    const box = measure.current;
    const host = box?.parentElement;
    if (!box || !host) return undefined;
    const calc = () => {
      const widths = [...box.children].map((c) => c.getBoundingClientRect().width);
      const more = widths.pop();      // the last probe is the More button
      const room = host.clientWidth;
      if (!room) return;              // not laid out (the header center is hidden on phones)
      const gap = 2;
      const all = widths.reduce((s, w) => s + w, 0) + gap * Math.max(0, widths.length - 1);
      if (all <= room) { setFit(widths.length); return; }
      let used = more;
      let k = 0;
      while (k < widths.length && used + gap + widths[k] <= room) { used += gap + widths[k]; k += 1; }
      setFit(Math.max(1, k));
    };
    calc();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(calc);
    ro.observe(host);
    ro.observe(box);
    return () => ro.disconnect();
  }, [sig]);
  const shown = fit >= tabs.length ? tabs : tabs.slice(0, fit);
  const rest = fit >= tabs.length ? [] : tabs.slice(fit);
  const restBadge = rest.reduce((s, t) => s + (Number(t.badge) || 0), 0);
  // Plain counts folded into More: the red ones alone when any is red - open tickets added to
  // dates passed was a number that meant neither (12/27/2026).
  const { n: restCount, red: restRed } = foldedCount(rest);
  // The tab you are on, when it is folded into More (12/09/2026): More names it
  // ("More · Filing & Sorting") - a page no longer repeats its tab's name as a
  // title, so with the tab folded away nothing else on screen would say it.
  const folded = rest.find((t) => tabIsActive(t, active));
  const foldedLabel = folded ? (nameOf(findItem(folded.items, active)) || folded.label) : '';
  return (
    <>
      <div ref={measure} className="hdr-tabs hdr-tabs-measure" aria-hidden="true">
        {tabs.map((t) => renderTab(t, true))}
        <button type="button" className="hdr-tab" tabIndex={-1}>
          <MoreHorizontal size={16} strokeWidth={2} /><span>More</span>
          {foldedLabel && <span className="tab-group-current">{foldedLabel}</span>}
          {/* More carries the count of what it hides, so it is measured with one: without it
              "More 109" was wider than its room and the header cut the number off. */}
          <TabCount {...widestCount(tabs)} />
          <ChevronDown size={14} />
        </button>
      </div>
      <nav className={`hdr-tabs${compact ? ' hdr-tabs--compact' : ''}`} aria-label="Module sections" data-tour="module-tabs">
        {ink}
        {shown.map((t) => renderTab(t, false))}
        {rest.length > 0 && (
          <TabGroupButton key="__more" className="hdr-tab" compact={!folded} onSelect={onPick} active={active}
            tab={{ key: '__more', label: 'More', Icon: MoreHorizontal, badge: restBadge,
              // Naming the open tab, More shows that tab's own count - never another's beside its name.
              count: folded ? folded.count : restCount, countTone: (folded ? folded.countTone === 'red' : restRed) ? 'red' : undefined,
              items: rest.map(({ key, label, Icon, badge, items, count }) => ({ key, label, Icon, badge, items, ...(count ? { hint: String(count) } : {}) })) }} />
        )}
      </nav>
    </>
  );
}
