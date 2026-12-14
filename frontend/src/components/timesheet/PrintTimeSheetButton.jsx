import { useState } from 'react';
import { Printer } from 'lucide-react';
import { api } from '../../api';
import { Spinner } from '../AsyncState';
import { downloadBlob } from '../accounting/reportModel';

// The period's Time Sheet as a PDF to print and sign on paper, not through
// Nexus Sign (Neil, Oct 23 2026) - managers and HR, once the manager approved
// it. One button for the Time Sheet itself and for Waiting on a Signature on
// Time Sheets to Review (Neil, 12/13/2026: people whose time is entered for
// them never see the sign question after a clock-in). The tab opens before
// the fetch so the browser does not treat it as a pop-up.
export default function PrintTimeSheetButton({ email, start, toastErr, label = 'Print Time Sheet' }) {
  const [printing, setPrinting] = useState(false);
  async function printSheet() {
    const tab = window.open('', '_blank');
    setPrinting(true);
    try {
      const res = await api.printTimeSheet(email, start);
      const url = URL.createObjectURL(res.blob);
      if (tab) tab.location.href = url;
      else downloadBlob(res.filename || 'Time Sheet.pdf', res.blob);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      tab?.close();
      toastErr?.(e?.message || 'Could not print the time sheet.');
    } finally { setPrinting(false); }
  }
  return (
    <button type="button" disabled={printing} onClick={printSheet}
      title="A PDF of this period to print and sign on paper, not through Nexus Sign. Managers and HR, once the manager has approved it."
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: 'none', border: '1px solid var(--wk-line2)', borderRadius: 999, padding: '5px 12px', fontFamily: 'var(--wk-font)', fontSize: 12, fontWeight: 700, color: 'var(--ink)', cursor: printing ? 'default' : 'pointer' }}>
      {printing ? <Spinner size={13} /> : <Printer size={13} />} {label}
    </button>
  );
}
