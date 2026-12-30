// Task Module - shared UI atoms (inline-styled to match the export's light theme).
import { useEffect, useLayoutEffect, useState, useRef, useId, useContext } from 'react';
import { LayerLift } from '../lib/layerLift';
import { isBypassing, confirmDiscard, dialogIsDirty, noteEdit } from '../lib/dialogGuard';
import { useExit, MOTION } from '../lib/motion';
import { useSheetStack, useSheetEntering, SHEET_SHADOW, SHEET_EDGE } from '../lib/sheetStack';
import { createPortal } from 'react-dom';
import { X, Check, ChevronDown, ChevronLeft, ChevronRight, Plus,
  ListTree, MessageSquare, Paperclip, Download, CalendarDays, UserPlus, Repeat,
  LayoutGrid, List, FileText, Sheet, AudioLines, PenTool } from 'lucide-react';
import { api } from '../api';
import { NX, FONT, colorForKey, initialsOf, btn, STATUS_META, input as inputStyle } from './theme';
import { fmtDate, dueWords, quickDays, teamInProject, teamProjectIds, isAudioAttachment } from './lib';
import { rootZoom } from '../lib/utils';
import AnchoredMenu from '../components/AnchoredMenu';
import { matchPeople } from '../lib/peopleSearch';
import { recentRows, noteRecentPerson } from '../lib/recentPeople';
import { useListNav, openPickerOnKey, caretToEnd, focusNextField } from '../lib/listNav';
import { useTasks } from './TasksContext';
import PersonHover from '../components/PersonHoverCard';
// Photos live in lib/peoplePhotos so the header avatar shares this one cache.
import { usePhotoMap } from '../lib/peoplePhotos';
import { useIsMobile } from '../lib/useIsMobile';
import { useVisualViewport, readVisualViewport } from '../lib/useVisualViewport';
import { useScrollLock } from '../lib/useScrollLock';
import { useDialogFocus, dialogKeyDown, trapTab, focusables } from '../lib/useDialogFocus';
import { useBackToClose } from '../lib/useBackToClose';
import { toDownloadUrl } from '../lib/storageView';
import { canMarkUp, isPdfSource, markupSource, openMarkup } from '../lib/markup';
import { frequentRows } from './frequentPeople';
import TeamPicks, { pickableTeams, firstTeamPick, toggleRoster } from './teamPicks';
import { StatusLabel, PrioritySignal } from '../components/StatusLabel';
import { formatDate, formatHHMM } from '../lib/datetime';

// `card={false}` opts a call site out of the hover card - for avatars that are
// already inside an interactive row (menu items, pickers), where a second click
// target and a floating card would fight the control they sit in.
// `ground` (12/12/2026): a caller's own initials color - the Tickets desk
// passes its calm grounds (tickets/Face.jsx) so one person is one color on
// the list and inside the ticket.
export function Avatar({ email, name, size = 26, card = true, ground = '' }) {
  const photos = usePhotoMap();
  const label = name || email || '';
  const photo = email ? photos[email.toLowerCase()] : '';
  const img = photo ? (
    <img src={photo} alt={label} title={card ? undefined : label} data-avatar="" style={{
      width: size, height: size, borderRadius: '50%', flexShrink: 0, objectFit: 'cover', display: 'inline-block',
    }} />
  ) : (
    <div title={card ? undefined : label} data-avatar="" style={{
      width: size, height: size, borderRadius: '50%', flexShrink: 0,
      background: ground || colorForKey(email || label), color: '#fff',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      fontSize: size * 0.4, fontWeight: 700,
    }}>{initialsOf(label)}</div>
  );
  // The card carries the name itself, so the native title tooltip is dropped
  // when it is on - two overlapping tooltips otherwise.
  return <PersonHover email={email} name={label} disabled={!card}>{img}</PersonHover>;
}

// A person named inside a line of text ("Approved by <face> Sahil Shah on
// ..."): the standard Avatar, then the name, kept on the text's baseline.
// `children` replaces the name when the caller styles it (bold, a link).
export function AvatarName({ email, name, size = 18, card = true, children, style }) {
  const label = name || email || '';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, verticalAlign: 'middle', maxWidth: '100%', ...style }}>
      <Avatar email={email} name={label} size={size} card={card} />
      {children ?? label}
    </span>
  );
}

// Soft labels (Oct 14 2026) - see components/StatusLabel.jsx.
export function StatusChip({ status, size }) {
  // Reflect custom statuses (Manage → Custom Statuses) in addition to built-ins.
  const { statusMeta } = useTasks();
  const m = statusMeta?.[status] || STATUS_META[status] || { label: status, color: '#64748b' };
  return <StatusLabel label={m.label} color={m.color} size={size} />;
}
export function PriorityChip({ priority }) {
  return <PrioritySignal priority={priority} />;
}

// Single floating "+" action, styled like the create segment of MobileTaskBar
// (bottom-center pill), for mobile pages that only need one action - no
// filter/view segments. Replaces an inline header "+" so it stays reachable
// one-thumb while scrolled, matching the Task pages' mobile pattern.
export function MobileFab({ onClick, title = 'Create' }) {
  return (
    <button onClick={onClick} title={title} aria-label={title} style={{
      // Every caller (ProjectsView/PortfoliosView/TemplatesView) lives inside
      // the Task module, which now always shows its own bottom tab bar on
      // mobile (MobileNav.jsx's TASK_ACTIONS) - float above it, same as
      // MobileTaskBar.jsx's identical offset.
      position: 'fixed', left: '50%', bottom: 'calc(64px + env(safe-area-inset-bottom) + 18px)', transform: 'translateX(-50%)',
      width: 58, height: 52, borderRadius: 16, border: `1px solid ${NX.border}`,
      background: NX.primary, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center',
      boxShadow: '0 10px 30px rgba(0,0,0,0.22)', zIndex: 2500, cursor: 'pointer', fontFamily: FONT,
    }}><Plus size={22} /></button>
  );
}

export function EmptyState({ icon: Icon, title, hint }) {
  return (
    <div style={{ textAlign: 'center', padding: '56px 20px', color: NX.dim }}>
      {Icon && <Icon size={34} style={{ color: NX.faint, marginBottom: 12 }} />}
      <div style={{ fontSize: 15, fontWeight: 600, color: NX.ink }}>{title}</div>
      {hint && <div style={{ fontSize: 13, marginTop: 5 }}>{hint}</div>}
    </div>
  );
}

// Escape belongs to the TOPMOST layer only (Oct 2026 ticket review). Every
// Modal used to listen on window, so Escape in a dialog stacked over the
// ticket drawer (Resolve, a linked task) closed BOTH. Each layer takes a
// number at first render - render order is parent before child and older
// before newer, so the highest live number is the one on top, even when a
// parent and a child mount in the same commit (where effect order would say
// the opposite). A key event something else already handled (the app's
// dialog host calls preventDefault) is left alone too.
let escapeLayerSeq = 0;
const escapeLayers = new Set();
function isTopEscapeLayer(id) {
  let top = -1;
  for (const n of escapeLayers) if (n > top) top = n;
  return id === top;
}
// onEscape(e) runs only for the layer on top. `active` false takes the layer
// out of the stack (an overlay that stays mounted while hidden).
// `capture` (11/17/2026): a popover over a layer - the calendar, the Share
// dialog's role menu - hears its Escape in the capture phase and stops it
// there, the way SelectMenu and AnchoredMenu do, so the sheet around it never
// gets the key, whatever that sheet listens with. It sits in the same stack:
// a calendar opened from a calendar closes first, and the sheet under either
// is not on top while one is open.
export function useEscapeLayer(onEscape, active = true, capture = false) {
  const [id] = useState(() => { escapeLayerSeq += 1; return escapeLayerSeq; });
  const cb = useRef(onEscape);
  useEffect(() => { cb.current = onEscape; });
  useEffect(() => {
    if (!active) return undefined;
    escapeLayers.add(id);
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !isTopEscapeLayer(id)) return;
      if (capture) e.stopPropagation();
      cb.current?.(e);
    };
    window.addEventListener('keydown', onKey, capture);
    return () => { escapeLayers.delete(id); window.removeEventListener('keydown', onKey, capture); };
  }, [id, active, capture]);
  return id;
}

// Centered modal (portal to body so it isn't clipped by overflow containers).
// `isDirty` + `onSave`: an unintentional exit (overlay click, Escape, the X
// button) used to discard in-progress edits with no warning - the explicit
// footer Cancel button still discards straight away, since that's a deliberate
// choice, but these three are easy to trigger by accident and silently threw
// the edit away (Aug 18 - "when we click outside... it should ask us for
// 'Do you want to save'"). With isDirty unset (the default) a modal behaves
// exactly as before.
//
// `placement` (Neil, 11/01/2026): on a desktop a popup is a SHEET by default -
// docked to the right edge, full height, the width it already had (the 72%
// rule's max(72vw, width)), left corners rounded, sliding in from the edge
// (style.css "Sheets"). A QUESTION - a confirm, an alert, "Delete this?" -
// passes placement="center" and keeps the centered card. Phones ignore it
// and keep the full-screen bottom sheet.
// `zIndex` (default 4000) is the overlay's, and the sheet's place in
// lib/sheetStack.js: a sheet recedes only sheets at or below its own z.
// `footer` may be a function `(close) => node`: `close(...args)` plays the
// same exit the X does, then calls onClose(...args) - for a footer button
// (Done, Cancel, a submit) that should leave the way the X leaves.
// `header(titleId, requestClose)` / `bodyStyle` / `footerStyle` (11/03/2026,
// the phone ticket card): a caller that needs its own header row (one with
// Previous / Next beside Close) draws it - it must put `titleId` on its title
// and close through `requestClose` - and may adjust the body's and footer's
// padding. Unset, the Modal looks exactly as before.
// `confirmText` / `saveText` (11/14/2026): a sheet whose unsaved work cannot
// be saved from the close question (an offer half answered) passes
// saveText={null} so the question offers Keep Editing and Discard only.
// `noguard` (12/22/2026): a sheet of filters or of choices that apply as they
// are made has nothing to lose, so closing it never asks (lib/dialogGuard.js).
// `asks`: onClose asks about unsaved work itself, in its own words (the ticket
// sheet keeps a reply as a draft), so nothing here asks first.
// The standard width of a RECORD sheet - a task, a ticket (Neil, 12/11/2026:
// "standardize it so it feels professional and familiar"): 72% of the window,
// never under 960px or over 1320px, never wider than the window less 40px.
// TaskDetailDrawer.jsx works the same out in pixels for its resizable edge.
export const RECORD_SHEET_WIDTH = 'min(calc(100vw - 40px), max(960px, min(1320px, 72vw)))';
export const recordSheetPx = (windowW) => Math.min(windowW - 40, Math.max(960, Math.min(1320, Math.round(windowW * 0.72))));

export { LayerLift };

