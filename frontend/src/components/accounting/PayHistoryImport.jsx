import { useRef, useState } from 'react';
import { api } from '../../api';
import { ErrorBanner } from '../AsyncState';
import SidePanel from './SidePanel';
import { control } from './reportControls';
import { downloadBlob } from './reportModel';
import { formatAmount } from './Amount';
import { formatDate } from '../../lib/datetime';
import { dialog } from '../../ui/dialog';
import { isStepUpRequired } from '../../stepup/StepUp';
import { payHistoryTemplate, payTypeLabel, payUnit, readPayHistoryFile } from './compensationModel';
import { EdgeTable } from './columnEdges';

// Accounting > Compensation > Pay Changes > Import Earlier Pay History (Neil,
// 12/01/2026, decision 1 of the approved plan): Nexus holds a pay change only
// from the day it was first recorded here, so the Controller loads the rates
// from before that, once, from payroll records. The server checks every row
// and changes nothing until Import is held; it refuses any day Nexus already
// prices, so no Time Sheet reads a different rate afterwards. Needs Pay &
// Benefits' own write permission as well as this report's.

const th = { textAlign: 'left', padding: '6px 8px', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border-color)' };
const td = { padding: '5px 8px', borderBottom: '1px solid var(--border-color)', fontSize: 13, verticalAlign: 'top' };
const muted = { color: 'var(--text-muted)', fontSize: 12 };
const step = { margin: 0, fontSize: 13, lineHeight: 1.5 };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const readText = (file) => new Promise((done, fail) => {
  const fr = new FileReader();
  fr.onload = () => done(String(fr.result || ''));
  fr.onerror = () => fail(new Error('Could not read the file.'));
  fr.readAsText(file);
});

