// Summary > Key Dates: the days a deal has to hit - offers due, the LOI, the
// contract, the end of due diligence, the day the deposit goes hard,
// financing, closing. Read first as a sentence or two (what is late, what is
// next), then the rows. They are the deal's, so they save by themselves with
// the deal's rev, a moment after the typing stops - never on the Undo trail,
// and they move no number.
import { CalendarDays } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { DateField } from '../tasks/components';
import { EditTable, Pick, Section, Txt } from './ui';
import { BODY, TONE, problemOf } from './lib';
import { DATE_KINDS, cleanDates, dateRow, datesRead } from './dealDates';

const SAVE_AFTER_MS = 700;
const SETTLED = new Set(['closed', 'passed']);       // a deal that is over has no late dates, only history

export default function KeyDates({ deal, canEdit, patchDeal, toastErr }) {
  const [rows, setRows] = useState(() => cleanDates(deal.dates));
  const rowsRef = useRef(rows);
  const dirty = useRef(false);
  const saving = useRef(false);
  const timer = useRef(null);
  const patchRef = useRef(patchDeal);
  useEffect(() => { patchRef.current = patchDeal; }, [patchDeal]);

  // One save at a time; a change made while one is out goes with the next.
  const run = useRef(null);
  useEffect(() => {
    run.current = async () => {
      clearTimeout(timer.current);
      if (!dirty.current || saving.current) return;
      saving.current = true; dirty.current = false;
      try { await patchRef.current({ dates: rowsRef.current }); }
      catch (e) { toastErr?.(problemOf(e, 'The dates could not be saved.')); }
      finally {
        saving.current = false;
        // The next save reads the deal's new rev, which arrives with the next draw.
        if (dirty.current) timer.current = setTimeout(() => run.current?.(), 400);
      }
    };
  });
  useEffect(() => () => { clearTimeout(timer.current); if (dirty.current) patchRef.current({ dates: rowsRef.current }).catch(() => {}); }, []);

  const change = (next) => {
    rowsRef.current = next; setRows(next); dirty.current = true;
    clearTimeout(timer.current); timer.current = setTimeout(() => run.current?.(), SAVE_AFTER_MS);
  };
  // A new row is the next step nobody has typed yet, so "Add a Date" walks the usual order.
  const makeRow = () => dateRow({ kind: (DATE_KINDS.find((k) => k.key !== 'other' && !rows.some((r) => r.kind === k.key)) || { key: 'other' }).key });

  const read = SETTLED.has(deal.status) ? [] : datesRead(rows);
  return (
    <Section icon={CalendarDays} title="Key Dates" hint="The days this deal has to hit. They are kept with the deal and change no number.">
      {read.length > 0 && (
        <p style={{ ...BODY, margin: '8px 0 6px' }} data-testid="uw-dates-read">
          {read.map((s, i) => <span key={i} style={s.late ? { color: TONE.bad } : undefined}>{s.text}{' '}</span>)}
        </p>
      )}
      <EditTable rows={rows} onChange={change} disabled={!canEdit} makeRow={makeRow} addLabel="Add a Date" empty="No dates yet."
        columns={[
          { key: 'kind', label: 'What', type: 'custom', align: 'left', width: 250, render: (row, i, set, off) => (
            <span style={{ display: 'flex', gap: 6 }}>
              <Pick value={row.kind} options={DATE_KINDS} disabled={off} ariaLabel={`What, row ${i + 1}`} onChange={(v) => set('kind', v)} style={row.kind === 'other' ? { width: 90, flex: 'none' } : undefined} />
              {row.kind === 'other' && <Txt value={row.label} disabled={off} ariaLabel={`Name of the date, row ${i + 1}`} placeholder="What it is" onChange={(v) => set('label', v)} />}
            </span>
          ) },
          { key: 'on', label: 'Date', type: 'custom', align: 'left', width: 150, render: (row, i, set, off) => (
            <DateField value={row.on} disabled={off} onChange={(v) => set('on', v || '')} title={`Date, row ${i + 1}`} />
          ) },
          { key: 'note', label: 'Note', type: 'text', placeholder: 'Extension options, who is on it...' },
          { key: 'done', label: 'Done', type: 'check', width: 64 },
        ]} />
    </Section>
  );
}