export function Modal({ title, onClose, children, footer, width = '72vw', minHeight = null, isDirty = false, onSave, placement = 'sheet', zIndex: zBase = 4000, backToClose = true, header = null, bodyStyle = null, footerStyle = null, confirmText = '', saveText = 'Save Changes', noguard = false, asks = false }) {
  // Phones get a full-screen sheet, the shape the task drawer already uses
  // there. A centered card sized in `vh` does not survive mobile Safari: `vh`
  // is the LARGE viewport (browser chrome hidden), so 7vh of padding plus an
  // 86vh card measured about 109% of what is actually on screen in portrait -
  // the footer, and every action button in it, sat under the browser's bottom
  // bar with no way to scroll to it (Sagar, Sept 2 2026: "portrait mode you
  // can't access the action buttons"). Landscape hid the bug because Safari's
  // chrome is thin there, so large and visible viewport nearly agree.
  const zIndex = zBase + useContext(LayerLift);
  const isMobile = useIsMobile();
  const sheet = !isMobile && placement === 'sheet';
  // A touch screen wider than the phone breakpoint (a phone in landscape, a
  // tablet) keeps the centered card, but sized to what is visible: the
  // keyboard and the browser bars come out of the visual viewport, not `vh`.
  // A mouse-driven desktop is exactly as before.
  const followViewport = useTouchUi();
  // Pinned to the visual viewport like BottomSheet, so with the keyboard up
  // the footer (Done, Mark Resolved) sits above it instead of behind it.
  const vv = useVisualViewport(followViewport);
  const [confirmClose, setConfirmClose] = useState(false);
  const [saving, setSaving] = useState(false);
  const overlayRef = useRef(null);
  const panelRef = useRef(null);
  const confirmRef = useRef(null);
  // Where the press behind a scrim click began. A text selection dragged out
  // of the sheet and let go on the scrim arrives as a click on the scrim (the
  // browser sends it to the common ancestor): that is not a close.
  const pressInside = useRef(false);
  const titleId = useId();
  // isBypassing(): a Discard already confirmed by the app-wide guard
  // (lib/dialogGuard.js) is replaying this close - do not ask twice.
  // Exit motion (lib/motion.js): every close the Modal itself performs plays
  // the exit first; a caller that closes from its own Save button is instant.
  // A sheet slides out over --dur-md (220ms); a centered card pops out in 150.
  const [closing, exit] = useExit(onClose, sheet ? MOTION.md : MOTION.exit);
  // Work the screen did not declare (`isDirty`) but the fields hold is asked
  // about too - the app-wide guard keeps it (lib/dialogEdits.js).
  const requestClose = () => {
    if (asks || isBypassing()) { exit(); return; }
    if (isDirty) { setConfirmClose(true); return; }
    if (dialogIsDirty(overlayRef.current)) { confirmDiscard().then((ok) => { if (ok) exit(); }); return; }
    exit();
  };
  // With "Save your changes?" up, Escape is Keep Editing (the phone's Back
  // already was); it used to ask the same question again.
  useEscapeLayer(() => { if (confirmClose) setConfirmClose(false); else requestClose(); });
  useDialogFocus(panelRef);
  // "Save your changes?" sits outside the panel, so the panel's Tab trap never
  // reached it: it takes focus when it appears (Keep Editing, the safe answer),
  // keeps Tab to itself, and hands focus back when it goes.
  useEffect(() => {
    if (!confirmClose) return undefined;
    const card = confirmRef.current;
    const back = document.activeElement;
    (focusables(card)[0] || card).focus();
    return () => {
      const now = document.activeElement;
      if ((!now || now === document.body || card.contains(now)) && back && back !== document.body && back.isConnected) back.focus?.();
    };
  }, [confirmClose]);
  // A sheet over a sheet: the one beneath recedes until this one leaves.
  useSheetStack(panelRef, sheet, closing, zIndex);
  // The body's cascade plays only while the sheet arrives.
  const entering = useSheetEntering(sheet);
  // The phone's Back button closes this sheet, not the screen behind it -
  // asking the same unsaved-work questions the X button asks.
  // `backToClose={false}`: a sheet the ADDRESS opens (Items' record,
  // inventory@<id> / item/<id>) already closes on Back through App's own
  // history - a second entry of its own made Back reopen it from the address
  // (release smoke, 11/02/2026).
  useBackToClose(followViewport && backToClose, () => {
    if (confirmClose) { setConfirmClose(false); return; }
    requestClose();
  });
  // AFTER useBackToClose on purpose: its history entry must be pushed while
  // the page is still at its real scroll offset. Pushed under the lock, the
  // browser records 0 for the screen behind and restores 0 when the entry
  // is popped, undoing the lock's own restore (Support's table jumped to
  // the top on close).
  useScrollLock(isMobile);
  // Offered only when the screen gave a way to save: until 12/22/2026 the button
  // showed without one, and "Save Changes" closed the popup and lost the work.
  const saveAndClose = async () => {
    setSaving(true);
    try { await onSave(); } finally { setSaving(false); setConfirmClose(false); }
  };
  return createPortal(
    <div ref={overlayRef} className={`nx-tasks-portal nx-overlay${closing ? ' is-closing' : ''}`}
      data-nx-noguard={noguard ? '' : undefined}
      data-nx-dirty={isDirty ? '1' : undefined} data-nx-asks={asks ? 'all' : isDirty ? '' : undefined}
      onMouseDown={(e) => { pressInside.current = e.target !== e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && (!pressInside.current || isBypassing())) requestClose(); }} style={{
      position: 'fixed', background: 'rgba(17,24,39,0.45)', zIndex,
      ...(vv ? { left: 0, right: 0, top: vv.top, height: vv.height } : { inset: 0 }),
      // A sheet sits against the right edge and runs the full height; a
      // centered card sits in the middle, like every other question (12/23/2026).
      display: 'flex', alignItems: sheet ? 'stretch' : 'center', justifyContent: sheet ? 'flex-end' : 'center',
      // Following the visual viewport (a landscape phone, a tablet) the
      // vertical padding comes out of what is visible, not 7 large-viewport
      // vh: with the keyboard up a landscape phone shows ~120-150px, and 7vh
      // a side would leave the card too short for its header and footer.
      padding: isMobile || sheet ? 0 : vv ? `${vv.height < 300 ? 0 : Math.round(Math.min(0.07 * vv.height, 24))}px 16px` : '7vh 16px',
      fontFamily: FONT,
    }}>
      {/* role="dialog" sits on the panel. The phone bottom-sheet rules in
          style.css skip it via .nx-sheet - this one is shaped here. */}
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onKeyDown={dialogKeyDown}
        onClick={(e) => e.stopPropagation()} className={isMobile ? 'nx-sheet nx-modal-sheet' : sheet ? `nx-sheet nx-sheet-right${entering ? ' is-entering' : ''}` : 'nx-sheet nx-panel'} style={{
        background: NX.surface, display: 'flex', flexDirection: 'column', overflow: 'hidden',
        // A sheet casts its shadow to the left, the side it meets the page on
        // (the same value as the Sheets block in style.css).
        boxShadow: sheet ? SHEET_SHADOW : '0 24px 70px rgba(17,24,39,0.30)', border: `1px solid ${NX.border}`,
        // The sheet's height comes from .nx-modal-sheet, not from here: it needs
        // `height:100vh` followed by `height:100dvh`, and one inline style object
        // cannot hold the same property twice. dvh is the part of the page
        // actually on screen, so the sheet ends where the browser's bottom bar
        // begins; the vh line before it is what a browser without dvh keeps.
        // Where the visual viewport is known it wins: dvh does not shrink for
        // the keyboard, the visual viewport does.
        ...(isMobile
          ? { width: '100%', maxWidth: '100%', borderRadius: 0, border: 'none', ...(vv ? { height: vv.height - (vv.clear || 0) } : null) }
          // The sheet: the 72% rule's width against the right edge, the whole
          // height, rounded only where it meets the page. No minHeight - the
          // height is the viewport's.
          : sheet
          // A task or ticket record takes the standard record width as it
          // stands (Neil, 12/11/2026) - under the 72vw floor a ticket ran past
          // its 1320px cap on a window wider than 2200px.
          ? { width: width === RECORD_SHEET_WIDTH ? width : `max(72vw, ${typeof width === 'number' ? `${width}px` : width})`, minWidth: 'min(420px, 100%)', maxWidth: '100%', height: '100%', maxHeight: '100%', borderRadius: '16px 0 0 16px', border: 'none', borderLeft: SHEET_EDGE }
          // A centered card is a QUESTION: the width the caller asks for (480
          // unless it says), as tall as its words - never the 72% floor (Neil,
          // 12/23/2026: "this box is way too big"). maxHeight is 100% of the
          // overlay's padded box: 86vh on a desktop, what fits when pinned.
          : { width: `min(${width === '72vw' ? '480px' : typeof width === 'number' ? `${width}px` : width}, 100%)`, maxWidth: '100%', maxHeight: vv ? '100%' : '86vh', borderRadius: 16, ...(minHeight && minHeight !== 'auto' && minHeight !== '0' && minHeight !== 0 ? { minHeight: `min(${minHeight}, 100%)` } : null) }),
      }}>
        {header ? header(titleId, requestClose) : (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 20px', borderBottom: `1px solid ${NX.border2}`, flexShrink: 0 }}>
          <div id={titleId} style={{ fontSize: 15, fontWeight: 700, color: NX.ink }}>{title}</div>
          <button onClick={requestClose} data-nx-asks="" style={{ ...btn('ghost'), padding: 6, borderRadius: 8 }} aria-label="Close"><X size={18} /></button>
        </div>
        )}
        {/* flex:1 + minHeight:0 is what makes THIS the part that scrolls; without
            it a tall body pushes the footer past the panel's clipped edge.
            overscrollBehavior: a swipe past its end stays in the sheet. */}
        <div className={sheet ? 'nx-scroll nx-cascade' : 'nx-scroll'} style={{ padding: 20, overflowY: 'auto', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', ...(followViewport ? { overscrollBehavior: 'contain' } : null), ...bodyStyle }}>{children}</div>
        {/* The action row never scrolls away, and clears the home indicator. */}
        {footer && <div style={{
          padding: isMobile ? '12px 16px calc(12px + env(safe-area-inset-bottom))' : '12px 20px',
          borderTop: `1px solid ${NX.border2}`, background: NX.surface2, flexShrink: 0,
          display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, flexWrap: 'wrap',
          ...footerStyle,
        }}>{typeof footer === 'function' ? footer(exit) : footer}</div>}
      </div>
      {confirmClose && (
        <div ref={confirmRef} tabIndex={-1} data-nx-esc-layer="" onKeyDown={trapTab} onClick={(e) => e.stopPropagation()} style={{
          position: 'fixed', inset: 0, zIndex: 4600, display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'rgba(17,24,39,0.25)',
        }}>
          <div className="nx-popup nx-center" style={{
            width: '100%', maxWidth: 440,
            background: NX.surface, borderRadius: 14, padding: 20, display: 'flex', flexDirection: 'column',
            boxShadow: '0 24px 70px rgba(17,24,39,0.30)', border: `1px solid ${NX.border}`,
          }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: NX.ink, marginBottom: 6 }}>{onSave && saveText ? 'Save your changes?' : 'Discard Unsaved Changes?'}</div>
            <div style={{ fontSize: 13, color: NX.dim, marginBottom: 18, lineHeight: 1.5 }}>
              {confirmText || 'You have unsaved changes. If you close now, they will be lost.'}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap', marginTop: 'auto' }}>
              <button style={btn(onSave && saveText ? 'ghost' : 'primary')} onClick={() => setConfirmClose(false)}>Keep Editing</button>
              <button style={btn('ghost')} onClick={exit}>Discard</button>
              {onSave && saveText && <button style={{ ...btn('primary'), opacity: saving ? 0.6 : 1, pointerEvents: saving ? 'none' : 'auto' }} onClick={saveAndClose}>
                {saving ? 'Saving…' : saveText}
              </button>}
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

// Closes a dropdown on an outside click (or Escape) instead of onMouseLeave -
// a panel sits below its trigger with a small gap, so moving the cursor from
// the trigger toward the panel crosses that gap and would close it before it
// can be clicked. Accepts one ref or an array of refs (trigger + portaled panel).
export function useClickOutside(refs, onOutside, active) {
  useEffect(() => {
    if (!active) return;
    const list = Array.isArray(refs) ? refs : [refs];
    const onDown = (e) => { if (list.every((r) => r.current && !r.current.contains(e.target))) onOutside(); };
    const onKey = (e) => { if (e.key === 'Escape') onOutside(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [active, onOutside]);
}

// True on phone-width viewports. Matches the 640px breakpoint the task module's
// CSS uses, so JS-side layout decisions stay in step with the media queries.
// Moved to lib/useIsMobile.js so the Documents module can use it without
// pulling this whole chunk in. Imported (this file calls it itself) and
// re-exported, because every existing caller imports it from here.
export { useIsMobile };

// Any touch screen: a phone (the 640px breakpoint) OR one wider than it with a
// coarse pointer - a phone in landscape, a tablet. These still get an
// on-screen keyboard that hides what sits under it and an iOS zoom on any
// field under 16px, so the keyboard-facing fixes (16px search boxes, no
// autofocus, visual-viewport placement, Back closing the sheet) follow this.
// The full-screen sheet LAYOUT stays on the 640px breakpoint. A mouse-driven
// desktop is false on both, so it is unchanged.
function useTouchUi() {
  const isMobile = useIsMobile();
  const coarse = useIsMobile('(pointer: coarse)');
  return isMobile || coarse;
}

// A date field that always READS as mm/dd/yyyy.
//
// A bare <input type="date"> renders in the browser/OS locale (dd-mm-yyyy here),
// and no CSS or attribute can change that. So the value is displayed as our own
// formatted text and the native input is kept, invisible, on top of it - clicks
// still open the OS calendar (showPicker), keyboard and mobile pickers still
// work, and we don't reimplement a calendar.
// ── Nexus calendar picker (replaces the native OS date popup) ────────────────
// Sunday-first, ending Saturday - the US convention, and what Asana, Apple and
// Google all show (Neil, Sept 7). Every calendar surface in the app follows it;
// the grid offset below is the other half of the change and the two must agree.
const CAL_WEEK = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const CAL_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const CAL_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Years shown per page in the zoomed-out year grid - 12 keeps the same 3x4
// shape as the month grid, so the two levels feel like one control.
const CAL_YEAR_PAGE = 12;
const pad2 = (n) => String(n).padStart(2, '0');
const dateToISO = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const isoToDate = (s) => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); };
/** Today as YYYY-MM-DD in the viewer's LOCAL calendar. Not
 *  toISOString().slice(0, 10) - that is the UTC date, which in a US evening is
 *  already tomorrow and would lock today out of a due-date picker. */
export const localTodayISO = () => dateToISO(new Date());
/** Clamp for a due date typed/picked through a native <input type="date">,
 *  which honours `min` in its calendar but still lets a past date be typed. */
export const notPast = (iso) => (iso && iso < localTodayISO() ? '' : iso);
const sameYMD = (a, b) => !!a && !!b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

// Popover calendar rendered to a portal, fixed-positioned near the trigger and
// flipped up when there isn't room below - so it works inside modals/sheets too.
// `min` (YYYY-MM-DD): days before it are shown but cannot be picked, and
// months/years wholly before it are greyed out the same way.
// Keyboard (11/17/2026): `autoFocus` - the date box was opened with Enter or
// Space - puts focus on the selected day (else today, kept inside min / max).
// On a day the arrows move by day and by week, Page Up / Page Down by month,
// Enter or Space picks; Tab stays inside the calendar; Escape closes it and
// hands focus back to the date box. A mouse or a finger never moves focus.
function CalendarPopover({ value, onChange, onClose, anchorRect, anchorRef, min = '', max = '', repeat = null, monthOnly = false, autoFocus = false, quick = false }) {
  const selected = value ? isoToDate(value) : null;
  const today = new Date();
  const today0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const minDate = min ? isoToDate(min) : null;
  const beforeMin = (d) => !!minDate && d < minDate;
  // `max` (YYYY-MM-DD): days after it are shown but cannot be picked (a time
  // entry cannot be logged on a day that has not happened yet).
  const maxDate = max ? isoToDate(max) : null;
  const afterMax = (d) => !!maxDate && d > maxDate;
  const monthBeforeMin = (y, m) => !!minDate && (y < minDate.getFullYear() || (y === minDate.getFullYear() && m < minDate.getMonth()));
  const yearBeforeMin = (y) => !!minDate && y < minDate.getFullYear();
  const disabledCell = { cursor: 'not-allowed', opacity: 0.35 };
  const clampDay = (d) => (beforeMin(d) ? minDate : afterMax(d) ? maxDate : d);
  // The day the arrow keys are on. Only the keyboard ever sets it.
  const [focusDay, setFocusDay] = useState(() => (autoFocus && !monthOnly ? clampDay(selected || today0) : null));
  const keyed = useRef(autoFocus);
  const [cursor, setCursor] = useState(() => { const b = focusDay || selected || today; return new Date(b.getFullYear(), b.getMonth(), 1); });
  // Zoom level, iOS-style: days -> months -> years. Clicking the month in the
  // title zooms out to that year's months, clicking the year zooms out to a
  // page of years, and picking one zooms straight back in. Lets you cross
  // years in two clicks instead of paging a month at a time.
  // monthOnly (11/11/2026): a month box - opens on the months, a month is the pick.
  const [zoom, setZoom] = useState(monthOnly ? 'months' : 'days');
  // 'repeat': the footer's Repeat button swapped the days for the repeat
  // panel the caller supplied (`repeat.render`).
  const [panel, setPanel] = useState('days');
  const ref = useRef(null);
  // Touch screens only; null on desktop, which keeps measuring the window as before.
  const vv = useVisualViewport(useTouchUi());
  useEffect(() => {
    const onDoc = (e) => {
      if (ref.current && ref.current.contains(e.target)) return;
      if (anchorRef?.current && anchorRef.current.contains(e.target)) return;
      // A calendar opened FROM this one (the repeat panel's end date) is its
      // own portal; picking a day there must not close this one.
      if (e.target.closest?.('[data-nx-calendar]')) return;
      onClose();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [onClose, anchorRef]);
  // Escape closes the calendar, NOT the sheet around it - it used to listen on
  // the document beside the sheet's own listener, so one Escape closed both
  // (or, in a form with typed work, asked to discard it with the calendar
  // still open).
  useEscapeLayer(() => { onClose(); anchorRef?.current?.focus?.(); }, true, true);
  // Focus follows the keyboard: onto the day the arrows moved to...
  useEffect(() => {
    if (focusDay) ref.current?.querySelector(`[data-day="${dateToISO(focusDay)}"]:not(:disabled)`)?.focus();
  }, [focusDay]);
  // ...and, when what held it is gone (the days gave way to the months, the
  // years or the repeat panel), onto the calendar itself, so Tab and Escape
  // still start from inside it.
  useEffect(() => {
    const root = ref.current;
    const at = document.activeElement;
    if (!keyed.current || !root || root.contains(at) || at?.closest?.('[data-nx-calendar]')) return;
    (root.querySelector('[data-day][tabindex="0"]') || root).focus();
  }, [zoom, panel]);
  // A pick or a close made from the keyboard (a click with no press behind
  // it) hands focus back to the date box; a mouse leaves it where it fell.
  const done = (e) => { onClose(); if (keyed.current && e?.detail === 0) anchorRef?.current?.focus?.(); };
  const onDaysKey = (e) => {
    const iso = e.target?.dataset?.day;
    if (!iso || e.altKey || e.ctrlKey || e.metaKey) return;
    const d = isoToDate(iso);
    const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    let t;
    if (by) t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + by);
    else if (e.key === 'PageUp' || e.key === 'PageDown') {
      // The same day a month away, or that month's last day (01/31 -> 02/28).
      const m = new Date(d.getFullYear(), d.getMonth() + (e.key === 'PageUp' ? -1 : 1), 1);
      t = new Date(m.getFullYear(), m.getMonth(), Math.min(d.getDate(), new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate()));
    } else return;
    e.preventDefault();
    t = clampDay(t);
    setFocusDay(t);
    if (t.getMonth() !== cursor.getMonth() || t.getFullYear() !== cursor.getFullYear()) setCursor(new Date(t.getFullYear(), t.getMonth(), 1));
  };

  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const offset = first.getDay();   // Sunday-first: getDay() is already 0=Sun
  const days = Array.from({ length: 42 }, (_, i) => { const d = new Date(first); d.setDate(1 - offset + i); return d; });
  // One day is the Tab stop (the grid is one stop, the arrows move inside it):
  // the day the keys are on, else the selected day or today, else - when that
  // one is not on this page - the first day of the month that can be picked.
  const rove = focusDay || clampDay(selected || today0);
  const tabDay = days.find((d) => sameYMD(d, rove)) || days.find((d) => d.getMonth() === cursor.getMonth() && !beforeMin(d) && !afterMax(d)) || null;

  const showQuick = quick && !monthOnly;
  const W = 300, H = showQuick ? 392 : 372;
  // anchorRect / innerWidth are in the OUTER space, W and H are CSS lengths in
  // the INNER one - see rootZoom. Scale up to compare, divide the result back.
  const z = rootZoom();
  let left, vpos;
  if (vv) {
    // Phones: clamp to the VISUAL viewport, the part above the keyboard - the
    // window's size still counts the area the keyboard covers. Opening upward
    // pins the bottom edge with translateY(-100%) rather than a `bottom`
    // measured from a layout-viewport height iOS reports inconsistently.
    const vBottom = vv.top + vv.height - (vv.clear || 0);   // above iOS's keyboard strip
    left = Math.max(vv.left + 8, Math.min(anchorRect.left, vv.left + vv.width - W * z - 8)) / z;
    if (anchorRect.bottom + 6 + H * z <= vBottom - 8) vpos = { top: (anchorRect.bottom + 6) / z };
    else if (anchorRect.top - 6 - H * z >= vv.top + 8) vpos = { top: (anchorRect.top - 6) / z, transform: 'translateY(-100%)' };
    // Fits neither way (short screen, keyboard up): as low as it can sit
    // while staying wholly visible.
    else vpos = { top: Math.max(vv.top + 8, vBottom - H * z - 8) / z };
  } else {
    left = Math.max(8, Math.min(anchorRect.left, window.innerWidth - W * z - 8)) / z;
    const flipUp = anchorRect.bottom + 6 + H * z > window.innerHeight && anchorRect.top > H * z;
    vpos = flipUp
      ? { bottom: (window.innerHeight - anchorRect.top + 6) / z }
      : { top: (anchorRect.bottom + 6) / z };
  }
  const navBtn = { ...btn('ghost'), padding: 5, color: NX.dim };
  const linkBtn = { background: 'transparent', border: 'none', cursor: 'pointer', color: NX.blueInk, fontWeight: 600, fontSize: 13, fontFamily: FONT, padding: '4px 6px' };
  // The title reads as text until hovered - it is a zoom-out control, but a
  // calendar header that looks like a button is noisier than one that behaves
  // like one only when reached for.
  const titleBtn = { background: 'transparent', border: 'none', cursor: 'pointer', fontFamily: FONT, fontSize: 14, fontWeight: 700, color: NX.ink, padding: '3px 6px', borderRadius: 7, whiteSpace: 'nowrap' };
  const cellBtn = { height: 46, borderRadius: 10, border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 600, fontFamily: FONT };

  // Year pages are aligned to fixed blocks so paging is stable - the same year
  // always sits in the same page rather than the grid re-centering on cursor.
  const yearStart = Math.floor(cursor.getFullYear() / CAL_YEAR_PAGE) * CAL_YEAR_PAGE;
  // The arrows step whatever the current zoom shows: a month, a year, or a
  // whole page of years.
  const step = (dir) => setCursor((c) => (
    zoom === 'days' ? new Date(c.getFullYear(), c.getMonth() + dir, 1)
      : zoom === 'months' ? new Date(c.getFullYear() + dir, c.getMonth(), 1)
      : new Date(c.getFullYear() + dir * CAL_YEAR_PAGE, c.getMonth(), 1)
  ));
  const stepLabel = (dir) => {
    const unit = zoom === 'days' ? 'month' : zoom === 'months' ? 'year' : 'years';
    return `${dir < 0 ? 'Previous' : 'Next'} ${unit}`;
  };

  return createPortal(
    <div ref={ref} data-nx-calendar="" data-nx-esc-layer="" tabIndex={-1} onKeyDown={(e) => { keyed.current = true; trapTab(e); }} style={{
      position: 'fixed', left, width: W, ...vpos, background: NX.surface, border: `1px solid ${NX.border}`,
      borderRadius: 14, boxShadow: '0 16px 44px rgba(0,0,0,0.22)', zIndex: 5000, padding: 14, fontFamily: FONT,
    }}>
      {panel === 'repeat' && repeat ? (
        <div style={{ minHeight: H - 28, display: 'flex', flexDirection: 'column' }}>
          <button type="button" onClick={() => setPanel('days')} style={{ ...linkBtn, alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 4, marginBottom: 6 }}>
            <ChevronLeft size={15} /> Back to Calendar
          </button>
          <div className="nx-scroll" style={{ flex: 1, maxHeight: H - 70, overflowY: 'auto' }}>
            {repeat.render({ back: () => setPanel('days'), close: onClose })}
          </div>
        </div>
      ) : (<>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {zoom === 'days' && (
            <button onClick={() => setZoom('months')} style={titleBtn} title="Pick a month">{CAL_MONTHS[cursor.getMonth()]}</button>
          )}
          <button onClick={() => setZoom(zoom === 'years' ? (monthOnly ? 'months' : 'days') : 'years')} style={titleBtn}
            title={zoom === 'years' ? (monthOnly ? 'Back to months' : 'Back to days') : 'Pick a year'}>
            {zoom === 'years' ? `${yearStart} - ${yearStart + CAL_YEAR_PAGE - 1}` : cursor.getFullYear()}
          </button>
        </div>
        <div style={{ display: 'flex', gap: 2 }}>
          <button onClick={() => step(-1)} style={navBtn} aria-label={stepLabel(-1)}><ChevronLeft size={18} /></button>
          <button onClick={() => step(1)} style={navBtn} aria-label={stepLabel(1)}><ChevronRight size={18} /></button>
        </div>
      </div>

      {zoom === 'days' && showQuick && (
        // Quick picks (Tasks Round 4, 12/10/2026): the dates people pick most,
        // one click each - only the ones inside min / max are offered.
        <div style={{ display: 'flex', justifyContent: 'space-between', margin: '-4px 0 6px', paddingBottom: 6, borderBottom: `1px solid ${NX.border2}` }}>
          {quickDays(today0).filter((q) => !beforeMin(q.day) && !afterMax(q.day)).map((q) => (
            <button key={q.label} type="button" onClick={(e) => { onChange(dateToISO(q.day)); done(e); }}
              title={fmtDate(dateToISO(q.day))} style={{ ...linkBtn, padding: '4px 3px', fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap', color: sameYMD(q.day, selected) ? NX.ink : NX.blueInk }}>{q.label}</button>
          ))}
        </div>
      )}
      {zoom === 'days' && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', marginBottom: 4 }}>
            {CAL_WEEK.map((w) => <div key={w} style={{ textAlign: 'center', fontSize: 11, fontWeight: 700, color: NX.faint, padding: '4px 0' }}>{w}</div>)}
          </div>
          <div onKeyDown={onDaysKey} style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 2 }}>
            {days.map((d, i) => {
              const inMonth = d.getMonth() === cursor.getMonth();
              const isToday = sameYMD(d, today);
              const isSel = sameYMD(d, selected);
              const off = beforeMin(d) || afterMax(d);
              return (
                // The full date as the name: a screen reader hears
                // "10/28/2026", not a bare "28" (11/03/2026).
                <button key={i} disabled={off} aria-label={fmtDate(dateToISO(d))} data-day={dateToISO(d)} tabIndex={sameYMD(d, tabDay) ? 0 : -1}
                  title={beforeMin(d) ? 'Past dates cannot be picked' : afterMax(d) ? 'Later dates cannot be picked' : undefined}
                  onClick={(e) => { onChange(dateToISO(d)); done(e); }} style={{
                  height: 36, borderRadius: 9, border: 'none', cursor: 'pointer', fontSize: 13,
                  fontWeight: (isSel || isToday) ? 700 : 500, fontFamily: FONT,
                  background: isSel ? NX.primary : 'transparent',
                  color: isSel ? '#fff' : (inMonth ? NX.ink : NX.faint),
                  boxShadow: isToday && !isSel ? `inset 0 0 0 1.5px ${NX.blue}` : 'none',
                  ...(off && !isSel ? { ...disabledCell, textDecoration: 'line-through' } : null),
                }}>{d.getDate()}</button>
              );
            })}
          </div>
        </>
      )}

      {zoom === 'months' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 6 }}>
          {CAL_MONTHS_SHORT.map((label, i) => {
            const isNow = today.getFullYear() === cursor.getFullYear() && today.getMonth() === i;
            const isSel = !!selected && selected.getFullYear() === cursor.getFullYear() && selected.getMonth() === i;
            const off = monthBeforeMin(cursor.getFullYear(), i);
            return (
              <button key={label} disabled={off} onClick={(e) => {
                if (monthOnly) { onChange(`${cursor.getFullYear()}-${String(i + 1).padStart(2, '0')}`); done(e); return; }
                setCursor(new Date(cursor.getFullYear(), i, 1)); setZoom('days');
              }}
                style={{ ...cellBtn, background: isSel ? NX.primary : 'transparent', color: isSel ? '#fff' : NX.ink,
                  boxShadow: isNow && !isSel ? `inset 0 0 0 1.5px ${NX.blue}` : 'none', ...(off && !isSel ? disabledCell : null) }}>{label}</button>
            );
          })}
        </div>
      )}

      {zoom === 'years' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 6 }}>
          {Array.from({ length: CAL_YEAR_PAGE }, (_, i) => yearStart + i).map((y) => {
            const isNow = today.getFullYear() === y;
            const isSel = !!selected && selected.getFullYear() === y;
            const off = yearBeforeMin(y);
            return (
              <button key={y} disabled={off} onClick={() => { setCursor(new Date(y, cursor.getMonth(), 1)); setZoom('months'); }}
                style={{ ...cellBtn, background: isSel ? NX.primary : 'transparent', color: isSel ? '#fff' : NX.ink,
                  boxShadow: isNow && !isSel ? `inset 0 0 0 1.5px ${NX.blue}` : 'none', ...(off && !isSel ? disabledCell : null) }}>{y}</button>
            );
          })}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 10, borderTop: `1px solid ${NX.border2}`, paddingTop: 8 }}>
        {monthOnly ? <span /> : <button onClick={(e) => { onChange(null); done(e); }} style={linkBtn}>Clear</button>}
        {/* Repeat sits with the date it repeats from (Sagar, Oct 14 2026),
            the way Asana's date picker has it. Only where the caller can
            save a rule - due dates, not start or end dates. */}
        {repeat && (
          <button type="button" onClick={() => setPanel('repeat')} title={repeat.label}
            style={{ ...linkBtn, display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0, maxWidth: 150, color: repeat.on ? NX.blueInk : NX.dim }}>
            <Repeat size={13} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{repeat.on ? repeat.label : 'Repeat'}</span>
          </button>
        )}
        {monthOnly ? (
          <button onClick={(e) => { onChange(dateToISO(today).slice(0, 7)); done(e); }} style={linkBtn}>This Month</button>
        ) : !showQuick && !beforeMin(today0) && !afterMax(today0) ? (
          // Offered only when today can be picked: inside `min` AND `max`
          // (it used to check `min` alone, so Today went past the last day allowed).
          <button onClick={(e) => { onChange(dateToISO(today)); done(e); }} style={linkBtn}>Today</button>
        ) : <span />}
      </div>
      </>)}
    </div>,
    document.body,
  );
}