export default function PayHistoryImport({ pay, onClose, onImported }) {
  const input = useRef(null);
  const [fileName, setFileName] = useState('');
  const [rows, setRows] = useState(null);
  const [check, setCheck] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);

  const template = () => downloadBlob('Pay History Before Nexus - Template.csv', new Blob([String.fromCharCode(0xfeff) + payHistoryTemplate(pay)], { type: 'text/csv;charset=utf-8' }));
  const fail = (e, what) => setError(isStepUpRequired(e) ? 'Confirm it is you first: close this, verify on the report and open it again.' : (e?.message || what));
  const pick = async (file) => {
    if (!file) return;
    setError(''); setCheck(null); setDone(null); setRows(null); setFileName(file.name);
    try {
      const read = readPayHistoryFile(await readText(file));
      if (read.error) { setError(read.error); return; }
      setRows(read.rows);
      setBusy('check');
      setCheck(await api.importCompensationPayHistory(read.rows, true));
    } catch (e) { fail(e, 'Could not check the file.'); } finally { setBusy(''); }
  };
  // The import itself runs INSIDE the hold (12/17/2026): the dialog says
  // "Imported" only once the server has taken the rows, and a refusal shows
  // under its button - before, it said so first and imported after.
  const run = async () => {
    if (!check?.ready || !rows) return;
    setError('');
    let out = null;
    const ok = await dialog.confirm(
      `Import ${plural(check.ready, 'pay history entry', 'pay history entries')} for ${plural(check.people, 'person', 'people')}? They are added to each person's Pay History in People and cannot be removed from the screen afterwards.${check.refused ? ` ${plural(check.refused, 'row is', 'rows are')} left out.` : ''}`,
      {
        title: 'Import Earlier Pay History', confirmText: 'Import', doneText: 'Imported', hold: true,
        onConfirm: async () => {
          setBusy('import');
          try { out = await api.importCompensationPayHistory(rows, false); } catch (e) {
            throw new Error(isStepUpRequired(e) ? 'Confirm it is you first: close this, verify on the report and open it again.' : (e?.message || 'Could not import the file.'), { cause: e });
          } finally { setBusy(''); }
        },
      },
    );
    if (!ok || !out) return;
    setDone(out); setCheck(null); setRows(null); setFileName('');
    onImported?.();
  };
  const refused = (check?.rows || []).filter((r) => !r.ok);

  return (
    <SidePanel label="Import Earlier Pay History" title="Import Earlier Pay History" caption="Pay from before it was recorded in Nexus" onClose={onClose}>
      <div style={{ display: 'grid', gap: 12 }}>
        <p style={step}>
          Nexus holds a pay change only from the day it was first recorded here{pay?.historyFrom ? ` - across the company the earliest took effect ${formatDate(pay.historyFrom)}` : ''}.
          This adds the rates from before that, from payroll records, to each person&apos;s Pay History.
        </p>
        <ol style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6, fontSize: 13, lineHeight: 1.5 }}>
          <li>Download the template. It has one row per person, with the oldest rate Nexus has for them.</li>
          <li>Give that row the day the rate began, and add a row above it for each earlier rate: the day it began, Hourly or Salary, and the hourly rate or the salary per month. Delete the people you have nothing for.</li>
          <li>Choose the file. Nexus checks every row and changes nothing until you import.</li>
        </ol>
        <p style={{ ...muted, margin: 0 }}>
          A person&apos;s last row must be the rate Nexus already has for them, and every day must be before the first day Nexus has for that person (a punch or a pay change) -
          so no Time Sheet is priced differently afterwards. A change from a day Nexus already has is made in People &gt; Pay &amp; Benefits. A person&apos;s rows go in together or not at all.
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" style={{ ...control, cursor: 'pointer' }} onClick={template}>Download Template</button>
          <button type="button" style={{ ...control, cursor: 'pointer' }} onClick={() => input.current?.click()} disabled={!!busy}>Choose File</button>
          <input ref={input} type="file" accept=".csv,text/csv" aria-label="Pay History File" style={{ display: 'none' }}
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; pick(f); }} />
          {fileName && <span style={muted}>{fileName}</span>}
        </div>
        {busy === 'check' && <p role="status" style={step}>Checking the file...</p>}
        {error && <ErrorBanner message={error} />}
        {done && (
          <p role="status" style={step}>
            <strong>{plural(done.imported, 'entry', 'entries')} imported for {plural(done.people, 'person', 'people')}.</strong>
            {done.refused ? ` ${plural(done.refused, 'row was', 'rows were')} left out.` : ''} They show on each person&apos;s report and in People &gt; Pay &amp; Benefits now.
          </p>
        )}
        {check && (
          <>
            <p role="status" style={step}>
              <strong>{plural(check.ready, 'row is', 'rows are')} ready for {plural(check.people, 'person', 'people')}</strong>
              {check.refused ? <span style={{ color: 'var(--warn-fg)' }}> - {plural(check.refused, 'row', 'rows')} cannot be imported</span> : null}. Nothing has been changed yet.
            </p>
            {refused.length > 0 && (
              <EdgeTable edges="pay-history-import" aria-label="Rows That Cannot Be Imported" style={{ borderCollapse: 'collapse', width: '100%' }}>
                <thead><tr><th style={th}>Row</th><th style={th}>Employee</th><th style={th}>Entry</th><th style={th}>Why</th></tr></thead>
                <tbody>
                  {refused.map((r) => (
                    <tr key={r.row}>
                      <td style={td}>{r.row + 1}</td>
                      <td style={td}>{r.name || r.employee || <span style={muted}>-</span>}{r.name && r.employee ? <div style={muted}>{r.employee}</div> : null}</td>
                      <td style={{ ...td, whiteSpace: 'nowrap' }}>{r.effectiveDate ? formatDate(r.effectiveDate) : <span style={muted}>-</span>}
                        {r.rate ? <div style={muted}>{formatAmount(r.rate)} {payUnit(r.payType)}{!payUnit(r.payType) && r.payType ? payTypeLabel(r.payType) : ''}</div> : null}</td>
                      <td style={td}>{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </EdgeTable>
            )}
            <div>
              <button type="button" className="primary-btn" onClick={run} disabled={!check.ready || !!busy} aria-busy={busy === 'import'}>
                {busy === 'import' ? 'Importing...' : `Import ${plural(check.ready, 'Entry', 'Entries')}`}
              </button>
            </div>
          </>
        )}
      </div>
    </SidePanel>
  );
}
