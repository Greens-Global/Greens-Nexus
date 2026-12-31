import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { api } from '../api';
import { useNotifications } from '../contexts/NotificationContext';
import { ROLES } from '../contexts/RoleContext';
import { useNameResolver } from '../lib/useNameResolver';
import { useIsMobile } from '../lib/useIsMobile';
import { useBackToClose } from '../lib/useBackToClose';
import { openNotificationTarget } from '../lib/openTarget';
import { PersonSelect } from '../tasks/components';

// Priority notices (Neil, call of 09/29; adjusted 10/01): two categories of
// notification. FYI ones sit in the bell. The ones that need action (a
// timecard due, a timesheet waiting on you, a punch fix to approve) are
// this yellow bar: it sticks to the top of the person's screen until they
// act on it - Open takes them to the item AND clears the notice (Neil, 10/08:
// "once you click on open, it should remove the notification"), or they
// click it off. Either way it moves to the bell's Closed list like any other
// notification (kept 30 days, restorable), so nothing is lost. The system raises them on those flows
// (notifications with priority = 1); a manager can raise one for a person
// from the bell's megaphone. Never company-wide: each goes to one person.
//
// Oct 17 (Neil): the bar is a HEADLINE, never the whole message - a long
// reason turned it into a wall of yellow on a phone. It shows the title and
// a one-line summary (the body's first line, else its first sentence); tap
// the text for the full message in a sheet (phone) or a popover (desktop).
// Senders put the free text on its own line ("...\nReason: ...") so the
// summary stops before it. Show All is a sheet / capped dropdown, never a
// taller bar.
//
// Same data as the bell (NotificationContext): nothing is fetched twice.
//
// Phone pass (11/15/2026): the colors are the --pn-* tokens in style.css, so
// Dark Mode gets a deep amber bar instead of a pastel strip on black; on a
// phone the bar is a flush banner (it spans the screen, so a rounded card
// looked clipped at both edges), its buttons are finger-sized, Back puts
// its sheets away, and Clear All lives in the Show All sheet (the "1 of 3"
// pill) so the summary line has room to say something.
//
// Computer pass (Neil, 12/14/2026: "should feel more integrated below the
// top navigation bar"): on a computer the bar is no longer a rounded card
// pressed against the header's line - it hangs from the header as one flush
// strip (square corners, no shadow, one hairline under it), its icon under
// the header's title and its X under the profile button (`.nx-pn-bar.is-desk`
// in style.css takes the header's side padding at every width). Open is the
// one solid button; Show All and Clear All are quiet words beside it. The
// phone is unchanged.