/** A date typed by a person, read as MM/DD/YYYY - "09/19/1967",
 *  "9/19/1967", "9-19-1967", "9.19.1967" or "09191967" - to YYYY-MM-DD.
 *  Anything else (a two-digit year, a day the month does not have, 13/01)
 *  is null: never guessed. */
export function parseTypedDate(text) {
  const t = String(text || '').trim();
  let m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  if (!m) m = /^(\d{2})(\d{2})(\d{4})$/.exec(t);
  if (!m) return null;
  const mo = Number(m[1]), d = Number(m[2]), y = Number(m[3]);
  if (y < 1000 || mo < 1 || mo > 12 || d < 1) return null;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return `${y}-${pad2(mo)}-${pad2(d)}`;
}

// `compact` = a table/list cell rather than a form field (My Tasks, the rich
// Task List, the Task Detail drawer's Due Date row, Data Quality): an unset
// date shows Asana's own empty-state - a calendar glyph inside a dashed
// circle, clickable to set one - instead of a text placeholder + separate
// icon. A date once set shows as plain text, same as before. Form inputs
// (Create/Edit Task, filters, recurrence end date) keep the old look, since a
// tiny circle reads as broken sitting inside a full-width boxed field.
// `noPast`: the calendar will not offer a day before today - for DUE dates
// (a task cannot be made due in the past). An existing overdue date still
// displays as it is; it just cannot be moved to another past day.
// `repeat`: { on, label, render({ back, close }) } adds a Repeat button to the
// calendar's footer that opens the caller's repeat controls in its place.
// `typeable` (Charmi, 12/18/2026: "easier if we can add DOB by typing"): the
// date is a text box as well - 09/19/1967, 9/19/1967 or 09191967 is read as
// MM/DD/YYYY on Enter or when the box is left; the calendar icon still opens
// the calendar. A date that cannot be read is never handed on: the box turns
// red and says how to type it (Escape puts the saved date back).
export function DateField({ value, onChange: onChangeRaw, placeholder = '-', color, style, title, disabled, compact = false, noPast = false, max = '', repeat = null, min: minDate = '', monthOnly = false, relative = false, quick = false, cell = false, typeable = false }) {
  // Not a form field, so the popup it sits in is told what was picked (lib/dialogEdits.js).
  const onChange = (v) => { noteEdit(btnRef.current, value, v); onChangeRaw(v); };
  // `min` (YYYY-MM-DD, Items return dates 11/02/2026): the earliest pickable day; noPast is today.
  const min = minDate && (!noPast || minDate > localTodayISO()) ? minDate : noPast ? localTodayISO() : '';
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(null); // typed words, null = showing the saved date
  const [bad, setBad] = useState(false);
  const [rect, setRect] = useState(null);
  const btnRef = useRef(null);
  // Opened with Enter / Space on the box (not a mouse, not a finger): focus
  // goes into the calendar, onto the selected day.
  const byKey = useRef(false);
  const [keyed, setKeyed] = useState(false);
  const openCal = (fromKey = false) => {
    if (disabled) return;
    const r = btnRef.current?.getBoundingClientRect();
    if (r) { setKeyed(fromKey); setRect(r); setOpen(true); }
  };
  const toggle = (e) => {
    if (disabled) return;
    e.stopPropagation();
    const fromKey = byKey.current; byKey.current = false;
    open ? setOpen(false) : openCal(fromKey);
  };
  // Tabbing on past the field closes its calendar - it only ever closed on
  // a click outside or Escape, so a keyboard user left it hanging open.
  const onKeyDown = (e) => { if (e.key === 'Tab' && open) setOpen(false); byKey.current = e.key === 'Enter' || e.key === ' '; };
  const onPointerDown = () => { byKey.current = false; };

  // `cell` (the computer's task fields, 12/11/2026): the value as one plain
  // line - a calendar in the icon slot, the date in words - no box.
  if (cell) {
    return (
      <span style={{ position: 'relative', display: 'flex', flex: 1, minWidth: 0 }}>
        <button ref={btnRef} type="button" className="nx-cell" title={title || 'Set date'} disabled={disabled}
          onClick={toggle} onKeyDown={onKeyDown} onPointerDown={onPointerDown}>
          <span className="nx-cell-ic"><CalendarDays size={15} strokeWidth={1.8} /></span>
          <span className={`nx-cell-tx${value ? '' : ' is-empty'}`} style={color ? { color } : undefined}>{value ? fmtDate(value) : placeholder}</span>
        </button>
        {open && rect && <CalendarPopover value={value} onChange={onChange} onClose={() => setOpen(false)} anchorRect={rect} anchorRef={btnRef} min={min} max={max} repeat={repeat} autoFocus={keyed} quick={quick} />}
      </span>
    );
  }

  if (typeable && !monthOnly && !compact) {
    // Typed as MM/DD/YYYY, so always SHOWN that way: a person whose dates read day
    // first would otherwise see one order and be read in the other.
    const shown = draft ?? (value ? formatDate(value, '', undefined, 'MM/DD/YYYY') : '');
    const commit = () => {
      if (draft === null) return;
      const typed = draft.trim();
      if (!typed) { setDraft(null); setBad(false); if (value) onChange(null); return; }
      const iso = parseTypedDate(typed);
      if (!iso || (min && iso < min) || (max && iso > max)) { setBad(true); return; }
      setDraft(null); setBad(false);
      if (iso !== value) onChange(iso);
    };
    const hint = min && max ? `between ${fmtDate(min)} and ${fmtDate(max)}` : min ? `on or after ${fmtDate(min)}` : max ? `on or before ${fmtDate(max)}` : '';
    return (
      <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', ...style, ...(bad ? { boxShadow: `inset 0 0 0 1px ${NX.red}` } : null) }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
          <input type="text" inputMode="numeric" autoComplete="off" disabled={disabled}
            aria-label={title || 'Date'} aria-invalid={bad || undefined} placeholder={placeholder === '-' ? 'MM/DD/YYYY' : placeholder}
            value={shown}
            onChange={(e) => { setDraft(e.target.value); if (bad) setBad(false); }}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); commit(); }
              else if (e.key === 'Escape' && draft !== null) { e.stopPropagation(); setDraft(null); setBad(false); }
            }}
            style={{ flex: 1, minWidth: 0, border: 'none', background: 'transparent', padding: 0, margin: 0,
              fontFamily: FONT, fontSize: 'inherit', fontWeight: 'inherit', color: bad ? NX.red : (color || NX.ink) }} />
          <button ref={btnRef} type="button" title="Pick from a calendar" aria-label="Pick from a calendar" disabled={disabled}
            onClick={toggle} onKeyDown={onKeyDown} onPointerDown={onPointerDown}
            style={{ display: 'inline-flex', border: 'none', background: 'transparent', padding: 0, margin: 0, cursor: disabled ? 'default' : 'pointer', color: NX.faint }}>
            <CalendarDays size={15} strokeWidth={2} aria-hidden="true" />
          </button>
        </span>
        {bad && <span role="alert" style={{ position: 'absolute', top: '100%', left: 0, marginTop: 2, fontSize: 12, color: NX.red, whiteSpace: 'nowrap' }}>Type the date as MM/DD/YYYY{hint ? `, ${hint}` : ''}</span>}
        {open && rect && <CalendarPopover value={value} onChange={(v) => { setDraft(null); setBad(false); onChange(v); }} onClose={() => setOpen(false)} anchorRect={rect} anchorRef={btnRef} min={min} max={max} repeat={repeat} autoFocus={keyed} quick={quick} />}
      </span>
    );
  }

  if (compact && !value) {
    return (
      <span style={{ position: 'relative', display: 'inline-flex', ...style }}>
        <button ref={btnRef} type="button" title={title || 'Set date'} disabled={disabled} onClick={toggle} onKeyDown={onKeyDown} onPointerDown={onPointerDown}
          style={{
            width: 24, height: 24, borderRadius: '50%', border: `1.5px dashed ${NX.border}`,
            background: 'transparent', color: NX.faint, display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 0, cursor: disabled ? 'default' : 'pointer', flexShrink: 0,
          }}
        ><CalendarDays size={13} strokeWidth={2} /></button>
        {open && rect && <CalendarPopover value={value} onChange={onChange} onClose={() => setOpen(false)} anchorRect={rect} anchorRef={btnRef} min={min} max={max} repeat={repeat} autoFocus={keyed} quick={quick} />}
      </span>
    );
  }

  return (
    <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, ...style }}>
      <button
        ref={btnRef} type="button" title={title || 'Set date'} disabled={disabled}
        onClick={toggle} onKeyDown={onKeyDown} onPointerDown={onPointerDown}
        style={{
          flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
          textAlign: 'left', border: 'none', background: 'transparent', padding: 0, margin: 0, cursor: disabled ? 'default' : 'pointer',
          fontFamily: FONT, fontSize: 'inherit', fontWeight: 'inherit', whiteSpace: 'nowrap',
          color: color || (value ? NX.ink : NX.faint),
        }}
      >
        <span>{value ? (monthOnly ? `${CAL_MONTHS[Number(value.slice(5, 7)) - 1]} ${value.slice(0, 4)}` : relative ? dueWords(value) : fmtDate(value)) : placeholder}</span>
        {/* The icon is part of the button (11/13/2026): beside it, inside a <label>,
            a click on it opened the calendar and the label passed the click on
            to the label's first button, which closed it again - a flicker. */}
        {!(compact && value) && <CalendarDays size={15} strokeWidth={2} color={NX.faint} style={{ flexShrink: 0 }} aria-hidden="true" />}
      </button>
      {open && rect && <CalendarPopover value={monthOnly && value ? `${value}-01` : value} onChange={onChange} onClose={() => setOpen(false)} anchorRect={rect} anchorRef={btnRef} min={min} max={max} repeat={repeat} monthOnly={monthOnly} autoFocus={keyed} quick={quick} />}
    </span>
  );
}

