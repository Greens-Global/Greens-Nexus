// ticketExport - split out of TicketsView.jsx (Oct 2026); the code below
// moved verbatim, see TicketsView.jsx for the module overview.
import { PRIORITY_META } from '../tasks/theme';
import {
  fmtDate, TICKET_TYPE_META,
  TICKET_STATUS_META,
  fmtDueAt, fmtMoment, nextClock,
  ticketNoShort,
  serviceAreaLabel,
  richToPlain,
} from './ticketMeta';
// The help topic's optional "Which one?" level (Neil, Oct 1 2026).
import { helpWithLabel } from './ticketMeta';
import { latestCommentText } from './LatestComment';
import { csvName, downloadCsv } from '../operations/csv';

// Export - Operations' CSV writer (operations/csv.js): it quotes, adds the
// BOM Excel needs, and defuses text a spreadsheet would run as a formula (a
// ticket's title can come from an email anyone sent).
function downloadTicketsCsv(rows, nameOf, companyName, hrDeptName) {
  const headers = ['Code', 'Title', 'Type', 'Help With', 'Service Area', 'Company', 'Department', 'Status', 'Priority', 'Next Clock', 'SLA Due', 'Requester', 'Assignee', 'Updated', 'Created', 'Resolved At', 'Resolution', 'Description', 'Latest Comment'];
  const body = rows.map((t) => [
    ticketNoShort(t.code) || '', t.subject || '', TICKET_TYPE_META[t.type]?.label || t.type || '',
    helpWithLabel(t), serviceAreaLabel(t.serviceArea) || '',
    companyName(t.companyId) || '', hrDeptName(t.hrDepartmentId) || '',
    TICKET_STATUS_META[t.status]?.label || t.status || '', PRIORITY_META[t.priority]?.label || t.priority || '',
    nextClock(t).label, (t.slaDueAt || t.slaDueOn) ? fmtDueAt(t) : '', t.requesterId ? (nameOf(t.requesterId) || t.requesterId) : '',
    t.assigneeId ? (nameOf(t.assigneeId) || t.assigneeId) : '', (t.modifiedAt || t.createdAt) ? fmtMoment(t.modifiedAt || t.createdAt) : '', t.createdAt ? fmtDate(t.createdAt) : '',
    t.resolvedAt ? fmtDate(t.resolvedAt) : '', richToPlain(t.resolutionNote), richToPlain(t.description),
    latestCommentText(t.latestComment, nameOf),
  ]);
  const d = new Date();   // the person's own day, never UTC's
  const today = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  downloadCsv(csvName('Tickets', '', today), headers, body);
}

export { downloadTicketsCsv };