const BAR = {
  position: 'sticky', top: 0, zIndex: 60,
  display: 'flex', alignItems: 'center', gap: 10, padding: '7px 14px', margin: '0 0 8px',
  background: 'var(--pn-bg)', color: 'var(--pn-ink)', border: '1px solid var(--pn-line)', borderRadius: 10, fontSize: 13,
  boxShadow: '0 2px 8px var(--pn-shadow)',
};
const BTN = { border: '1px solid var(--pn-btn-line)', background: 'var(--pn-btn-bg)', color: 'var(--pn-ink)', borderRadius: 8, padding: '4px 10px', font: 'inherit', fontSize: 13, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 };
const ICON = { border: 'none', background: 'none', padding: 3, cursor: 'pointer', color: 'var(--pn-icon)', display: 'inline-flex', flexShrink: 0 };
const ONE_LINE = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };
const TEXT_BTN = { border: 'none', background: 'none', padding: 0, margin: 0, font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer', display: 'block', width: '100%' };
// A computer's bar: the header's strip, not a card (--nx-pn-pad is the header's side padding, style.css).
const DESK = { margin: 0, padding: '6px var(--nx-pn-pad, 28px) 6px calc(var(--nx-pn-pad, 28px) + 12px)', border: 'none', borderBottom: '1px solid var(--pn-line)', borderRadius: 0, boxShadow: 'none', minHeight: 44, boxSizing: 'border-box' };
const SOLID = { background: 'var(--pn-solid)', color: 'var(--pn-solid-ink)', borderColor: 'var(--pn-solid)' };
const QUIET = { border: 'none', background: 'none', color: 'var(--pn-ink)', padding: '4px 6px', font: 'inherit', fontSize: 13, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0, borderRadius: 6 };
const PANEL = { background: 'var(--pn-panel)', color: 'var(--pn-ink)', border: '1px solid var(--pn-line)', boxShadow: '0 10px 30px var(--pn-shadow-lg)', fontSize: 14 };

// The bar's one line: the body's first line, and within that its first
// sentence, so "X asked to add a punch on 10/15/2026. Reason: ..." stops at
// the date even from an older sender that kept it on one line.
export function noticeSummary(body) {
  const first = String(body || '').trim().split('\n')[0].trim();
  const m = first.match(/^(.+?[.!?])\s+\S/);
  return m ? m[1] : first;
}

// The Employee Handbook's notice stays until it is SIGNED (Pranshu, 12/31/2026:
// "nobody gets missing"): opening it is not signing it, so Open leaves it up and
// it has no X. The server settles it (actioned) when the person signs. Every
// other notice keeps Neil's rule above.
const staysUntilSigned = (n) => n.type === 'kb_sign_required' && String(n.refId || '').startsWith('kb_employee_handbook');

export default function PriorityBar({ onNavigate }) {
  const ctx = useNotifications();
  const phone = useIsMobile();
  const [at, setAt] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [detail, setDetail] = useState('');   // id of the notice whose full message is open
  const open = useMemo(() => (ctx?.notifications || []).filter((n) => n.priority === 1 && !n.actioned && (!n.closed || staysUntilSigned(n))), [ctx?.notifications]);
  const barRef = useRef(null);
  const layer = showAll || !!detail;
  // A phone's sheets (the full message, Show All) close on Back like every
  // other sheet, instead of Back leaving the page under them.
  useBackToClose(phone && layer, () => { setDetail(''); setShowAll(false); });
  // Esc, or a click anywhere outside the bar (the desktop dropdown lives inside
  // it; the phone sheet has its own backdrop), puts the layer away.
  useEffect(() => {
    if (!layer) return undefined;
    const hide = () => { setDetail(''); setShowAll(false); };
    const onKey = (e) => { if (e.key === 'Escape') hide(); };
    const onDown = (e) => { if (barRef.current && !barRef.current.contains(e.target) && !e.target.closest?.('[aria-label="Priority notice details"],[aria-label="All priority notices"]')) hide(); };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [layer]);
  // The bar stands in the page, above the module: the full-height modules
  // (Tickets, Tasks - `.viewport-flush`) take its height off their own, or
  // their foot (a ticket's reply box in the side pane) falls under the
  // window's edge. Measured, with any margin under it (the phone's 8px);
  // gone when the bar is.
  const shown = !!ctx && open.length > 0;
  useEffect(() => {
    const el = barRef.current;
    const root = document.documentElement;
    if (!shown || !el) return undefined;
    const set = () => root.style.setProperty('--nx-notice-h', `${Math.round(el.getBoundingClientRect().height + (parseFloat(getComputedStyle(el).marginBottom) || 0))}px`);
    set();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(set) : null;
    ro?.observe(el);
    return () => { ro?.disconnect(); root.style.removeProperty('--nx-notice-h'); };
  }, [shown, phone]);
  if (!ctx) return null;
  const n = open[Math.min(at, Math.max(0, open.length - 1))];
  if (!n) return null;
  const shut = () => { setDetail(''); setShowAll(false); setAt(0); };
  // Clicked off: closed for this person, kept under the bell's Closed list.
  const close = (item) => { ctx.dismiss(item.id); setDetail(''); setAt(0); if (open.length <= 2) setShowAll(false); };
  const go = (item) => {
    if (item.action?.view && onNavigate) onNavigate(item.action.view, item.action.sub);
    else if (item.action?.view) window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: item.action.view, sub: item.action.sub } }));
    // The task, ticket or timecard the notice names opens too, not just its module.
    openNotificationTarget(item.action);
    // Opened = handled: the notice leaves the bar (Neil, 10/08) and sits in
    // the bell's Closed list, where it can still be read or restored.
    ctx.markRead(item.id);
    if (!staysUntilSigned(item)) ctx.dismiss(item.id);
    shut();
  };
  // Every open notice closed at once - each still restorable from the bell's Closed list.
  const clearable = open.filter((item) => !staysUntilSigned(item));
  const clearAll = () => { clearable.forEach((item) => ctx.dismiss(item.id)); shut(); };

  const openBtn = (item, { solid = false } = {}) => item.action?.view && <button type="button" className="nx-pn-btn" style={solid ? { ...BTN, ...SOLID } : BTN} onClick={() => go(item)}>Open</button>;
  const closeBtn = (item) => !staysUntilSigned(item) && (
    <button type="button" className="nx-touch-target" style={ICON} onClick={() => close(item)} title="Close this notice (it stays in the bell under Closed for 30 days)" aria-label="Close notice"><X size={16} /></button>
  );
  // Title + summary, one line, tap for the whole message.
  const headline = (item, { split = false } = {}) => {
    const sum = noticeSummary(item.body);
    const label = `Read the full notice: ${item.title}`;
    if (split) {
      return (
        <button type="button" style={{ ...TEXT_BTN, ...ONE_LINE }} onClick={() => setDetail(item.id)} aria-label={label}>
          <span style={{ color: 'var(--pn-ink-2)' }}>{sum || 'Tap to read'}</span>
        </button>
      );
    }
    return (
      <button type="button" style={{ ...TEXT_BTN, ...ONE_LINE, flex: 1 }} onClick={() => setDetail(item.id)} aria-label={label}>
        <strong>{item.title}</strong>
        {sum && <span style={{ marginLeft: 8, color: 'var(--pn-ink-2)' }}>{sum}</span>}
      </button>
    );
  };
  // A phone's Show All row: the title, then the summary under it - one line
  // each, so neither is cut to a few words.
  const headlineStacked = (item) => {
    const sum = noticeSummary(item.body);
    return (
      <button type="button" style={{ ...TEXT_BTN, flex: 1, minWidth: 0 }} onClick={() => setDetail(item.id)} aria-label={`Read the full notice: ${item.title}`}>
        <strong style={{ ...ONE_LINE, display: 'block' }}>{item.title}</strong>
        {sum && <span style={{ ...ONE_LINE, display: 'block', marginTop: 2, fontSize: 13, color: 'var(--pn-ink-2)' }}>{sum}</span>}
      </button>
    );
  };
  const pager = open.length > 1 && (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0 }}>
      <button type="button" style={ICON} aria-label="Previous notice" disabled={at === 0} onClick={() => setAt((a) => Math.max(0, a - 1))}><ChevronLeft size={14} /></button>
      {Math.min(at, open.length - 1) + 1} of {open.length}
      <button type="button" style={ICON} aria-label="Next notice" disabled={at >= open.length - 1} onClick={() => setAt((a) => Math.min(open.length - 1, a + 1))}><ChevronRight size={14} /></button>
    </span>
  );
  const showAllBtn = open.length > 1 && <button type="button" className="nx-pn-btn nx-pn-quiet" style={QUIET} onClick={() => { setDetail(''); setShowAll(true); }}>Show All</button>;
  // Clear All on the bar itself, beside Show All (Charmi, 10/27 call item 10:
  // "You can show all and clear all") - closes THIS person's notices only,
  // each kept in the bell's Closed list for 30 days.
  const clearAllBtn = open.length > 1 && clearable.length > 0 && <button type="button" className="nx-pn-btn nx-pn-quiet" style={QUIET} onClick={clearAll} title="Close every notice (they stay in the bell under Closed for 30 days)">Clear All</button>;

  // The layer above the bar: a bottom sheet on a phone, a dropdown under the
  // bar on a desktop (capped, scrolling) - never a taller bar.
  const surface = (label, body) => (phone ? createPortal(
    <div role="presentation" onClick={shut} style={{ position: 'fixed', inset: 0, zIndex: 4000, background: 'rgba(15, 23, 42, 0.35)', display: 'flex', alignItems: 'flex-end' }}>
      {/* nx-sheet: already shaped for a phone - style.css's generic dialog-to-sheet rule skips it. */}
      <div role="dialog" aria-modal="true" aria-label={label} className="nx-sheet" onClick={(e) => e.stopPropagation()}
        style={{ ...PANEL, width: '100%', maxHeight: '75vh', overflowY: 'auto', borderRadius: '16px 16px 0 0', padding: '14px 16px calc(16px + env(safe-area-inset-bottom))' }}>
        {body}
      </div>
    </div>, document.body)
    : (
      <div role="dialog" aria-label={label}
        style={{ ...PANEL, position: 'absolute', top: 'calc(100% + 6px)', right: 'var(--nx-pn-pad, 0px)', width: 'min(560px, 100%)', maxHeight: 340, overflowY: 'auto', borderRadius: 10, padding: '12px 14px', zIndex: 61 }}>
        {body}
      </div>
    ));
  const detailItem = detail && open.find((x) => x.id === detail);
  const detailBody = detailItem && (
    <>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <strong style={{ flex: 1, minWidth: 0 }}>{detailItem.title}</strong>
        <button type="button" style={ICON} onClick={() => setDetail('')} aria-label="Back to the bar"><X size={16} /></button>
      </div>
      {detailItem.body && <p style={{ margin: '8px 0 12px', lineHeight: 1.45, whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{detailItem.body}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        {!staysUntilSigned(detailItem) && <button type="button" className="nx-pn-btn" style={BTN} onClick={() => close(detailItem)} title="It stays in the bell under Closed for 30 days">Close Notice</button>}
        {detailItem.action?.view && <button type="button" className="nx-pn-btn" style={{ ...BTN, background: 'var(--pn-solid)', color: 'var(--pn-solid-ink)', borderColor: 'var(--pn-solid)' }} onClick={() => go(detailItem)}>Open</button>}
      </div>
    </>
  );
  const listBody = showAll && (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <strong style={{ flex: 1 }}>{open.length} Priority Notices</strong>
        {clearable.length > 0 && <button type="button" className="nx-pn-btn" style={BTN} onClick={clearAll} title="Close every notice (they stay in the bell under Closed for 30 days)">Clear All</button>}
        <button type="button" style={ICON} onClick={() => setShowAll(false)} aria-label="Hide the list"><X size={16} /></button>
      </div>
      {open.map((item) => (
        <div key={item.id} data-notice={item.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: phone ? '10px 0' : '7px 0', borderTop: '1px solid var(--pn-line)' }}>
          {phone ? headlineStacked(item) : headline(item)}
          {openBtn(item)}
          {closeBtn(item)}
        </div>
      ))}
    </>
  );
  const layerEl = detailItem ? surface('Priority notice details', detailBody) : (listBody ? surface('All priority notices', listBody) : null);

  if (phone) {
    // Two short rows at most: title, count and X; then the summary and Open.
    return (
      <div ref={barRef} role="alert" aria-label="Priority notice" className="nx-pn-bar is-phone" style={{ ...BAR, display: 'block', padding: '6px 6px 8px 12px', borderRadius: 0, borderLeft: 'none', borderRight: 'none', borderTop: 'none' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <AlertTriangle size={15} style={{ flexShrink: 0 }} />
          <strong style={{ ...ONE_LINE, flex: 1 }}>{n.title}</strong>
          {open.length > 1 && <button type="button" className="nx-pn-btn" style={{ ...BTN, padding: '2px 10px' }} onClick={() => { setDetail(''); setShowAll(true); }} aria-label="Show All">{Math.min(at, open.length - 1) + 1} of {open.length}</button>}
          {closeBtn(n)}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2, paddingLeft: 23, paddingRight: 4 }}>
          <div style={{ flex: 1, minWidth: 0 }}>{headline(n, { split: true })}</div>
          {openBtn(n)}
        </div>
        {layerEl}
      </div>
    );
  }
  return (
    <div ref={barRef} role="alert" aria-label="Priority notice" className="nx-pn-bar is-desk" style={{ ...BAR, ...DESK }}>
      <AlertTriangle size={16} style={{ flexShrink: 0 }} />
      {headline(n)}
      {pager}
      {openBtn(n, { solid: true })}
      {!showAll && showAllBtn}
      {!showAll && clearAllBtn}
      {closeBtn(n)}
      {layerEl}
    </div>
  );
}

// A manager's priority notice: one person, a title, a line of text, and
// where Open should take them. Opened from the bell's megaphone.
const VIEWS = [
  ['', 'Nowhere - just the notice'], ['timeclock', 'Time Clock'], ['timeclock:timecard', 'Time Clock - Time Sheet'], ['timeclock:timeoff', 'Time Clock - Time Off'],
  ['shifts', 'Shifts'], ['tasks', 'Tasks'], ['accounting', 'Accounting'], ['hr', 'People'], ['dashboard', 'Dashboard'],
];
export function canRaiseNotice(myRole) { return (ROLES?.[myRole]?.level || 0) >= 3; }
export function RaiseNotice({ onClose, myEmail }) {
  const nameOf = useNameResolver();
  const [people, setPeople] = useState([]);
  const [to, setTo] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [where, setWhere] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  // The curated Nexus People list, never M365.
  useEffect(() => {
    api.getPeopleDirectory()
      .then((rows) => setPeople((rows || []).map((u) => ({ email: (u.email || '').toLowerCase(), name: u.name || u.display_name || '' })).filter((p) => p.email).sort((a, b) => a.name.localeCompare(b.name, 'en-US'))))
      .catch(() => setPeople([]));
  }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const send = (e) => {
    e.preventDefault();
    if (!to || !title.trim() || busy) return;
    setBusy(true);
    setError('');
    const [view, sub] = where.split(':');
    api.sendPriorityNotice({ recipient: to, title: title.trim(), body: body.trim(), requested_by: myEmail || '', action: view ? { view, sub: sub || undefined } : null })
      .then(() => { setSent(true); setTimeout(onClose, 900); })
      .catch((err) => setError(err?.message || 'Could not send the notice.'))
      .finally(() => setBusy(false));
  };
  const input = { height: 32, padding: '0 9px', borderRadius: 8, border: '1px solid var(--border-color)', fontSize: 13, fontFamily: 'inherit', background: 'var(--bg-card)', color: 'var(--text-primary)', width: '100%', boxSizing: 'border-box' };
  const label = { fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
  return (
    <div className="modal-overlay" onClick={onClose} role="presentation">
      <form className="modal-content nx-popup" role="dialog" aria-modal="true" aria-label="Raise a priority notice" onClick={(e) => e.stopPropagation()} onSubmit={send}>
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0 }}>Raise a Priority Notice</h3>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>A yellow bar across the top of their screen until they click it off. Use it for things that cannot wait.</div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 4 }}><X size={18} /></button>
        </div>
        <div style={{ padding: '14px 24px 6px', display: 'grid', gap: 12 }}>
          <div>
            <label style={label} htmlFor="pn-to">To</label>
            <PersonSelect id="pn-to" value={to || null} onChange={(v) => setTo(v || '')} allowNone={false} placeholder="Pick a person..."
              people={people.map((p) => ({ email: p.email, name: p.name || nameOf(p.email) || 'Unnamed' }))}
              style={{ ...input, padding: '0 9px', fontWeight: 400 }} />
          </div>
          <div>
            <label style={label} htmlFor="pn-title">What must be done</label>
            <input id="pn-title" type="text" value={title} maxLength={200} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder="Sign Your Time Sheet by 5 PM Today" style={input} required />
          </div>
          <div>
            <label style={label} htmlFor="pn-body">Details (optional)</label>
            <input id="pn-body" type="text" value={body} maxLength={1000} onChange={(e) => setBody(e.target.value)} placeholder="Payroll closes tonight." style={input} />
          </div>
          <div>
            <label style={label} htmlFor="pn-where">Open takes them to</label>
            <select id="pn-where" value={where} onChange={(e) => setWhere(e.target.value)} style={input}>
              {VIEWS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          {error && <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{error}</div>}
          {sent && <div role="status" style={{ fontSize: 13, color: 'var(--ok-fg, #15803d)' }}>Sent.</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary-btn" disabled={!to || !title.trim() || busy}>{busy ? 'Sending...' : 'Send Notice'}</button>
        </div>
      </form>
    </div>
  );
}
