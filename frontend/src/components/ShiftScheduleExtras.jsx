// Schedule grid extras: the Shift Types row layout, Excel import, the row
// avatar, the context menus and the details card. Kept out of
// ShiftSchedule.jsx, which is the container; the grid itself is
// components/shifts/WeekGrid.jsx (Oct 2026 rebuild, redesigned 10/02).
import { useEffect, useState } from 'react';
import { X, Upload, Download, Pencil, Plus, CalendarOff, Palette, CalendarRange, Copy, ClipboardPaste, Trash2, Search, CalendarDays, History, UserMinus, UserPlus } from 'lucide-react';
import { parseScheduleSheet } from './shiftScheduleLib';
import { exportExcel } from '../tasks/exporting';
import { formatDate, formatWeekday } from '../lib/datetime';
import { Spinner } from './AsyncState';
import LoadingButton from '../ui/LoadingButton';
import { FS } from '../lib/typeScale';
import { PlannerSheet, answered, useRefusal, typeChoiceText, HELP } from './shifts/ScheduleToolbar';
import { ShiftBlock } from './shifts/ShiftBlock';
import { ContextMenu, MenuItem, MenuSep, MenuHead } from './shifts/Menu';
import { isoDate, dayHeading, shiftTimeText, minutesText, unpaidMinutes, SHIFT_COLORS, shiftColorName, DEFAULT_SHIFT_COLOR } from './shifts/shiftLib';
import { TODAY_CELL, TODAY_HEAD, TODAY_INK, plannerToday } from './shifts/nowLine';