/** A 12-hour time box (Oct 21 2026). `value` / `onChange` are 'HH:MM' on the
 *  24-hour clock, the way times are kept everywhere else, but it always READS
 *  "9:00 AM" - a native <input type="time"> follows the computer's region and
 *  shows 21:00 on an Indian laptop. Quarter-hour steps; a saved value off that
 *  grid is kept as an option, so opening a form never changes it. */
// `emptyLabel`: the box may be left empty - its blank option ("No Window")
// is always there, so a time can be cleared again. Without it the blank
// option shows only until a time is picked, as before.
export function TimeField({ value, onChange, style, ariaLabel = 'Time', disabled, step = 15, placeholder = 'Pick a time', emptyLabel }) {
  const v = /^\d{2}:\d{2}$/.test(value || '') ? value : '';
  const opts = [];
  for (let m = 0; m < 1440; m += step) opts.push(`${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`);
  if (v && !opts.includes(v)) { opts.push(v); opts.sort(); }
  return (
    <select value={v} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel} disabled={disabled}
      style={{ ...inputStyle, cursor: disabled ? 'default' : 'pointer', ...style }}>
      {emptyLabel ? <option value="">{emptyLabel}</option> : !v && <option value="">{placeholder}</option>}
      {opts.map((o) => <option key={o} value={o}>{formatHHMM(o)}</option>)}
    </select>
  );
}

// Loads the Nexus People directory once (deduped in api.js) → [{email,name}] for pickers.
// The curated Nexus People list. `includeExternal` adds guest/external
// identities, which the directory withholds by default - a task's Assignee and
// Collaborators offer them (Sagar, Sept 2 2026: externals do the work and need
// to be on it), while every other picker in the module keeps the staff-only
// list. `external: true` rides along so a picker can label them.
export function usePeople(includeExternal = false) {
  const [people, setPeople] = useState([]);
  useEffect(() => {
    let alive = true;
    api.getPeopleDirectory(includeExternal).then((rows) => {
      if (!alive) return;
      setPeople((rows || []).map((u) => ({
        email: (u.email || '').toLowerCase(),
        name: u.name || u.display_name || u.email,
        external: !!u.external,
      })).filter((p) => p.email));
    }).catch(() => {});
    return () => { alive = false; };
  }, [includeExternal]);
  return people;
}

// "Nobody yet", in the shape of an avatar: a dashed circle with a person-plus
// inside - the same dashed-circle-plus the Collaborators row uses to ADD
// someone, which is exactly what this cell is inviting (Sagar, Sept 2 2026).
// It replaces both the empty cell in the task lists (which read as data still
// loading) and the word "Unassigned" in the ticket list, so an unassigned row
// looks the same everywhere and lines up with the avatars above and below it.
export function UnassignedAvatar({ size = 24, title = 'Unassigned' }) {
  return (
    <span title={title} aria-label={title} style={{
      width: size, height: size, borderRadius: '50%', flexShrink: 0,
      border: `1.5px dashed ${NX.border}`, color: NX.faint, boxSizing: 'border-box',
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    }}><UserPlus size={Math.round(size * 0.5)} /></span>
  );
}

// The badge on a guest/external identity wherever one can be picked. Small and
// quiet - it labels the row, it isn't a warning.
export function ExternalTag() {
  return (
    <span style={{
      flexShrink: 0, fontSize: 11, fontWeight: 700, letterSpacing: '.03em', textTransform: 'uppercase',
      color: NX.amber, background: 'rgba(217,119,6,0.14)', borderRadius: 5, padding: '1px 5px',
    }}>External</span>
  );
}

// A compact dropdown that picks a person (email) from the directory.
// Prettify an email into a display name when the person isn't in the loaded
// directory: "sagar.shoundik@greensglobal.com" → "Sagar Shoundik".
function emailToName(email) {
  const local = String(email || '').split('@')[0];
  if (!local) return email || '';
  return local.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') || email;
}

// Mirrors task_util.PROJECT_ROLE_RANK - a role only ever implies everything
// ranked below it. Labels/descriptions match Asana's own Share dialog exactly
// (per the reference screenshots) so this reads as a direct parity build.
export const PROJECT_ROLES = {
  owner:     { label: 'Project Admin', rank: 4, description: 'Can change settings, modify, or delete the project.' },
  editor:    { label: 'Editor',        rank: 3, description: 'Can add, edit, and delete anything in the project.' },
  commenter: { label: 'Commenter',     rank: 2, description: "Can comment, but can't edit anything in the project." },
  viewer:    { label: 'Viewer',        rank: 1, description: "Can view, but can't add comments or edit the project." },
};
const PROJECT_ROLE_ORDER = ['owner', 'editor', 'commenter', 'viewer'];

// Rendered to a portal, fixed-positioned against the trigger's own rect -
// same technique as CalendarPopover above. The plain-nested-dropdown version
// got clipped by the Share modal's "Who has access" list, which needs its own
// overflow-y:auto scrollbar; a position:absolute child can never escape that.
function RolePickerPanel({ anchorRect, anchorRef, value, onChange, onClose }) {
  const ref = useRef(null);
  // The trigger is not "outside": a press on it closed the menu here and the
  // click that followed opened it again, so it could not be closed that way.
  useClickOutside([ref, anchorRef], onClose, true);
  // Escape closes the menu alone, not the Share dialog around it.
  useEscapeLayer(() => { onClose(); anchorRef?.current?.focus?.(); }, true, true);
  const W = 260, H = 260;
  // Same outer/inner split as CalendarPopover above - see rootZoom.
  const z = rootZoom();
  const left = Math.max(8, Math.min(anchorRect.right - W * z, window.innerWidth - W * z - 8)) / z;
  const flipUp = anchorRect.bottom + 6 + H * z > window.innerHeight && anchorRect.top > H * z;
  const vpos = flipUp
    ? { bottom: (window.innerHeight - anchorRect.top + 6) / z }
    : { top: (anchorRect.bottom + 6) / z };
  return createPortal(
    <div ref={ref} data-nx-esc-layer="" style={{
      position: 'fixed', left, width: W, ...vpos, background: NX.surface,
      border: `1px solid ${NX.border}`, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.18)',
      zIndex: 4100, padding: 6, fontFamily: FONT,
    }}>
      {PROJECT_ROLE_ORDER.map((key) => (
        <div key={key} onClick={() => { onChange(key); onClose(); }}
          style={{ display: 'flex', gap: 8, padding: '7px 8px', borderRadius: 8, cursor: 'pointer',
                  background: key === value ? NX.hover : 'transparent' }}>
          <div style={{ width: 16, flexShrink: 0, paddingTop: 1 }}>{key === value && <Check size={14} style={{ color: NX.blueInk }} />}</div>
          <div>
            <div style={{ fontSize: 13, fontWeight: 600, color: NX.ink }}>{PROJECT_ROLES[key].label}</div>
            <div style={{ fontSize: 12, color: NX.faint, marginTop: 1 }}>{PROJECT_ROLES[key].description}</div>
          </div>
        </div>
      ))}
    </div>,
    document.body,
  );
}

