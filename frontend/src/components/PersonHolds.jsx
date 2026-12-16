// One Person (Neil, 12/05/2026, the integration pass - backend/person_holds.py).
// What Nexus has handed a person - their reports, the settings that name
// them, open tasks and tickets, training, items, the assets and jobs that
// name them, workflows that run as them, pages they own, access groups -
// ONE list, each row from its own module. The person record's Job tab and
// Offboard's review both draw this component, so the two never disagree.
//
// A row is the module's name, one plain sentence, the things the reader
// could open (named and clickable) and a way in to the module. In Offboard
// each row also says what happens to it (`offboard`), and an Administrator
// may take the person out of their access groups with a press and hold -
// nothing is removed by itself.
//
// Rows are hairline-parted lines: no tiles, no pills, no boxes.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { FS } from '../lib/typeScale';
import { openRecord, recordHref, safeRef } from '../lib/recordKinds';
import { VIEW_TO_PATH } from '../lib/routes';
import HoldButton, { HOLD_MAJOR_MS } from '../ui/HoldButton';

const muted = { color: 'var(--muted)' };
const linkBtn = { background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'var(--pine)', cursor: 'pointer', textAlign: 'left' };
const hrefOf = (link) => `/${VIEW_TO_PATH[link?.view] || link?.view || ''}${link?.sub ? `/${link.sub}` : ''}`;
const go = (link) => (ev) => {
  if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button === 1) return;   // a new tab stays a new tab
  ev.preventDefault();
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: link.view, sub: link.sub || undefined } }));
};

// In Offboard a link opens in a new tab: the form behind it is not lost.
const TAB = { target: '_blank', rel: 'noopener noreferrer' };

function Way({ link, newTab, children, style }) {
  return newTab
    ? <a href={hrefOf(link)} {...TAB} className="pr-link" style={style}>{children}</a>
    : <a href={hrefOf(link)} onClick={go(link)} className="pr-link" style={style}>{children}</a>;
}

function Item({ it, newTab }) {
  const ref = safeRef(it.ref);
  let name = <span>{it.title}</span>;
  if (ref && newTab) name = <a href={recordHref(ref)} {...TAB} className="pr-link">{it.title}</a>;
  else if (ref) name = <button type="button" style={linkBtn} onClick={() => openRecord(ref, it)}>{it.title}</button>;
  else if (it.link) name = <Way link={it.link} newTab={newTab}>{it.title}</Way>;
  return <span>{name}{it.detail ? <span style={muted}> - {it.detail}</span> : null}</span>;
}

/**
 * `employeeId` whose list; `offboard` adds what Offboard does with each row
 * and the Remove From Access Groups hold; `skip` leaves rows out (Offboard
 * asks about the direct reports itself); `title` heads the list, and nothing
 * at all is drawn when the person holds nothing.
 */
export default function PersonHolds({ employeeId, title = '', offboard = false, skip = [], refreshKey = 0, onChanged, rail = false }) {
  const [got, setGot] = useState({ id: null, v: null, failed: false });
  const [left, setLeft] = useState(null);       // the answer to Remove From Access Groups
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!employeeId) return undefined;
    let live = true;
    Promise.resolve().then(() => api.getPersonHolds?.(employeeId))
      .then((v) => { if (live) setGot({ id: employeeId, v: v || null, failed: false }); })
      .catch(() => { if (live) setGot({ id: employeeId, v: null, failed: true }); });
    return () => { live = false; };
  }, [employeeId, refreshKey, again]);

  const mine = got.id === employeeId;
  if (!employeeId) return null;
  // A section that is only there when the person holds something: nothing is drawn until that is known.
  if (!mine) return null;
  if (got.failed) return offboard ? <div style={{ fontSize: FS.label, ...muted, marginTop: 12 }}>Couldn't load what they hold - check Tasks, Tickets and Roles & Access before their last day.</div> : null;
  const data = got.v;
  const rows = (data?.rows || []).filter((r) => !skip.includes(r.key));
  const errors = data?.errors || [];
  if (!rows.length && !errors.length) return null;

  const leave = () => api.leavePersonGroups(employeeId).then((r) => { setLeft(r || {}); setAgain((n) => n + 1); onChanged?.(); });

  // In the Overview's right column (12/16/2026): the title over a hairline,
  // each row the module's name over its sentence - the same rows, stacked.
  if (rail && !offboard) {
    return (
      <div data-person-holds="">
        {title && <div className="pr-ov-head"><h3>{title}</h3></div>}
        {rows.map((r) => (
          <div key={r.key} className="pr-rail-row">
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: FS.label, marginBottom: 2 }}>
              <span style={{ ...muted, flex: 1, minWidth: 0 }}>{r.label}</span>
              {r.link && <Way link={r.link}>Open {r.label}</Way>}
            </div>
            <div>{r.words}</div>
            {r.items?.length > 0 && (
              <div style={{ marginTop: 3, lineHeight: 1.6 }}>
                {r.items.map((it, i) => <span key={`${it.ref || it.title}-${i}`}>{i > 0 && <span style={muted}>, </span>}<Item it={it} /></span>)}
              </div>
            )}
          </div>
        ))}
        {errors.map((e) => (
          <div key={e.source} style={{ fontSize: FS.label, color: 'hsl(var(--color-red))', marginTop: 6 }}>Couldn't load {e.label}.</div>
        ))}
      </div>
    );
  }

  return (
    <div data-person-holds="">
      {title && <h3 className="pr-h3" style={offboard ? { marginTop: 16 } : undefined}>{title}</h3>}
      {rows.map((r) => (
        <div key={r.key} className="pr-row" style={{ alignItems: 'start' }}>
          <span className="pr-row-label" style={{ paddingTop: 2 }}>{r.label}</span>
          <div className="pr-row-value">
            <div>
              {r.words}
              {r.link && <>{' '}<Way link={r.link} newTab={offboard} style={{ marginLeft: 6 }}>Open {r.label}</Way></>}
            </div>
            {r.items?.length > 0 && (
              <div style={{ marginTop: 3, lineHeight: 1.6 }}>
                {r.items.map((it, i) => <span key={`${it.ref || it.title}-${i}`}>{i > 0 && <span style={muted}>, </span>}<Item it={it} newTab={offboard} /></span>)}
              </div>
            )}
            {offboard && r.note && <div style={{ fontSize: FS.label, ...muted, marginTop: 3 }}>{r.note}</div>}
            {offboard && r.key === 'groups' && data.canLeaveGroups && (
              <div style={{ marginTop: 8 }}>
                <HoldButton label="Remove From Access Groups" doneLabel="Removed" holdMs={HOLD_MAJOR_MS} size="sm" onConfirm={leave}
                  fallbackMessage={`Remove ${data.name || 'this person'} from their access groups? Job roles are not touched.`} />
              </div>
            )}
          </div>
        </div>
      ))}
      {left && (left.removed?.length > 0 || left.kept?.length > 0) && (
        <div role="status" style={{ fontSize: FS.label, ...muted, marginTop: 8, lineHeight: 1.5 }}>
          {left.removed?.length > 0 && <div>Removed from {left.removed.join(', ')}.</div>}
          {(left.kept || []).map((k) => <div key={k.name}>Still in {k.name} - {k.why}</div>)}
        </div>
      )}
      {errors.map((e) => (
        <div key={e.source} style={{ fontSize: FS.label, color: 'hsl(var(--color-red))', marginTop: 6 }}>Couldn't load {e.label}.</div>
      ))}
    </div>
  );
}