// ── Shift Types rows (Teams "view by shift") ─────────────────────────────
// Rows are the shift types instead of people; each cell lists who works it.
export function ShiftTypeWeek({ days, shifts, presets, names, teamZone, onOpen }) {
  const rows = new Map((presets || []).map((p) => [p.id, { key: p.id, name: p.name, code: p.code, color: p.color, items: [] }]));
  const custom = { key: '__custom', name: 'Custom Times', code: '', color: DEFAULT_SHIFT_COLOR, items: [] };
  (shifts || []).forEach((s) => (rows.get(s.shiftId) || custom).items.push(s));
  const list = [...rows.values(), custom].filter((r) => r.items.length);
  const GRID = { display: 'grid', gridTemplateColumns: `230px repeat(${days.length}, minmax(128px, 1fr))` };
  const today = plannerToday(teamZone);   // the team zone's day (shifts/nowLine.js)
  return (
    <div style={{ overflow: 'auto', border: '1px solid var(--line)', borderRadius: 12, background: 'var(--card)' }}>
      <div style={{ minWidth: 230 + days.length * 128 }}>
        <div style={{ ...GRID, borderBottom: '1px solid var(--line)', background: 'var(--bg)', position: 'sticky', top: 0, zIndex: 2 }}>
          {/* A plain column name - it was an uppercase eyebrow (12/29/2026, the no-rectangles rule). */}
          <div style={{ padding: '8px 12px', fontSize: 12, fontWeight: 700, color: 'var(--muted)', alignSelf: 'end' }}>Shift Type</div>
          {days.map((d) => {
            const ds = isoDate(d);
            return (
              <div key={ds} aria-current={ds === today ? 'date' : undefined} style={{ padding: '8px 10px', borderLeft: '1px solid var(--line)', background: 'transparent', ...(ds === today ? TODAY_HEAD : null) }}>
                <span style={{ fontSize: 18, fontWeight: 800, color: ds === today ? TODAY_INK : 'var(--ink)' }}>{d.getDate()}</span>{' '}
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>{dayHeading(d).replace(/ \d+$/, '')}</span>
              </div>
            );
          })}
        </div>
        {list.length === 0 && <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--muted)' }}>No shifts in this week.</div>}
        {list.map((r) => (
          <div key={r.key} data-type-row={r.name} style={{ ...GRID, borderBottom: '1px solid var(--line)' }}>
            <div style={{ padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, position: 'sticky', left: 0, background: 'var(--card)', borderRight: '1px solid var(--line)' }}>
              <span style={{ width: 10, height: 10, borderRadius: 3, background: r.color || DEFAULT_SHIFT_COLOR, flexShrink: 0 }} />
              <span style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.code ? `${r.code} · ${r.name}` : r.name}</div>
                <div style={{ fontSize: 11, color: 'var(--muted)' }}>{r.items.length} shift{r.items.length === 1 ? '' : 's'}</div>
              </span>
            </div>
            {days.map((d) => {
              const ds = isoDate(d);
              const items = r.items.filter((s) => s.date === ds).sort((a, b) => a.start.localeCompare(b.start));
              return (
                <div key={ds} style={{ borderLeft: '1px solid var(--line)', padding: 4, minHeight: 60, background: ds === today ? TODAY_CELL : undefined }}>
                  {items.map((s) => (
                    <ShiftBlock key={s.id} shift={s} open={!s.email} teamZone={teamZone} onOpen={() => onOpen(s)}>
                      <div style={{ fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {s.email ? (names[s.email] || '') : `Open${(s.openSlots || 1) > 1 ? ` ×${s.openSlots}` : ''}`}
                      </div>
                    </ShiftBlock>
                  ))}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Excel import ─────────────────────────────────────────────────────────
// The Import template (Neil, Oct 28 2026: "an import option and that should
// utilize an import template on Excel"): the columns parseScheduleSheet reads,
// with two example rows for real people so the format is plain to see.
export const IMPORT_COLUMNS = ['Date', 'Employee', 'Email', 'Start', 'End', 'Shift Type', 'Group', 'Unpaid Break (min)', 'Label', 'Note', 'Open Spots'];
export function importTemplateRows(employees = [], today = new Date()) {
  const next = new Date(today.getFullYear(), today.getMonth(), today.getDate() + ((8 - today.getDay()) % 7 || 7));   // next Monday
  const day = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
  const tue = new Date(next.getFullYear(), next.getMonth(), next.getDate() + 1);
  const people = employees.filter((e) => e?.email).slice(0, 2);
  const who = (i) => people[i] || { name: 'Jane Doe', email: 'jane.doe@example.com' };
  return [
    [day(next), who(0).name || '', who(0).email, '9:00 AM', '5:30 PM', '', '', 30, '', '', ''],
    [day(tue), who(people.length > 1 ? 1 : 0).name || '', who(people.length > 1 ? 1 : 0).email, '6:30 AM', '2:30 PM', '', '', 30, '', 'Example - delete these rows', ''],
  ];
}

export function ImportModal({ employees, busy, onImport, onClose }) {
  const [parsed, setParsed] = useState(null);
  const [reading, setReading] = useState(false);
  const [result, setResult] = useState(null);
  const [fileName, setFileName] = useState('');
  const [error, said, setError] = useRefusal();

  async function pick(file) {
    setParsed(null); setResult(null); setError('');
    if (!file) return;
    setReading(true);
    try {
      const XLSX = await import('xlsx');
      const book = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const aoa = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, raw: true, defval: '' });
      setParsed(parseScheduleSheet(aoa, employees));
    } catch {
      setParsed({ rows: [], problems: ["That file can't be read. Save it as .xlsx or .csv and try again."] });
    }
    setReading(false);
  }
  async function template() {
    const rows = importTemplateRows(employees);
    try {
      await exportExcel({ title: 'Schedule Import', filename: 'schedule-import-template.xlsx', rows,
        columns: IMPORT_COLUMNS.map((header, i) => ({ header, get: (r) => r[i], width: [12, 22, 30, 10, 10, 16, 18, 18, 14, 26, 11][i] })) });
    } catch { /* the browser blocked the download - nothing to undo */ }
  }
  // The button carries its own answer (ui/LoadingButton, 12/29/2026):
  // `onImport` answers the server's reply, or null when it refused (the toast
  // has said why) and the button rolls back. Every row in: "Imported" is
  // seen, then the sheet leaves by itself. Some rows skipped: the sheet stays
  // with the list of them and Done.
  function go(close) {
    let reply = null;
    return said(answered(Promise.resolve(onImport(parsed.rows)).then((r) => { reply = r; return r; })).then(() => {
      if (reply?.errorCount) { setResult(reply); return true; }
      return close;
    }));
  }
  const problems = [...(parsed?.problems || []), ...(result?.errors || [])];
  const ready = !!parsed?.rows.length && !result;

  // A form, so a sheet from the right like the rest of the planner
  // (12/29/2026 - it was a centered card): what to do in a sentence, the
  // template and the file on one line, then what the file holds; the rows
  // that cannot be read take the height. A chosen file that was not imported
  // is asked about before the sheet closes.
  return (
    <PlannerSheet label="Import Schedule" onClose={onClose} bodyStyle={{ gap: 14 }} noguard isDirty={ready} saveText={null} error={error}
      sub="Add shifts from an Excel or CSV file. Every shift comes in as a draft until you Save & Share."
      confirmText="The file you chose has not been imported yet. Closing now leaves its shifts out."
      footer={(exit) => (result ? (
        <button type="button" className="primary-btn" data-nx-keeps="" onClick={exit}>Done</button>
      ) : (
        <>
          <button type="button" className="secondary-btn" onClick={exit}>Cancel</button>
          <LoadingButton onClick={() => go(exit)} disabled={busy || !ready} busyLabel="Importing…" doneLabel="Imported"
            style={{ opacity: !ready ? 0.55 : 1 }}>Import Shifts</LoadingButton>
        </>
      ))}>
      <div style={{ ...HELP, maxWidth: 720 }}>
        Download the template, fill one row per shift (Date, Employee or Email, Start, End; the other columns are optional) and choose it here.
      </div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="secondary-btn" onClick={template} style={{ fontSize: FS.body, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Download size={13} /> Download Template
        </button>
        <label className="secondary-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: FS.body }}>
          <Upload size={13} /> Choose a File
          <input type="file" aria-label="Schedule file" accept=".xlsx,.xls,.csv" onChange={(e) => { setFileName(e.target.files?.[0]?.name || ''); pick(e.target.files?.[0]); }} style={{ display: 'none' }} />
        </label>
        {reading && <Spinner size={14} />}
        {fileName && !reading && <span style={{ fontSize: FS.body, color: 'var(--muted)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fileName}</span>}
      </div>
      {parsed && !result && (
        <div style={{ fontSize: FS.body, fontWeight: 700 }}>
          {parsed.rows.length} shift{parsed.rows.length === 1 ? '' : 's'} ready to import
          {parsed.problems.length > 0 && ` · ${parsed.problems.length} row${parsed.problems.length === 1 ? '' : 's'} can't be read`}
        </div>
      )}
      {result && (
        <div style={{ fontSize: FS.body, fontWeight: 700 }}>
          Added {result.created} shift{result.created === 1 ? '' : 's'} as drafts · {result.errorCount} skipped
        </div>
      )}
      {problems.length > 0 && (
        <div className="nx-fill" style={{ overflowY: 'auto', display: 'block' }}>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: FS.label, color: 'hsl(var(--color-red))', display: 'grid', gap: 3 }}>
            {problems.slice(0, 50).map((p) => <li key={p}>{p}</li>)}
          </ul>
        </div>
      )}
    </PlannerSheet>
  );
}

// ── Row avatar ──────────────────────────────────────────────────────────
// The person's profile photo, initials when there is none or it fails.
export function Avatar({ name, photoUrl, size = 26 }) {
  const [broken, setBroken] = useState(false);
  const base = { width: size, height: size, borderRadius: '50%', flexShrink: 0 };
  if (photoUrl && !broken) {
    return <img src={photoUrl} alt="" draggable={false} onError={() => setBroken(true)} style={{ ...base, objectFit: 'cover', border: '1px solid var(--line)' }} />;
  }
  return (
    <span style={{ ...base, background: 'var(--bg)', border: '1px solid var(--line)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: size * 0.38, fontWeight: 800, color: 'var(--muted)' }}>
      {(name || '').split(' ').map((w) => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase()}
    </span>
  );
}

// ── Shift menu (right-click, long-press or Shift+F10) ───────────────────
// On a shift: Edit, Details, Color, Move To Open Shifts, Copy, Delete. On an
// OPEN shift also Assign To (12/29/2026): `assignees` are the people on its
// team who are free that day, one click each. On an empty day: Add Shift,
// the shift types to place in one click, Add Time Off, Paste. Keyboard:
// arrows, Enter, Escape.
// A shift type reads here as it does in the editor and in Fill (12/29/2026,
// ScheduleToolbar.typeChoiceText): its name, then its hours ONCE - the menu
// still said "Construction Team (8:30 AM - 5:00 PM) · 8:30 AM - 5:00 PM".
export function ShiftMenu({ menu, presets = [], groups = [], assignees = [], canTimeOff, hasCopied, onAction, onClose }) {
  const [colorsOpen, setColorsOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const s = menu.shift;
  return (
    <ContextMenu x={menu.x} y={menu.y} label={s ? 'Shift options' : 'Day options'} onClose={onClose}>
      {s && <MenuItem Icon={Pencil} label="Edit Shift" onClick={() => onAction('edit')} />}
      {s && <MenuItem Icon={Search} label="Details" onClick={() => onAction('details')} />}
      {!s && <MenuItem Icon={Plus} label={menu.email ? 'Add Shift' : 'Add Open Shift'} onClick={() => onAction('add')} />}
      {!s && presets.length > 0 && (
        <>
          <MenuHead>Place Shift Type</MenuHead>
          {presets.map((p) => (
            <MenuItem key={p.id} label={typeChoiceText(p, groups, ' · ')} onClick={() => onAction('place', p)}
              Icon={() => <span style={{ width: 10, height: 10, borderRadius: 3, background: p.color || DEFAULT_SHIFT_COLOR, display: 'inline-block' }} />} />
          ))}
          <MenuSep />
        </>
      )}
      {canTimeOff && menu.email && <MenuItem Icon={CalendarOff} label="Add Time Off" onClick={() => onAction('timeoff')} />}
      {!s && menu.history?.length > 0 && <MenuItem Icon={History} label="History" onClick={() => onAction('history')} />}
      {s && <MenuItem Icon={Palette} label="Color" hint={colorsOpen ? '▾' : '▸'} onClick={() => setColorsOpen((o) => !o)} />}
      {s && colorsOpen && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '4px 12px 8px 35px' }}>
          <button type="button" aria-label="Shift type color" onClick={() => onAction('color', '')}
            style={{ fontSize: 11, fontWeight: 700, border: '1px solid var(--line)', borderRadius: 6, background: 'var(--card)', color: 'var(--ink)', cursor: 'pointer', padding: '1px 6px', fontFamily: 'inherit' }}>Shift Type</button>
          {SHIFT_COLORS.map((c) => (
            <button key={c} type="button" aria-label={shiftColorName(c)} title={shiftColorName(c)} onClick={() => onAction('color', c)}
              style={{ width: 18, height: 18, borderRadius: 5, background: c, cursor: 'pointer', border: s.ownColor === c ? '2px solid var(--ink)' : '2px solid transparent' }} />
          ))}
        </div>
      )}
      {s && s.email && <MenuItem Icon={CalendarRange} label="Move To Open Shifts" onClick={() => onAction('toOpen')} />}
      {s && !s.email && <MenuItem Icon={UserPlus} label="Assign To..." hint={assignOpen ? '▾' : '▸'} onClick={() => setAssignOpen((o) => !o)} />}
      {s && !s.email && assignOpen && (
        <div role="group" aria-label="Assign to" data-assign-list="" style={{ paddingLeft: 23, maxHeight: 240, overflowY: 'auto' }}>
          {assignees.length === 0 && <MenuItem label="Nobody on the team is free that day" disabled />}
          {assignees.map((p) => <MenuItem key={p.email} label={p.name} onClick={() => onAction('assign', p.email)} />)}
        </div>
      )}
      <MenuSep />
      {s && <MenuItem Icon={Copy} label="Copy" hint="Ctrl+C" onClick={() => onAction('copy')} />}
      {!s && <MenuItem Icon={ClipboardPaste} label="Paste" hint="Ctrl+V" disabled={!hasCopied} onClick={() => onAction('paste')} />}
      {s && <MenuItem Icon={Trash2} label="Delete" danger onClick={() => onAction('delete')} />}
    </ContextMenu>
  );
}

// ── Person menu (the ⋯ on a row) ────────────────────────────────────────
// Add Shift, Add Time Off, and the person's usual hours (their shift type).
export function PersonMenu({ menu, presets = [], groups = [], usualId = '', canTimeOff, canTakeOff = true, onAction, onClose }) {
  return (
    <ContextMenu x={menu.x} y={menu.y} label={`Options for ${menu.emp.name}`} onClose={onClose} width={250}>
      <MenuItem Icon={Plus} label="Add Shift" onClick={() => onAction('add')} />
      <MenuItem Icon={CalendarDays} label="Fill Usual Hours" disabled={!usualId} onClick={() => onAction('fill')} />
      {canTimeOff && <MenuItem Icon={CalendarOff} label="Add Time Off" onClick={() => onAction('timeoff')} />}
      <MenuSep />
      <MenuHead>Usual Hours</MenuHead>
      <MenuItem role="menuitemradio" checked={!usualId} label="No Usual Hours" onClick={() => onAction('usual', '')} />
      {presets.map((p) => (
        <MenuItem key={p.id} role="menuitemradio" checked={usualId === p.id} label={typeChoiceText(p, groups, ' · ')} onClick={() => onAction('usual', p.id)} />
      ))}
      {canTakeOff && <MenuSep />}
      {canTakeOff && <MenuItem Icon={UserMinus} label="Take Off the Schedule" onClick={() => onAction('offSchedule')} />}
    </ContextMenu>
  );
}

// ── Shift details (the menu's Details, and what a read-only viewer gets) ──
export function ShiftDetails({ at, shift: s, name, status, onEdit, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const left = Math.max(8, Math.min(at.x + 8, (window.innerWidth || 1000) - 300));
  const top = Math.max(8, Math.min(at.y + 8, (window.innerHeight || 800) - 320));
  const row = (label, value) => (value ? (
    <div style={{ display: 'flex', gap: 8, fontSize: 13, padding: '2px 0' }}>
      <span style={{ width: 78, color: 'var(--muted)', flexShrink: 0 }}>{label}</span><span style={{ minWidth: 0 }}>{value}</span>
    </div>
  ) : null);
  const unpaid = unpaidMinutes(s);
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 1500 }} onClick={onClose}>
      <div role="dialog" aria-label="Shift Details" onClick={(e) => e.stopPropagation()}
        style={{ position: 'fixed', left, top, width: 290, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12,
          boxShadow: '0 10px 30px rgba(0,0,0,0.18)', padding: 14, fontFamily: 'Inter,sans-serif' }}>
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
          {/* The type's color is the dot a block wears - it was a colored stripe across the card's top (12/29/2026). */}
          <span style={{ fontSize: 14, fontWeight: 800, flex: 1, display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <span aria-hidden="true" data-type-dot="" style={{ width: 8, height: 8, borderRadius: '50%', background: s.color || DEFAULT_SHIFT_COLOR, flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.code || s.label || 'Shift'}</span>
          </span>
          <button type="button" onClick={onClose} aria-label="Close" style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex' }}><X size={15} /></button>
        </div>
        {row('Who', name)}
        {row('When', `${formatWeekday(s.date)}, ${formatDate(s.date)}`)}
        {row('Time', shiftTimeText(s))}
        {row('Unpaid', unpaid ? minutesText(unpaid) : '')}
        {row('Label', s.label)}
        {row('Note', s.note)}
        {row('Activities', (s.activities || []).map((a) => `${shiftTimeText(a)} ${a.label}${a.paid === false ? ' (unpaid)' : ''}`).join('; '))}
        {row('Zone', s.timeZone || s.timezone)}
        {row('Status', status)}
        {s.conflicts?.length > 0 && (
          <div style={{ marginTop: 6, fontSize: 12, color: 'hsl(var(--color-orange))' }}>{s.conflicts.map((c) => <div key={c}>{c}</div>)}</div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
          {onEdit && <button type="button" className="primary-btn" onClick={onEdit} style={{ fontSize: 13 }}><Pencil size={12} /> Edit Shift</button>}
        </div>
      </div>
    </div>
  );
}