// Per-person/per-team role dropdown for the Share panel - same shape as
// Asana's (label + one-line description, checkmark on the current value).
function RolePicker({ value, onChange, disabled }) {
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState(null);
  const btnRef = useRef(null);
  const meta = PROJECT_ROLES[value] || PROJECT_ROLES.editor;
  const toggle = () => {
    if (disabled) return;
    if (open) { setOpen(false); return; }
    const r = btnRef.current?.getBoundingClientRect();
    if (r) { setRect(r); setOpen(true); }
  };
  return (
    <>
      <button ref={btnRef} type="button" disabled={disabled} onClick={toggle}
        style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'none', border: 'none',
                cursor: disabled ? 'default' : 'pointer', fontFamily: FONT, fontSize: 13,
                color: disabled ? NX.faint : NX.ink, padding: '4px 6px' }}>
        {meta.label}{!disabled && <ChevronDown size={13} style={{ color: NX.faint }} />}
      </button>
      {open && rect && (
        <RolePickerPanel anchorRect={rect} anchorRef={btnRef} value={value} onChange={onChange} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

// Full "Share" dialog - Asana parity: invite by email with a role, an
// Searchable team picker for the Share panel. PersonSelect is people-shaped
// (email is its key, it renders an Avatar) and is used in eight other places, so
// teams get their own small control rather than a risky generalization.
function TeamPicker({ teams, value, onChange, placeholder = 'Add a team…' }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  // Touch screens: no autofocus (the keyboard would cover the list) and a
  // 16px search box so iOS does not zoom - same rule as PersonSelect.
  const touch = useTouchUi();
  const chosen = teams.find((t) => t.id === value) || null;
  const shown = q ? teams.filter((t) => (t.name || '').toLowerCase().includes(q.toLowerCase())) : teams;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" onClick={() => setOpen((o) => !o)} style={{ ...btn('outline'), width: '100%', justifyContent: 'space-between' }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
          {chosen && <span style={{ width: 9, height: 9, borderRadius: 3, background: chosen.color || NX.dim, flexShrink: 0 }} />}
          <span style={{ color: chosen ? NX.ink : NX.faint, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {chosen ? chosen.name : placeholder}
          </span>
        </span>
        <ChevronDown size={15} style={{ color: NX.faint }} />
      </button>
      {open && (
        <SelectMenu anchorRef={ref} onClose={() => setOpen(false)}>
          <input className="nx-inline-edit" autoFocus={!touch} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search teams…"
            style={{ width: '100%', border: 'none', borderBottom: `1px solid ${NX.border}`, padding: '9px 12px', /* type-ok: iOS zooms a field under 16px */ fontSize: touch ? 16 : 13, fontFamily: FONT, boxSizing: 'border-box', color: NX.ink }} />
          {shown.length === 0 && <div style={{ padding: '10px 12px', fontSize: 13, color: NX.faint }}>No teams match.</div>}
          {shown.map((t) => (
            <div key={t.id} onClick={() => { onChange(t.id); setOpen(false); setQ(''); }}
              style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink }}>
              <span style={{ width: 9, height: 9, borderRadius: 3, background: t.color || NX.dim, flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name}</span>
              <span style={{ fontSize: 12, color: NX.faint }}>{(t.memberIds || []).length} people</span>
            </div>
          ))}
        </SelectMenu>
      )}
    </div>
  );
}

// org-wide/private toggle, and a "Who has access" list (owner fixed, each
// individual member and each project-scoped Team with its own role dropdown
// + remove). Roles are ENFORCED server-side (task_util.require_project_role),
// not cosmetic - a non-owner's edits here will 403; PermissionError below
// surfaces that inline instead of failing silently.
function ShareProjectModal({ project, teams, people, onClose }) {
  const { updateProject, updateTeam } = useTasks();
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('editor');
  const [inviteTeam, setInviteTeam] = useState('');
  // '' = the role the team already has. A team has ONE role, on every project
  // it is on, so adding it here changes that role only when it is picked.
  const [teamRole, setTeamRole] = useState('');
  const [roleOf, setRoleOf] = useState('');   // the team whose role the panel just changed
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const personFor = (em) => people.find((p) => p.email === em) || { email: em, name: emailToName(em) };
  const ownerEmail = (project.ownerId || '').toLowerCase();
  const memberRoles = project.memberRoles || {};
  const memberEmails = (project.memberIds || []).filter((em) => em.toLowerCase() !== ownerEmail);
  const projectTeams = (teams || []).filter((t) => teamInProject(t, project.id));

  const run = async (fn) => {
    setError(''); setBusy(true);
    try { await fn(); }
    catch (e) { setError(e?.message || 'That action needs Project Admin access.'); }
    finally { setBusy(false); }
  };

  const setMemberRole = (email, role) => run(() =>
    updateProject(project.id, { member_roles: { ...memberRoles, [email]: role } }));

  const removeMember = (email) => run(() => {
    const nextRoles = { ...memberRoles };
    delete nextRoles[email];
    return updateProject(project.id, {
      member_roles: nextRoles,
      member_emails: (project.memberIds || []).filter((em) => em !== email),
    });
  });

  const setTeamRoleFor = (team, role) => run(async () => {
    await updateTeam(team.id, { access_role: role });
    setRoleOf(teamProjectIds(team).length > 1 ? team.name : '');
  });

  // Granting a team access = adding this project to the team's project list.
  // Teams the project already has are filtered out of the picker, so the same
  // team can't be added twice.
  const availableTeams = (teams || []).filter((t) => !teamInProject(t, project.id));
  const picked = availableTeams.find((t) => t.id === inviteTeam);
  const pickedRole = picked?.accessRole || 'editor';
  const newRole = teamRole && picked && teamRole !== pickedRole ? teamRole : '';
  const roleTeam = newRole && teamProjectIds(picked).length ? picked.name : roleOf;
  const addTeam = () => {
    const team = picked;
    if (!team) return;
    run(async () => {
      await updateTeam(team.id, {
        project_ids: [...teamProjectIds(team), project.id],
        ...(newRole ? { access_role: newRole } : {}),
      });
      setInviteTeam(''); setTeamRole('');
    });
  };
  // Drop THIS project only. Sending project_id:'' would clear the team's whole
  // project list, so removing IT from one project would silently revoke it from
  // every other project it serves.
  const removeTeam = (team) => run(() => updateTeam(team.id, {
    project_ids: teamProjectIds(team).filter((id) => id !== project.id),
  }));

  const invite = () => {
    const email = (inviteEmail || '').trim().toLowerCase();
    if (!email) return;
    run(async () => {
      await updateProject(project.id, { member_roles: { ...memberRoles, [email]: inviteRole } });
      setInviteEmail('');
    });
  };

  const copyLink = () => {
    navigator.clipboard?.writeText(window.location.href).catch(() => {});
  };

  return (
    <Modal title={`Share ${project.name}`} onClose={onClose} width={480}>
      {error && (
        <div style={{ background: 'rgba(220,38,38,0.1)', color: 'var(--dk-red-ink, #dc2626)', fontSize: 13, padding: '8px 10px',
                     borderRadius: 8, marginBottom: 14 }}>{error}</div>
      )}

      <div style={{ fontSize: 13, fontWeight: 700, color: NX.ink, marginBottom: 8 }}>Invite With Email</div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, alignItems: 'flex-start' }}>
        <div style={{ flex: 1 }}>
          <PersonSelect value={inviteEmail} onChange={(em) => setInviteEmail(em || '')}
            people={people} placeholder="Add people from Nexus…" />
        </div>
        <RolePicker value={inviteRole} onChange={setInviteRole} />
        <button type="button" disabled={busy || !inviteEmail} onClick={invite} style={btn('primary')}>Invite</button>
      </div>

      {/* Teams get access as a unit - everyone on the team inherits it, which is
          how a whole department is granted a project in one step instead of
          inviting each person. */}
      <div style={{ fontSize: 13, fontWeight: 700, color: NX.ink, marginBottom: 8 }}>Add a Team</div>
      <div style={{ display: 'flex', gap: 8, marginBottom: roleTeam ? 6 : 16, alignItems: 'flex-start' }}>
        <div style={{ flex: 1 }}>
          <TeamPicker teams={availableTeams} value={inviteTeam} onChange={(id) => { if (inviteTeam) setTeamRole(''); setInviteTeam(id); setRoleOf(''); }}
            placeholder={availableTeams.length ? 'Search teams…' : 'Every team already has access'} />
        </div>
        <RolePicker value={teamRole || pickedRole} onChange={setTeamRole} />
        <button type="button" disabled={busy || !inviteTeam} onClick={addTeam} style={btn('primary')}>Add</button>
      </div>
      {roleTeam && <div style={{ fontSize: 12, color: NX.dim, marginBottom: 16 }}>The role applies to every project {roleTeam} is on.</div>}

      <div style={{ fontSize: 13, fontWeight: 700, color: NX.ink, marginBottom: 8 }}>Access Settings</div>
      <select value={project.accessLevel || 'org'} disabled={busy}
        onChange={(e) => run(() => updateProject(project.id, { access_level: e.target.value }))}
        style={{ ...inputStyle, width: '100%', marginBottom: (project.accessLevel || 'org') === 'org' ? 8 : 16 }}>
        <option value="restricted">Private - only people/teams listed below</option>
        <option value="org">Org-wide - everyone at Nexus can see this project</option>
      </select>
      {/* Neil, 12/22/2026: a project made private takes its tasks with it. */}
      {(project.accessLevel || 'org') === 'org' && (
        <div style={{ fontSize: 13, color: NX.dim, lineHeight: 1.5, marginBottom: 16 }}>
          If you make this project private, the tasks in it go private too.
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: NX.ink }}>Who Has Access</span>
      </div>
      <div className="nx-scroll" style={{ maxHeight: 260, overflowY: 'auto', border: `1px solid ${NX.border}`, borderRadius: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 10px', borderBottom: `1px solid ${NX.border}` }}>
          <Avatar email={ownerEmail} name={personFor(ownerEmail).name} size={26} />
          <span style={{ flex: 1, fontSize: 13, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {personFor(ownerEmail).name}
          </span>
          <span style={{ fontSize: 13, color: NX.faint, padding: '4px 6px' }}>Project Admin</span>
        </div>
        {projectTeams.map((t) => (
          <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 10px', borderBottom: `1px solid ${NX.border}` }}>
            <div style={{ width: 26, height: 26, borderRadius: '50%', background: NX.surface2, flexShrink: 0,
                         display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: NX.dim }}>
              {t.name?.[0]?.toUpperCase() || 'T'}
            </div>
            <div style={{ flex: 1, overflow: 'hidden' }}>
              <div style={{ fontSize: 13, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name}</div>
              <div style={{ fontSize: 12, color: NX.faint }}>{(t.memberIds || []).length} people</div>
            </div>
            <RolePicker value={t.accessRole || 'editor'} onChange={(r) => setTeamRoleFor(t, r)} disabled={busy} />
            <button type="button" disabled={busy} onClick={() => removeTeam(t)} title="Remove team from this project"
              style={{ ...btn('ghost'), padding: 5, color: NX.faint }}><X size={14} /></button>
          </div>
        ))}
        {memberEmails.map((em) => (
          <div key={em} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 10px', borderBottom: `1px solid ${NX.border}` }}>
            <Avatar email={em} name={personFor(em).name} size={26} />
            <span style={{ flex: 1, fontSize: 13, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {personFor(em).name}
            </span>
            <RolePicker value={memberRoles[em] || 'editor'} onChange={(r) => setMemberRole(em, r)} disabled={busy} />
            <button type="button" disabled={busy} onClick={() => removeMember(em)} title="Remove Access"
              style={{ ...btn('ghost'), padding: 5, color: NX.faint }}><X size={14} /></button>
          </div>
        ))}
        {!projectTeams.length && !memberEmails.length && (
          <div style={{ padding: '14px 10px', fontSize: 13, color: NX.faint, textAlign: 'center' }}>
            Only the project admin has access so far.
          </div>
        )}
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
        <button type="button" onClick={copyLink} style={btn('outline')}>Copy project link</button>
      </div>
    </Modal>
  );
}

// "Who has access" - the avatar-stack trigger in the project header, mirroring
// Asana's Share button/dialog. Sourced from the same three grants
// task_util.visible_project_ids() actually reads (owner, TaskProject.member_
// emails, TaskTeam rosters), so the stack is never wrong about who can see the
// project - clicking it opens the full editable Share panel (ShareProjectModal).
export function ProjectAccessButton({ project, teams, people }) {
  const [shareOpen, setShareOpen] = useState(false);
  if (!project) return null;
  const personFor = (em) => people.find((p) => p.email === em) || { email: em, name: emailToName(em) };
  const ownerEmail = (project.ownerId || '').toLowerCase();
  const memberEmails = Array.isArray(project.memberIds) ? project.memberIds : [];
  const projectTeams = (teams || []).filter((t) => teamInProject(t, project.id));
  const allEmails = Array.from(new Set(
    [ownerEmail, ...memberEmails, ...projectTeams.flatMap((t) => t.memberIds || [])].filter(Boolean)
  ));
  const stackShown = allEmails.slice(0, 3);
  const overflow = allEmails.length - stackShown.length;
  return (
    <>
      <button type="button" onClick={() => setShareOpen(true)} title="Share - manage who has access"
        style={{ display: 'flex', alignItems: 'center', background: 'none', border: `1px solid ${NX.border}`, borderRadius: 20, padding: '3px 8px 3px 3px', cursor: 'pointer', fontFamily: FONT }}>
        <span style={{ display: 'flex' }}>
          {stackShown.map((em, i) => (
            <span key={em} style={{ marginLeft: i === 0 ? 0 : -8, display: 'flex', border: `2px solid ${NX.surface}`, borderRadius: '50%' }}>
              <Avatar email={em} name={personFor(em).name} size={24} />
            </span>
          ))}
        </span>
        {overflow > 0 && <span style={{ marginLeft: 6, fontSize: 12, color: NX.dim, fontWeight: 600 }}>+{overflow}</span>}
        <span style={{ marginLeft: stackShown.length ? 6 : 0, fontSize: 13, color: NX.dim, fontWeight: 600 }}>Share</span>
      </button>
      {shareOpen && (
        <ShareProjectModal project={project} teams={teams} people={people} onClose={() => setShareOpen(false)} />
      )}
    </>
  );
}

// Menu panel shared by the three select controls below. Rendered in a PORTAL at
// fixed coordinates rather than absolutely inside the field: an absolutely
// positioned panel is clipped by whatever scroll container it lives in, which
// is why the Members search results in the Create-a-Team modal were invisible
// until you scrolled the modal (Sagar, Aug 26). Flips above the field when
// there is no room below, and caps its height to the space actually there.
// It also owns dismissal - a click inside a portal is NOT inside the field's
// own ref, so each field cannot judge "outside" for itself any more.
export function SelectMenu({ anchorRef, onClose, children, minWidth = 0, tallest = 280 }) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);
  // Phones place the menu inside the VISUAL viewport (the part above the
  // keyboard), the way components/AnchoredMenu.jsx does - measured against
  // window.innerHeight it could open straight down behind the keyboard. Any
  // touch screen (useTouchUi), so a landscape phone gets it too.
  const isMobile = useTouchUi();
  useLayoutEffect(() => {
    const place = () => {
      const a = anchorRef.current?.getBoundingClientRect();
      if (!a) return;
      // anchor rect / innerHeight are in the OUTER space, CSS lengths in the
      // INNER one - see rootZoom (same dance as CalendarPopover).
      const z = rootZoom();
      const GAP = 4, EDGE = 8, MAX = tallest;
      const v = isMobile ? readVisualViewport() : null;
      if (v) {
        const vBottom = v.top + v.height - (v.clear || 0);   // above iOS's keyboard strip
        const below = vBottom - a.bottom - GAP - EDGE;
        const above = a.top - v.top - GAP - EDGE;
        const up = below < above && below < Math.min(MAX, 280) * z;   // a tall menu still opens down where an ordinary one would
        const room = v.width / z - EDGE * 2;
        const width = Math.min(Math.max(a.width / z, minWidth), room);
        const left = Math.max((v.left + EDGE) / z, Math.min(a.left / z, (v.left + v.width - EDGE) / z - width));
        setPos({
          left, width,
          maxHeight: Math.min(MAX, Math.max(96, (up ? above : below) / z)),
          // Opening upward, the menu's bottom edge sits on the trigger's top:
          // `top` + translateY(-100%), so no layout-viewport height is needed
          // (iOS reports that one differently with the keyboard up).
          top: (up ? a.top - GAP : a.bottom + GAP) / z,
          lift: up,
        });
        return;
      }
      const below = window.innerHeight - a.bottom - GAP - EDGE;
      const above = a.top - GAP - EDGE;
      const up = below < above && below < Math.min(MAX, 280) * z;   // a tall menu still opens down where an ordinary one would
      // A menu is at least as wide as its trigger, and at least `minWidth` -
      // a narrow trigger (the bulk bar's "Assign...") would otherwise hand its
      // own width to the menu and truncate every name to "Ash Ben...".
      // Then kept inside the viewport: widening rightwards off-screen would
      // trade one unreadable menu for another.
      const room = window.innerWidth / z - EDGE * 2;
      const width = Math.min(Math.max(a.width / z, minWidth), room);
      const left = Math.max(EDGE / z, Math.min(a.left / z, window.innerWidth / z - EDGE / z - width));
      setPos({
        left, width,
        maxHeight: Math.max(140, Math.min(MAX, (up ? above : below) / z)),
        ...(up ? { bottom: (window.innerHeight - a.top + GAP) / z } : { top: (a.bottom + GAP) / z }),
      });
    };
    place();
    // Capture phase so the modal's own scroll container re-places it too.
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    // Phones: the keyboard opening (tapping the search box) resizes only the
    // visual viewport.
    const vv = isMobile ? window.visualViewport : null;
    vv?.addEventListener('resize', place);
    vv?.addEventListener('scroll', place);
    return () => {
      window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true);
      vv?.removeEventListener('resize', place); vv?.removeEventListener('scroll', place);
    };
  }, [anchorRef, minWidth, tallest, isMobile]);
  // Phones, for every menu built on this one (including callers that pass
  // their own search box): a field under 16px makes iOS zoom the page when it
  // takes focus, and a search box focused on open throws the keyboard up over
  // the list being picked from. Tap the box to search.
  const placed = !!pos;
  useLayoutEffect(() => {
    if (!isMobile || !placed || !ref.current) return;
    ref.current.querySelectorAll('input, textarea').forEach((el) => {
      if (parseFloat(el.style.fontSize || '16') < 16) el.style.fontSize = '16px';
    });
    if (ref.current.contains(document.activeElement)) document.activeElement.blur();
  }, [isMobile, placed]);
  useEffect(() => {
    const onDoc = (e) => {
      if (ref.current?.contains(e.target)) return;
      if (anchorRef.current?.contains(e.target)) return;
      onClose();
    };
    // Escape closes the menu, NOT the Create Task modal around it (whose own
    // Escape listener sits on window) - window capture runs first, the same
    // as AnchoredMenu - and hands focus back to the field, so Tab carries on
    // from there. A box inside the menu with its own Escape (TeamPicks' team
    // name) opts out with data-own-escape.
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.target?.closest?.('[data-own-escape]')) return;
      e.stopPropagation();
      onClose();
      const a = anchorRef.current;
      (a?.matches?.('button, input') ? a : a?.querySelector?.('button, input'))?.focus?.();
    };
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onKey, true); };
  }, [onClose, anchorRef]);
  if (!pos) return null;
  return createPortal(
    <div ref={ref} data-nx-esc-layer="" className="nx-scroll" style={{
      position: 'fixed', left: pos.left, width: pos.width, maxHeight: pos.maxHeight,
      ...(pos.top !== undefined ? { top: pos.top } : { bottom: pos.bottom }),
      ...(pos.lift ? { transform: 'translateY(-100%)' } : null),
      background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10,
      boxShadow: '0 12px 32px rgba(0,0,0,0.16)', zIndex: 5000, overflowY: 'auto', fontFamily: FONT,
      ...(isMobile ? { overscrollBehavior: 'contain' } : null),
    }}>
      {children}
    </div>,
    document.body,
  );
}

