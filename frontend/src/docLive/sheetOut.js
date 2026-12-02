// A sheet leaving Nexus (Neil, 12/01/2026: "Sheets can be exported to pdf and
// signed"). Two doors, one path: File > Send For Signature inside the sheet
// (the live copy, the tab on screen) and the library's side panel (the saved
// copy, every tab, without opening it). The PDF goes to Nexus Sign the way
// PDF Tools' own Send For Signature does - a note the Nexus Sign tab picks up
// (lib/pdfToolsHandoff.js) - and carries no sourceDocumentId: the envelope is
// a snapshot, so the sheet stays a draft its owner can keep working in.
import { api } from '../api';
import { setPendingOpen } from '../lib/pendingOpen';
import { ESIGN_PREFILL_PENDING } from '../lib/pdfToolsHandoff';

/** Hand a sheet's PDF ({ bytes, name }) to the Send wizard and go there. */
export function sendPdfToSign({ bytes, name }) {
  setPendingOpen(ESIGN_PREFILL_PENDING, {
    title: String(name || 'Sheet.pdf').replace(/\.pdf$/i, ''),
    file: new File([bytes], name || 'Sheet.pdf', { type: 'application/pdf' }),
    source: 'pdf',
    parties: [],
  });
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'documents', sub: 'documents-esign' } }));
}

/** The saved copy as a workbook the engine can read, with the values its variables take. */
async function savedSheet(docId) {
  const [sheets, row, vars, merge] = await Promise.all([
    import('../sheets'),
    api.getDocument(docId),
    api.getDocVariables().catch(() => []),
    api.documentMergeValues(docId).catch(() => null),
  ]);
  const doc = sheets.seedSheetDoc(row.content);
  sheets.validateSheetDoc(doc);
  return {
    sheets, doc, title: row.title,
    opts: { variables: Array.isArray(vars) ? vars.map(({ token }) => ({ token })) : [], variableValues: merge?.values || {} },
  };
}

/** Library > Download on a sheet: the whole workbook as .xlsx. */
export async function downloadSavedSheet(docId) {
  const { sheets, doc, title, opts } = await savedSheet(docId);
  await sheets.exportSheetFile(doc, title, 'xlsx', '', opts);
}

/** Library > Send For Signature on a sheet: every tab as one PDF, in the person's last print setup. Returns how many charts stayed behind. */
export async function sendSavedSheetToSign(docId) {
  const { sheets, doc, title, opts } = await savedSheet(docId);
  const out = await sheets.sheetPdf(doc, title, { ...sheets.readPrintSetup(), what: 'all', ...opts });
  sendPdfToSign(out);
  return out.charts;
}