// The search box at the top of a SelectMenu. Phones: 16px, so iOS does not
// zoom the page when it is tapped.
const menuSearchStyle = (isMobile) => ({
  width: '100%', border: 'none', borderBottom: `1px solid ${NX.border}`, padding: isMobile ? '11px 12px' : '9px 12px',
  fontSize: isMobile ? 16 : 13, /* type-ok: iOS zooms a field under 16px */ fontFamily: FONT, boxSizing: 'border-box', background: 'transparent', color: NX.ink,
});
// Option rows: a 40px floor on phones, so each is a comfortable tap target.
const menuRowTall = (isMobile) => (isMobile ? { minHeight: 40, boxSizing: 'border-box' } : null);

// A group caption inside a picker menu ("Frequent", "All") - the same small
// caps SearchSelect's group headers use. Not clickable, not a row.
export function MenuCaption({ children, inset = 12 }) {
  return (
    <div role="presentation" style={{
      padding: `9px ${inset}px 4px`, fontSize: 11, fontWeight: 700, letterSpacing: '.06em',
      textTransform: 'uppercase', color: NX.faint, cursor: 'default', userSelect: 'none',
    }}>{children}</div>
  );
}

// PersonSelect's "Unassigned" row, as an item the keyboard can land on.
const UNASSIGNED_ROW = { email: '', name: 'Unassigned' };

/** `addButton`: for adding someone rather than filling a field - a green
 *  plus button joins the dropdown on its right (either opens the list), and
 *  the list has no Unassigned row.
 *  `allowNone` false: a required field - no row that clears it. `noneLabel`
 *  names that row where "Unassigned" is the wrong word ("No Manager").
 *  `style` merges into the trigger, so a form can match its other boxes.
 *  `id` puts the form's <label htmlFor> on the trigger; `ariaLabel` names it
 *  (with the chosen person) where there is no such label. */
export function PersonSelect({ value, onChange: onChangeRaw, people, placeholder = 'Unassigned', disabled = false, addButton = false, allowNone = true, noneLabel = 'Unassigned', style = null, ariaLabel, id, autoFocus = false }) {
  const onChange = (v) => { noteEdit(ref.current, value, v); onChangeRaw(v); };   // the popup it sits in is told
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const touch = useTouchUi();
  const [q, setQ] = useState('');
  const ref = useRef(null);
  const sel = people.find((p) => p.email === value);
  // A value can be set to someone not in the loaded directory (e.g. the current
  // user before the People directory has loaded / when it's empty). Still show
  // them - derive a display name from the email - rather than the placeholder.
  const chosen = sel || (value ? { email: value, name: emailToName(value) } : null);
  const filtered = matchPeople(people, q);
  const triggerRef = useRef(null);
  // "Unassigned" is a row the keyboard can reach only while nothing is typed -
  // a search that matches nobody must not make Enter clear the field.
  const typed = q.trim() !== '';
  const noneRow = !typed && !addButton && allowNone;
  // Nothing typed: the people picked lately first, under "Recent" - the same
  // look as the Collaborators field's Frequent group (lib/recentPeople.js).
  // Read when the menu opens, so a pick never reshuffles an open list.
  const [recent, setRecent] = useState([]);
  const top = typed ? [] : recent;
  const items = [...(noneRow ? [UNASSIGNED_ROW] : []), ...top, ...filtered];
  const close = (refocus = true) => { setOpen(false); setQ(''); if (refocus) triggerRef.current?.focus(); };
  const openMenu = (query = '') => { setQ(query); setRecent(recentRows(people)); setOpen(true); };
  const toggleOpen = () => (open ? setOpen(false) : openMenu());
  const choose = (p) => {
    if (p !== UNASSIGNED_ROW) noteRecentPerson(p.email);
    onChange(p === UNASSIGNED_ROW ? null : p.email); close();
  };
  const nav = useListNav(items, {
    open, query: q, onPick: choose,
    startAt: items.findIndex((p) => (p === UNASSIGNED_ROW ? !value : p.email === value)),
    onTab: (p, back) => {
      if (p && p !== UNASSIGNED_ROW) noteRecentPerson(p.email);
      if (p) onChange(p === UNASSIGNED_ROW ? null : p.email);
      close(false);
      focusNextField(triggerRef.current, back);
    },
  });
  return (
    <div ref={ref} style={{ position: 'relative', ...(addButton ? { display: 'flex' } : null) }}>
      <button ref={triggerRef} id={id} autoFocus={autoFocus} type="button" disabled={disabled} onClick={toggleOpen}
        aria-label={ariaLabel ? `${ariaLabel}: ${chosen ? chosen.name : placeholder}` : undefined}
        onKeyDown={(e) => { if (!open && !touch) openPickerOnKey(e, openMenu); }}
        style={{ ...btn('outline'), width: '100%', justifyContent: 'space-between', opacity: disabled ? 0.6 : 1, cursor: disabled ? 'not-allowed' : 'pointer',
          ...(addButton ? { flex: 1, minWidth: 0, borderTopRightRadius: 0, borderBottomRightRadius: 0 } : null), ...style }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
          {chosen ? <Avatar email={chosen.email} name={chosen.name} size={20} card={false} /> : null}
          <span style={{ color: chosen ? NX.ink : NX.faint, overflow: 'hidden', textOverflow: 'ellipsis' }}>{chosen ? chosen.name : placeholder}</span>
        </span>
        <ChevronDown size={15} style={{ color: NX.faint }} />
      </button>
      {addButton && (
        <button type="button" disabled={disabled} tabIndex={-1} aria-label={placeholder.replace(/…$/, '')} title={placeholder.replace(/…$/, '')}
          onClick={toggleOpen}
          style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 36, flexShrink: 0, padding: 0,
            background: NX.green, color: '#fff', border: `1px solid ${NX.green}`, borderRadius: '0 8px 8px 0',
            cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.6 : 1 }}>
          <Plus size={16} strokeWidth={2.5} />
        </button>
      )}
      {open && !disabled && (
        <SelectMenu anchorRef={ref} onClose={() => close(false)}>
          {/* Desktop focuses the search box on open; a phone waits for a tap
              (see SelectMenu) rather than covering the list with the keyboard. */}
          <input autoFocus={!touch} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people…"
            {...nav.inputProps} onFocus={caretToEnd} onKeyDown={nav.onKeyDown}
            style={menuSearchStyle(touch)} />
          <div role="listbox">
            {!addButton && allowNone && (
              <div className="nx-menu-row" {...(typed ? null : nav.optionProps(0))} onClick={() => choose(UNASSIGNED_ROW)}
                style={{ padding: '8px 12px', fontSize: 13, color: NX.dim, cursor: 'pointer', ...(isMobile ? { display: 'flex', alignItems: 'center', ...menuRowTall(true) } : null) }}>{noneLabel}</div>
            )}
            {top.length > 0 && <MenuCaption>Recent</MenuCaption>}
            {top.map((p, i) => (
              <div key={'r:' + p.email} className="nx-menu-row" {...nav.optionProps((noneRow ? 1 : 0) + i)} onClick={() => choose(p)}
                style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink, ...menuRowTall(isMobile) }}>
                <Avatar email={p.email} name={p.name} size={22} card={false} />
                <span style={{ flex: 1 }}>{p.name}</span>
                {p.email === value && <Check size={14} style={{ color: NX.blueInk }} />}
              </div>
            ))}
            {top.length > 0 && <MenuCaption>All</MenuCaption>}
            {filtered.map((p, i) => (
              <div key={p.email} className="nx-menu-row" {...nav.optionProps((noneRow ? 1 : 0) + top.length + i)} onClick={() => choose(p)}
                style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink, ...menuRowTall(isMobile) }}>
                <Avatar email={p.email} name={p.name} size={22} card={false} />
                <span style={{ flex: 1 }}>{p.name}</span>
                {p.email === value && <Check size={14} style={{ color: NX.blueInk }} />}
              </div>
            ))}
          </div>
        </SelectMenu>
      )}
    </div>
  );
}

// Multi-select sibling of PersonSelect - same directory, search and avatars, but
// picks stay selected and the menu stays open so several people can be added in
// one go. `value` is an array of emails; onChange receives a new array.
// `frequent` (emails, best first) puts a "Frequent" group above an "All" group
// while nothing is typed - the Collaborators field passes it; a search is one
// flat ranked list, as before. A field without `frequent` shows the people
// picked lately as "Recent" the same way (Oct 25 2026).
// `teams` (the module's teams) adds a "Teams" group whose rows add or remove a
// whole roster at once - see teamPicks.jsx; `onSaveTeam` lets the current
// selection be kept as a team. Both are for the Collaborators field; an
// assignee list leaves them off.
export function PersonMultiSelect({ value, onChange: onChangeRaw, people, placeholder = 'Select people', addTitle = 'Add people', frequent = null, teams = null, onSaveTeam = null }) {
  const onChange = (v) => { noteEdit(ref.current, value, v); onChangeRaw(v); };   // the popup it sits in is told
  const [open, setOpen] = useState(false);
  // Phones: the menu is a panel over the form, so it hides the very field it
  // just wrote to - close it once a name is picked. Desktop keeps it open,
  // where it sits beside the field and adding three people in a row is the
  // point of a multi-select.
  const isMobile = useIsMobile();
  // Any touch screen: no autofocus (the keyboard would cover the list) and a
  // 16px search box (iOS zooms on anything smaller) - same rule as PersonSelect.
  const touch = useTouchUi();
  const [q, setQ] = useState('');
  const ref = useRef(null);
  const queryRef = useRef(null);
  const emails = Array.isArray(value) ? value : [];
  const personFor = (em) => people.find((p) => p.email === em) || { email: em, name: emailToName(em) };
  // Unfiltered (no query) still wants A-Z, so it's the flat directory order,
  // not "first name prefix" ranking - matchPeople only ranks when there's a
  // query to rank against; the alphabetical fallback lives here.
  const filtered = q ? matchPeople(people, q)
    : people.slice().sort((a, b) => (a.name || '').localeCompare(b.name || '', 'en', { sensitivity: 'base' }));
  // Nothing typed: Frequent when the field has it (Collaborators), else the
  // people picked lately as "Recent" (lib/recentPeople.js) - read when the
  // menu opens, so a pick never reshuffles the list under the pointer.
  const [recent, setRecent] = useState([]);
  const topLabel = frequent ? 'Frequent' : 'Recent';
  const top = q ? [] : (frequent ? frequentRows(people, frequent) : recent);
  const openMenu = (query = '') => { setQ(query); setRecent(recentRows(people)); setOpen(true); };
  const teamRows = teams ? pickableTeams(teams, people, q).length : 0;
  const toggle = (em) => onChange(emails.includes(em) ? emails.filter((x) => x !== em) : [...emails, em]);
  // Removing a chip leaves the menu up - you're still editing the list; only
  // adding a name is the "done, get out of the way" moment.
  const afterPick = (adding) => {
    if (!adding) return;
    // The name is on the trigger now, so the query that found it is spent -
    // clear it (and take focus back) so the next name can just be typed.
    setQ('');
    if (isMobile) setOpen(false);
    else if (!touch) queryRef.current?.focus();
  };
  const pick = (em) => {
    const adding = !emails.includes(em);
    if (adding) noteRecentPerson(em);
    toggle(em);
    afterPick(adding);
  };
  const triggerRef = useRef(null);
  const close = (refocus = true) => { setOpen(false); setQ(''); if (refocus) triggerRef.current?.focus(); };
  // Keyboard order is display order: Frequent, then everyone (a frequent
  // person is in both, and can be reached in either).
  const navItems = [...top, ...filtered];
  const nav = useListNav(navItems, {
    open, query: q, onPick: (p) => pick(p.email),
    // Tab only ever ADDS the highlighted person - tabbing past someone
    // already on the list must not take them off.
    onTab: (p, back) => {
      if (p && !emails.includes(p.email)) { noteRecentPerson(p.email); onChange([...emails, p.email]); }
      close(false);
      focusNextField(triggerRef.current, back);
    },
  });
  // One row; a Frequent person also appears under All, so the key carries
  // which group it is in. `navIndex` is its place in navItems.
  const personRow = (p, keyPrefix, navIndex) => {
    const on = emails.includes(p.email);
    return (
      <div key={keyPrefix + p.email} className="nx-menu-row" {...nav.optionProps(navIndex)} onClick={() => pick(p.email)} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink, ...menuRowTall(isMobile) }}>
        <Avatar email={p.email} name={p.name} size={22} card={false} />
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
        {/* Externals are offered here, so say which they are - putting a
            partner on a task is a different decision from putting a
            colleague on it. */}
        {p.external && <ExternalTag />}
        {on && <Check size={14} style={{ color: NX.blueInk }} />}
      </div>
    );
  };
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button ref={triggerRef} type="button" onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if (open || touch) return;
          // Backspace on the closed field takes the last person off - the
          // keyboard's way to the chips' x (which are out of the Tab order).
          if (e.key === 'Backspace' && emails.length) { e.preventDefault(); onChange(emails.slice(0, -1)); return; }
          openPickerOnKey(e, openMenu);
        }}
        style={{ ...btn('outline'), width: '100%', justifyContent: 'space-between', height: 'auto', minHeight: 36, padding: '5px 10px' }}>
        {/* Chips scroll past ~3 rows rather than growing the field without bound -
            in a narrow grid column each chip takes its own row. */}
        <span className="nx-scroll" style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', maxHeight: 96, overflowY: 'auto' }}>
          {emails.length === 0 && <span style={{ color: NX.faint }}>{placeholder}</span>}
          {emails.map((em) => {
            const p = personFor(em);
            return (
              <span key={em} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: NX.surface2, border: `1px solid ${NX.border}`, borderRadius: 20, padding: '2px 7px 2px 2px', fontSize: 12, color: NX.ink }}>
                <Avatar email={p.email} name={p.name} size={18} card={false} />
                {p.name}
                {/* A span, not a button - this sits inside the dropdown trigger button.
                    Out of the Tab order (tabIndex -1): each chip used to be a
                    stop of its own, so tabbing past a field with three people
                    on it took five presses. Backspace on the field, or the
                    person's row in the menu, takes someone off instead. */}
                <span role="button" tabIndex={-1} title={`Remove ${p.name}`}
                  onClick={(e) => { e.stopPropagation(); toggle(em); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); toggle(em); } }}
                  style={{ display: 'inline-flex', cursor: 'pointer', color: NX.faint }}>
                  <X size={11} />
                </span>
              </span>
            );
          })}
          {/* The same dashed person-plus the Collaborators row uses. "Add
              another one of these" is what people look for after a chip; the
              chevron alone reads as "replace", not "add" (Sagar, Aug 26).
              A span, not a button - it sits inside the dropdown trigger, and
              its click opens that same menu. */}
          <span role="button" tabIndex={-1} title={addTitle} aria-label={addTitle}
            onClick={(e) => { e.stopPropagation(); if (!open) openMenu(); }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); if (!open) openMenu(); } }}
            style={{
              width: 22, height: 22, borderRadius: '50%', border: `1.5px dashed ${NX.border}`,
              color: NX.faint, cursor: 'pointer', flexShrink: 0,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            }}>
            <UserPlus size={12} />
          </span>
        </span>
        <ChevronDown size={15} style={{ color: NX.faint, flexShrink: 0 }} />
      </button>
      {open && (
        <SelectMenu anchorRef={ref} onClose={() => close(false)}>
          <input ref={queryRef} autoFocus={!touch} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people…"
            {...nav.inputProps} onFocus={caretToEnd}
            onKeyDown={(e) => {
              // Enter takes the highlighted person; when the search matches a
              // team and nobody, it takes that team instead of doing nothing.
              const team = (e.key === 'Enter' && !navItems.length && teams) ? firstTeamPick(teams, people, q) : null;
              if (team) { e.preventDefault(); const r = toggleRoster(emails, team.roster); onChange(r.next); afterPick(r.adding); return; }
              if (e.key === 'Backspace' && !q && emails.length) { e.preventDefault(); onChange(emails.slice(0, -1)); return; }
              nav.onKeyDown(e);
            }}
            style={menuSearchStyle(touch)} />
          {teams && <TeamPicks teams={teams} people={people} selected={emails} query={q} inset={12} rowPad="8px 12px"
            onSaveTeam={onSaveTeam} onChange={(next, adding) => { onChange(next); afterPick(adding); }} />}
          {top.length > 0 && <MenuCaption>{topLabel}</MenuCaption>}
          {top.map((p, i) => personRow(p, 'f:', i))}
          {top.length > 0 ? <MenuCaption>All</MenuCaption> : (teamRows > 0 && filtered.length > 0 && <MenuCaption>People</MenuCaption>)}
          {filtered.map((p, i) => personRow(p, '', top.length + i))}
          {filtered.length === 0 && teamRows === 0 && (
            <div style={{ padding: '10px 12px', fontSize: 13, color: NX.faint }}>
              {q ? `No people match “${q}”.` : 'No people in the directory.'}
            </div>
          )}
        </SelectMenu>
      )}
    </div>
  );
}

// Stable three-tier order for a filtered option list (SearchSelect).
function rankOptions(list, query) {
  const tier = (o) => {
    const label = (o.label || '').toLowerCase();
    if (label.startsWith(query)) return 0;
    return label.split(/\s+/).some((w) => w.startsWith(query)) ? 1 : 2;
  };
  return list.map((o, i) => ({ o, i, t: tier(o) })).sort((a, b) => a.t - b.t || a.i - b.i).map((x) => x.o);
}

// The dashed circle an EMPTY cell of the task table wears - the same mark
// as an empty Due Date (DateField compact) and empty Collaborators, so a
// missing value reads as missing at a glance. Neil, 12/11/2026: "No project"
// alone "blends in too easily with the others". Decorative: the words beside
// it say what is missing.
export function EmptyMark({ icon: Icon, size = 24 }) {
  return (
    <span aria-hidden="true" data-testid="empty-mark" style={{
      width: size, height: size, borderRadius: '50%', border: `1.5px dashed ${NX.border}`,
      color: NX.faint, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
    }}><Icon size={size < 24 ? 11 : 13} strokeWidth={2} /></span>
  );
}

// A one-shot searchable picker: the trigger always shows its placeholder and
// picking fires `onPick` rather than storing a value. Built for the bulk-action
// bar, whose "Assign..." and "Move To..." were native <select>s - fine at ten
// options, unusable at the ~150 people and ~90 projects a real workspace has,
// where finding one meant scrolling a list you cannot type into.
//
// Options are `{ id, label }`; `keywords` on an option adds extra searchable
// text (an email, say) that is matched but not displayed. An option marked
// `header: true` is a group caption instead: it renders as a small label, is
// not clickable, and drops out of a search (its members carry their own
// searchable text, and a caption left stranded above no results reads as a
// group that came back empty).
export function SearchSelect({
  options, onPick, placeholder = 'Select...', searchPlaceholder = 'Search...',
  emptyText = 'Nothing to choose from.', buttonStyle, renderOption, menuMinWidth = 260,
  value, lead = null, filter = null,
}) {
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const touch = useTouchUi();
  const [q, setQ] = useState('');
  const ref = useRef(null);
  const query = q.trim().toLowerCase();
  // A search ranks a label that starts with it, then one with a word that
  // starts with it, then any other match - "sai" finds Sai before Charmi
  // Desai (Oct 25 2026, the same order every people picker uses).
  // `filter(options, typed)`: the caller's own search (an Entities field finds
  // an option by its Intacct number - entityCodes.searchOptions).
  const shown = query && filter ? filter(options, q)
    : query
    ? rankOptions(options.filter((o) => !o.header && `${o.label || ''} ${o.keywords || ''}`.toLowerCase().includes(query)), query)
    : options;
  const triggerRef = useRef(null);
  const close = (refocus = true) => { setOpen(false); setQ(''); if (refocus) triggerRef.current?.focus(); };
  const pickable = shown.filter((o) => !o.header);
  const nav = useListNav(pickable, {
    open, query: q,
    startAt: value !== undefined ? pickable.findIndex((o) => o.id === value) : 0,
    onPick: (o) => { onPick(o.id); close(); },
    onTab: (o, back) => { if (o) onPick(o.id); close(false); focusNextField(triggerRef.current, back); },
  });
  // Two roles in one control. Given `value` it is a FIELD: the trigger shows
  // the current selection and a tick marks it in the list. Without one it is a
  // COMMAND (the bulk bar's "Assign..."), whose trigger always reads as its
  // placeholder because nothing stays selected.
  const chosen = value !== undefined ? options.find((o) => o.id === value) : null;
  const label = value !== undefined ? (chosen?.label || placeholder) : placeholder;
  const muted = value !== undefined && !chosen;
  return (
    // minWidth:0 on the wrapper as well as the label: dropped into a flex or
    // grid cell (the task table's Project column) this div is the flex item,
    // and an item that will not shrink past its content painted a long project
    // name straight over the Due Date column.
    <div ref={ref} style={{ position: 'relative', minWidth: 0 }}>
      <button ref={triggerRef} type="button" onClick={() => (open ? close(false) : setOpen(true))}
        onKeyDown={(e) => { if (!open && !touch) openPickerOnKey(e, (k) => { setQ(k); setOpen(true); }); }}
        title={typeof label === 'string' ? label : undefined}
        style={{ ...btn('outline'), justifyContent: 'space-between', gap: 8, overflow: 'hidden', fontWeight: value !== undefined ? 400 : undefined, ...buttonStyle }}>
        {/* minWidth:0 is what actually lets the label ellipsis: a flex child
            floors at its content width without it, so a long project name
            spilled out of a table cell and over the next column instead. */}
        {/* `lead` sits in front of the words - the task table's empty Project
            cell puts its dashed mark there (Neil, 12/11/2026). */}
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {lead}
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: muted ? NX.faint : undefined }}>{label}</span>
        </span>
        <ChevronDown size={15} style={{ flexShrink: 0, opacity: 0.75 }} />
      </button>
      {open && (
        <SelectMenu anchorRef={ref} onClose={() => close(false)} minWidth={menuMinWidth}>
          <input autoFocus={!touch} value={q} onChange={(e) => setQ(e.target.value)} placeholder={searchPlaceholder}
            {...nav.inputProps} onFocus={caretToEnd} onKeyDown={nav.onKeyDown}
            style={menuSearchStyle(touch)} />
          {shown.map((o) => (o.header ? (
            <div key={o.id} style={{
              padding: '9px 12px 4px', fontSize: 11, fontWeight: 700, letterSpacing: '.06em',
              textTransform: 'uppercase', color: NX.faint, cursor: 'default', userSelect: 'none',
            }}>{o.label}</div>
          ) : (
            <div key={o.id} className="nx-menu-row" {...nav.optionProps(pickable.indexOf(o))} onClick={() => { onPick(o.id); close(); }}
              style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink, ...menuRowTall(isMobile) }}>
              {renderOption ? renderOption(o) : (
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.label}</span>
              )}
              {value !== undefined && o.id === value && <Check size={14} style={{ color: NX.blueInk, flexShrink: 0 }} />}
            </div>
          )))}
          {shown.length === 0 && (
            <div style={{ padding: '10px 12px', fontSize: 13, color: NX.faint }}>
              {query ? `No matches for “${q.trim()}”.` : emptyText}
            </div>
          )}
        </SelectMenu>
      )}
    </div>
  );
}

// Generic sibling of PersonMultiSelect for non-people options (projects, tags…).
// Same grammar - chips in the trigger, a searchable checkbox menu below - so a
// long list collapses to one control instead of a scrolling wall of checkboxes
// that pushes the rest of a modal off screen.
// `options` is [{ id, label }]; `value`/`onChange` are arrays of ids.
// `placeholderInk`: the placeholder reads as a value ("All Companies" = all), not
// as a hint; `triggerStyle` lines the trigger up with the selects beside it.
// `filter` (a list filter, Neil 12/10/2026): with anything picked the trigger
// turns the brand color and its arrow becomes an X that takes every pick off -
// the same look as components/filters/FilterSelect.jsx. `label` names it.
export function ChipMultiSelect({ value, onChange, options, placeholder = 'Select…', searchPlaceholder = 'Search…', emptyText = 'Nothing to choose from.', placeholderInk = false, triggerStyle, filter = false, label }) {
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const touch = useTouchUi();
  const [q, setQ] = useState('');
  const ref = useRef(null);
  const ids = Array.isArray(value) ? value : [];
  const labelFor = (id) => options.find((o) => o.id === id)?.label || id;
  const filtered = q ? options.filter((o) => (o.label || '').toLowerCase().includes(q.toLowerCase())) : options;
  const toggle = (id) => onChange(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
  const triggerRef = useRef(null);
  const filterOn = filter && ids.length > 0;
  const onStyle = filterOn ? { borderColor: 'var(--wk-brand)', background: 'var(--wk-brand-tint)', color: 'var(--wk-brand-ink)' } : null;
  const nav = useListNav(filtered, {
    open, query: q,
    onPick: (o) => { toggle(o.id); setQ(''); },
    // Tab only adds - see PersonMultiSelect.
    onTab: (o, back) => {
      if (o && !ids.includes(o.id)) onChange([...ids, o.id]);
      setOpen(false); setQ('');
      focusNextField(triggerRef.current, back);
    },
  });
  return (
    <div ref={ref} style={{ position: 'relative', minWidth: 0 }}>
      <button ref={triggerRef} type="button" onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (open || touch) return;
          if (e.key === 'Backspace' && ids.length) { e.preventDefault(); onChange(ids.slice(0, -1)); return; }
          openPickerOnKey(e, (k) => { setQ(k); setOpen(true); });
        }}
        aria-label={filter && label ? (filterOn ? `${label}: ${ids.map(labelFor).join(', ')}` : placeholder) : undefined}
        style={{ ...btn('outline'), width: '100%', justifyContent: 'space-between', height: 'auto', minHeight: 36, padding: '5px 10px', textAlign: 'left', ...triggerStyle, ...onStyle }}>
        <span className="nx-scroll" style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', maxHeight: 96, overflowY: 'auto' }}>
          {ids.length === 0 && <span style={{ color: placeholderInk ? NX.ink : NX.faint, fontWeight: 400 }}>{placeholder}</span>}
          {/* One pick in a filter reads as plain words, like a FilterSelect. */}
          {filterOn && ids.length === 1 && (
            <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{labelFor(ids[0])}</span>
          )}
          {!(filterOn && ids.length === 1) && ids.map((id) => (
            <span key={id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: filterOn ? 'var(--card)' : NX.surface2, border: `1px solid ${filterOn ? 'var(--wk-brand)' : NX.border}`, borderRadius: 20, padding: '2px 7px', fontSize: 12, color: filterOn ? 'var(--wk-brand-ink)' : NX.ink, fontWeight: filterOn ? 600 : undefined, maxWidth: '100%' }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{labelFor(id)}</span>
              {/* A span, not a button - this sits inside the dropdown trigger button. */}
              <span role="button" tabIndex={-1} title={`Remove ${labelFor(id)}`}
                onClick={(e) => { e.stopPropagation(); toggle(id); }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); toggle(id); } }}
                style={{ display: 'inline-flex', cursor: 'pointer', color: filterOn ? 'inherit' : NX.faint, flexShrink: 0 }}>
                <X size={11} />
              </span>
            </span>
          ))}
        </span>
        {filterOn ? (
          /* A span, not a button - it sits inside the trigger button. */
          <span role="button" tabIndex={-1} aria-label={`Clear ${label || 'Filter'}`} title={`Clear ${label || 'Filter'}`}
            onClick={(e) => { e.stopPropagation(); onChange([]); }}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); onChange([]); } }}
            className="nx-filt-x" style={{ position: 'static', transform: 'none', flexShrink: 0 }}>
            <X size={13} strokeWidth={2.4} />
          </span>
        ) : <ChevronDown size={15} style={{ color: NX.faint, flexShrink: 0 }} />}
      </button>
      {open && (
        <SelectMenu anchorRef={ref} onClose={() => { setOpen(false); setQ(''); }}>
          <input autoFocus={!touch} value={q} onChange={(e) => setQ(e.target.value)} placeholder={searchPlaceholder}
            {...nav.inputProps} onFocus={caretToEnd}
            onKeyDown={(e) => {
              if (e.key === 'Backspace' && !q && ids.length) { e.preventDefault(); onChange(ids.slice(0, -1)); return; }
              nav.onKeyDown(e);
            }}
            style={menuSearchStyle(touch)} />
          {filtered.map((o, i) => {
            const on = ids.includes(o.id);
            return (
              <div key={o.id} className="nx-menu-row" {...nav.optionProps(i)} onClick={() => toggle(o.id)} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', fontSize: 13, cursor: 'pointer', color: NX.ink, ...menuRowTall(isMobile) }}>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.label}</span>
                {on && <Check size={14} style={{ color: NX.blueInk, flexShrink: 0 }} />}
              </div>
            );
          })}
          {filtered.length === 0 && (
            <div style={{ padding: '10px 12px', fontSize: 13, color: NX.faint }}>
              {q ? `No matches for “${q}”.` : emptyText}
            </div>
          )}
        </SelectMenu>
      )}
    </div>
  );
}

// ── Task count badges ────────────────────────────────────────────────────────
// Subtasks, comments and attachments as icon + count, shown only when there is
// something to show. Shared so every list speaks the same badge language: the
// Task List had these and My Tasks did not, so the same task looked emptier
// depending on which screen you opened it from.
//
// A count of zero renders nothing rather than a "0" - a row of zeroes is noise
// on the majority of tasks, and their absence is already the answer.
export function TaskCountBadges({ t, store, size = 12 }) {
  const subs = (t.subtaskIds || [])
    .map((id) => store?.taskById?.[id] || store?.tasks?.find((x) => x.id === id))
    .filter(Boolean);
  const subsDone = subs.filter((s) => s.completed).length;
  const comments = (t.commentIds || []).length;
  const files = (t.attachmentIds || []).length;
  if (!subs.length && !comments && !files) return null;

  const badge = { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: NX.faint, flexShrink: 0 };
  return (
    <>
      {subs.length > 0 && (
        <span title={`${subsDone}/${subs.length} subtasks done`} style={{ ...badge, gap: 4 }}>
          <ListTree size={size} />{subsDone}/{subs.length}
        </span>
      )}
      {comments > 0 && (
        <span title={`${comments} comment${comments === 1 ? '' : 's'}`} style={badge}>
          <MessageSquare size={size} />{comments}
        </span>
      )}
      {files > 0 && (
        <span title={`${files} attachment${files === 1 ? '' : 's'}`} style={badge}>
          <Paperclip size={size} />{files}
        </span>
      )}
    </>
  );
}

// ── Attachment viewer ────────────────────────────────────────────────────────
// In-app viewer (ported from the tickets module): images, videos, voice notes
// (Oct 30 2026) and PDFs open
// over the drawer instead of a new tab; files with no inline renderer (docx,
// xlsx…) get a clean download card rather than a broken embed. Escape is
// captured so it closes the viewer without also closing the drawer underneath.
// Older rows only carry kind image/doc, so the renderer also sniffs the file
// extension to give videos and PDFs their proper treatment.
// `markupSource` (Mark Up Anything, 11/02/2026): where this attachment lives -
// { kind: 'task' | 'ticket', id, label, url } - so a board made from it can
// be attached back. Without one the board remembers the file by name only.
export function AttachmentViewer({ att, onClose, markupSource: given = null }) {
  const [marking, setMarking] = useState('');     // '' | 'busy' | 'pages'
  const [pages, setPages] = useState(0);
  const [pagesCapped, setPagesCapped] = useState(false);
  const [markErr, setMarkErr] = useState('');
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  if (!att) return null;
  const probe = `${att.name || ''} ${att.url || ''}`;
  const isPdf = /\.pdf($|\?)/i.test(probe);
  const mime = att.mimeType || att.type || (isPdf ? 'application/pdf' : '');
  const markable = !!att.url && canMarkUp(mime, probe);
  // Mark Up: a picture goes straight to a new board; a PDF asks which page
  // when it has more than one (board/pdfPage.js renders it to a picture).
  const markUp = async (page = 1) => {
    setMarkErr(''); setMarking('busy');
    try {
      if (page === 1 && isPdfSource(mime, probe)) {
        const { pdfPageCount, PDF_PAGES_MAX } = await import('../notes/board/pdfPage');
        const n = await pdfPageCount(att.url);
        if (n > 1) { setPages(Math.min(n, PDF_PAGES_MAX)); setPagesCapped(n > PDF_PAGES_MAX); setMarking('pages'); return; }
      }
      await openMarkup({ imageUrl: att.url, mimeType: mime, name: att.name || '', page, source: markupSource(given, att) });
      onClose();
    } catch (e) {
      setMarkErr(e?.message || 'Could not start the markup.');
      setMarking('');
    }
  };
  // A voice note first: a recorded .webm is audio, not a black video box.
  const isAudio = isAudioAttachment(att);
  const isVideo = !isAudio && (att.kind === 'video' || /\.(mp4|webm|mov|m4v)($|\?)/i.test(probe));
  const isImage = att.kind === 'image' || /\.(png|jpe?g|gif|webp|svg)($|\?)/i.test(probe);
  const body = isAudio ? (
    <div style={{ background: NX.surface, borderRadius: 14, padding: '26px 28px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, width: 'min(440px, 86vw)', boxSizing: 'border-box' }}>
      <AudioLines size={30} style={{ color: NX.primaryInk }} aria-hidden="true" />
      <div style={{ fontSize: 15, fontWeight: 700, color: NX.ink, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.name}</div>
      <audio src={att.url} controls autoPlay preload="metadata" style={{ width: '100%' }} />
    </div>
  ) : isImage ? (
    <img src={att.url} alt={att.name} style={{ maxWidth: '92vw', maxHeight: '78vh', objectFit: 'contain', borderRadius: 8 }} />
  ) : isVideo ? (
    <video src={att.url} controls autoPlay style={{ maxWidth: '92vw', maxHeight: '78vh', borderRadius: 8, background: '#000' }} />
  ) : isPdf ? (
    <iframe src={att.url} title={att.name} style={{ width: '92vw', height: '78vh', border: 'none', borderRadius: 8, background: '#fff' }} />
  ) : (
    <div onClick={(e) => e.stopPropagation()} style={{ background: NX.surface, borderRadius: 14, padding: '34px 44px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, maxWidth: '86vw' }}>
      <Paperclip size={30} style={{ color: NX.faint }} />
      <div style={{ fontSize: 15, fontWeight: 700, color: NX.ink, maxWidth: 340, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.name}</div>
      <div style={{ fontSize: 13, color: NX.dim }}>No inline preview for this file type.</div>
      <a href={toDownloadUrl(att.url)} download={att.name} style={{ ...btn('primary'), textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
        <Download size={14} /> Download
      </a>
    </div>
  );
  return (
    // data-no-swipe: a swipe in the viewer (panning a picture) is the
    // viewer's, never the phone ticket card's step to the next ticket.
    <div data-no-swipe="" data-nx-esc-layer="" onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 5500, background: 'rgba(9,14,11,0.88)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20, fontFamily: FONT }}>
      <div onClick={(e) => e.stopPropagation()} style={{ position: 'absolute', top: 0, left: 0, right: 0, display: 'flex', alignItems: 'center', gap: 12, padding: '13px 20px', color: '#fff' }}>
        <span style={{ fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.name}</span>
        <span style={{ fontSize: 12, opacity: 0.65 }}>{att.size}</span>
        <span style={{ flex: 1 }} />
        {markable && (
          <button type="button" onClick={() => markUp(1)} disabled={marking === 'busy'} title="Mark Up - draw on a copy of this on a board"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'rgba(255,255,255,0.12)', border: '1px solid rgba(255,255,255,0.25)', color: '#fff', borderRadius: 8, padding: '5px 10px', fontFamily: FONT, fontSize: 13, fontWeight: 600, cursor: marking === 'busy' ? 'wait' : 'pointer' }}>
            <PenTool size={14} /> {marking === 'busy' ? 'Opening…' : 'Mark Up'}
          </button>
        )}
        {att.url && <a href={toDownloadUrl(att.url)} download={att.name} title="Download" style={{ color: '#fff', opacity: 0.8, display: 'flex' }}><Download size={16} /></a>}
        <button onClick={onClose} aria-label="Close viewer" style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#fff', display: 'flex', padding: 4 }}><X size={19} /></button>
      </div>
      {markErr && <div role="alert" onClick={(e) => e.stopPropagation()} style={{ position: 'absolute', top: 52, left: '50%', transform: 'translateX(-50%)', background: '#fff', color: NX.red || '#b91c1c', borderRadius: 8, padding: '6px 12px', fontSize: 13, fontWeight: 600 }}>{markErr}</div>}
      {marking === 'pages' && (
        <div role="dialog" aria-label="Which page?" onClick={(e) => e.stopPropagation()}
          style={{ position: 'absolute', top: 52, left: '50%', transform: 'translateX(-50%)', background: NX.surface, color: NX.ink, borderRadius: 12, padding: '12px 14px', boxShadow: '0 12px 40px rgba(0,0,0,0.35)', maxWidth: 'min(520px, 92vw)' }}>
          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>Which page should go on the board?</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 180, overflowY: 'auto' }}>
            {Array.from({ length: pages }, (_, i) => i + 1).map((n) => (
              <button key={n} type="button" onClick={() => markUp(n)} style={{ ...btn('outline'), padding: '5px 10px', fontSize: 13 }}>Page {n}</button>
            ))}
          </div>
          {pagesCapped && <div style={{ fontSize: 12, color: NX.dim, marginTop: 8 }}>Showing the first {pages} pages.</div>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
            <button type="button" onClick={() => setMarking('')} style={{ ...btn('ghost'), fontSize: 13 }}>Cancel</button>
          </div>
        </div>
      )}
      <div onClick={(e) => e.stopPropagation()}>{body}</div>
    </div>
  );
}

/** Click-to-enlarge for images inside rich text (descriptions, comments).
 *  Images there are shown as capped previews (see .nx-rich img in style.css),
 *  so the full-size picture has to be one gesture away. Returns the handler to
 *  put on the container (it ignores anything that is not an <img>) and the
 *  viewer element to render once, anywhere in the component. */
export function useImageZoom() {
  const [att, setAtt] = useState(null);
  const open = (e) => {
    const img = e.target;
    if (img?.tagName !== 'IMG' || !img.src) return;
    e.preventDefault();
    e.stopPropagation();
    setAtt({ url: img.src, name: img.alt || 'Image', kind: 'image' });
  };
  const viewer = att ? <AttachmentViewer att={att} onClose={() => setAtt(null)} /> : null;
  return [open, viewer];
}

// ── Grid / list switcher ─────────────────────────────────────────────────────
// List first: it is the default on every screen that uses this, so the control
// reads in the same order as the choice people land on.
export const VIEW_TABS = [
  { key: 'list', icon: List, label: 'List' },
  { key: 'grid', icon: LayoutGrid, label: 'Grid' },
];

/** The segmented Grid|List control shared by Projects, Portfolios, Teams and
 *  Templates. It started as one copy inside ProjectsView; the moment a second
 *  screen wanted it, keeping it there would have meant four switchers drifting
 *  apart in padding, radius and active-state shadow. Callers own the `view`
 *  value (all four persist it per user via useTableValue), this owns the look. */
export function ViewToggle({ view, onChange, isMobile = false, style }) {
  return (
    <div className="scroll-tabs" style={{ display: 'flex', alignItems: 'center', gap: 2, background: NX.border2, borderRadius: 9, padding: 2, flexShrink: 0, ...style }}>
      {VIEW_TABS.map((tb) => (
        <button key={tb.key} onClick={() => onChange(tb.key)} title={`${tb.label} View`}
          aria-pressed={view === tb.key}
          style={{
            ...btn('ghost'), padding: isMobile ? '5px 8px' : '6px 10px', borderRadius: 7, whiteSpace: 'nowrap',
            background: view === tb.key ? NX.surface : 'transparent',
            color: view === tb.key ? NX.ink : NX.dim,
            boxShadow: view === tb.key ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
          }}><tb.icon size={15} />{!isMobile && ` ${tb.label}`}</button>
      ))}
    </div>
  );
}

// ── Export (PDF / Excel) ────────────────────────────────────────────────────
// One button on every list screen (Tasks, Projects, Portfolios, Teams). The
// screen supplies its VISIBLE rows and a column spec; this owns the menu, the
// busy state and the failure message, so four screens do not each grow their
// own copy of that.
//
// Exports what is on screen, filters and sort included - see exporting.js for
// why that is client-side. Disabled with nothing to export rather than
// producing an empty file.
// `extra` adds a screen's own formats under the two shared ones -
// [{ key, label, icon, run }], `run` may return a promise (What's New: CSV, Print).
export function ExportMenu({ title, subtitle, columns, rows, filenameBase, compact = false, extra = [] }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const ref = useRef(null);

  const run = async (format) => {
    setBusy(format); setErr('');
    try {
      const { exportRows } = await import('./exporting');
      const base = filenameBase || String(title || 'export').toLowerCase().replace(/\s+/g, '-');
      await exportRows(format, {
        title, subtitle, columns, rows,
        filename: `${base}-${localTodayISO()}.${format === 'pdf' ? 'pdf' : 'xlsx'}`,
      });
      setOpen(false);
    } catch (e) {
      setErr(e?.message || 'Export failed.');
    } finally {
      setBusy('');
    }
  };
  const runExtra = async (x) => {
    setBusy(x.key); setErr('');
    try { await x.run(); setOpen(false); } catch (e) { setErr(e?.message || 'Export failed.'); } finally { setBusy(''); }
  };

  const empty = !rows || rows.length === 0;
  return (
    <div style={{ flexShrink: 0 }}>
      <button ref={ref} onClick={() => setOpen((o) => !o)} disabled={empty}
        title={empty ? 'Nothing to export' : `Export these ${rows.length} row${rows.length === 1 ? '' : 's'}`}
        aria-haspopup="menu" aria-expanded={open}
        style={{ ...btn('outline'), ...(compact ? { padding: '6px 10px', fontSize: 12 } : {}), opacity: empty ? 0.5 : 1 }}>
        <Download size={compact ? 14 : 15} />{compact ? 'Export' : 'Export'}
      </button>
      {/* Portaled: list toolbars scroll sideways on a phone and clipped it. */}
      <AnchoredMenu anchorRef={ref} open={open} onClose={() => setOpen(false)} align="end" style={{
        width: 186, background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10,
        boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 4,
      }}>
        <button role="menuitem" className="nx-menu-row" disabled={!!busy} onClick={() => run('pdf')}
          style={{ ...btn('ghost'), width: '100%', justifyContent: 'flex-start', gap: 9 }}>
          <FileText size={15} style={{ color: NX.redInk, flexShrink: 0 }} />
          {busy === 'pdf' ? 'Building PDF…' : 'Export as PDF'}
        </button>
        <button role="menuitem" className="nx-menu-row" disabled={!!busy} onClick={() => run('excel')}
          style={{ ...btn('ghost'), width: '100%', justifyContent: 'flex-start', gap: 9 }}>
          <Sheet size={15} style={{ color: NX.green, flexShrink: 0 }} />
          {busy === 'excel' ? 'Building Excel…' : 'Export as Excel'}
        </button>
        {extra.map((x) => (
          <button key={x.key} role="menuitem" className="nx-menu-row" disabled={!!busy} onClick={() => runExtra(x)}
            style={{ ...btn('ghost'), width: '100%', justifyContent: 'flex-start', gap: 9 }}>
            {x.icon}{x.label}
          </button>
        ))}
        <div style={{ padding: '4px 9px 5px', fontSize: 11, color: NX.faint }}>
          {rows.length} row{rows.length === 1 ? '' : 's'}, as shown
        </div>
        {err && <div style={{ padding: '2px 9px 6px', fontSize: 11, color: NX.redInk }}>{err}</div>}
      </AnchoredMenu>
    </div>
  );
}

// A person as a dot (Oct 2026): an avatar when someone is chosen, a dashed
// circle when nobody is, opening a searchable people list. The checklist
// line's assignee and a comment's "assign to" both use it - small enough to
// sit at the end of a row, which PersonSelect's labelled button is not.
export function PersonDot({ value, people = [], nameOf, onChange, disabled = false, size = 18, emptyTitle = 'Choose a person', nobodyLabel = 'Nobody' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const [q, setQ] = useState('');
  // The same search as every people picker (Oct 25 2026): name or email,
  // first-name matches first; nothing typed = Recent, then everyone.
  const typed = q.trim() !== '';
  const shown = matchPeople(people, q);
  const [recent, setRecent] = useState([]);
  const top = typed ? [] : recent;
  const NOBODY = { email: '' };
  const items = [...(typed ? [] : [NOBODY]), ...top, ...shown];
  const name = value ? (nameOf?.(value) || value) : '';
  const close = () => { setOpen(false); setQ(''); };
  const choose = (p) => { if (p.email) noteRecentPerson(p.email); onChange(p.email); close(); };
  const nav = useListNav(items, { open, query: q, onPick: choose, startAt: items.findIndex((p) => p.email === (value || '')) });
  const rowBtn = { display: 'flex', alignItems: 'center', gap: 8, width: '100%', border: 'none', background: 'transparent', cursor: 'pointer', padding: '6px 8px', borderRadius: 6, fontFamily: FONT, fontSize: 13, color: NX.ink, textAlign: 'left' };
  const personRow = (p, keyPrefix, i) => (
    <button key={keyPrefix + p.email} type="button" {...nav.optionProps(i)} onClick={() => choose(p)} style={rowBtn}>
      <Avatar email={p.email} name={p.name} size={16} card={false} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
      {value === p.email && <Check size={13} style={{ marginLeft: 'auto' }} />}
    </button>
  );
  return (
    <div ref={ref} style={{ display: 'inline-flex' }} onClick={(e) => e.stopPropagation()}>
      <button type="button" disabled={disabled} onClick={() => { if (open) close(); else { setRecent(recentRows(people)); setOpen(true); } }} aria-label={name ? `${name} - change` : emptyTitle}
        title={name ? `${name} - change` : emptyTitle}
        style={{ border: 'none', background: 'transparent', cursor: disabled ? 'default' : 'pointer', padding: 0, display: 'flex', alignItems: 'center' }}>
        {value
          ? <Avatar email={value} name={name} size={size} />
          : <span style={{ width: size, height: size, borderRadius: '50%', border: `1px dashed ${NX.border}`, display: 'inline-block' }} />}
      </button>
      <AnchoredMenu anchorRef={ref} open={open} onClose={close}
        style={{ width: 220, background: NX.surface, border: `1px solid ${NX.border}`, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.16)', padding: 4 }}>
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people"
          {...nav.inputProps} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); return; } nav.onKeyDown(e); }}
          style={{ width: '100%', boxSizing: 'border-box', border: `1px solid ${NX.border}`, borderRadius: 7, padding: '6px 8px', fontFamily: FONT, fontSize: 13, marginBottom: 4 }} />
        <div role="listbox" style={{ maxHeight: 240, overflowY: 'auto' }}>
          {!typed && (
            <button type="button" {...nav.optionProps(0)} onClick={() => choose(NOBODY)} style={rowBtn}>
              {!value ? <Check size={13} /> : <span style={{ width: 13 }} />}<span>{nobodyLabel}</span>
            </button>
          )}
          {top.length > 0 && <MenuCaption>Recent</MenuCaption>}
          {top.map((p, i) => personRow(p, 'r:', 1 + i))}
          {top.length > 0 && <MenuCaption>All</MenuCaption>}
          {shown.map((p, i) => personRow(p, '', (typed ? 0 : 1) + top.length + i))}
        </div>
      </AnchoredMenu>
    </div>
  );
}
