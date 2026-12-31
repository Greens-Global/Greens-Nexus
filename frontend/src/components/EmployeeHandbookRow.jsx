import { BookOpen, Folder, ArrowUpRight } from 'lucide-react';
import { goKb, fmtDate } from '../kb/lib';

// The handbook kept in Nexus itself (Pranshu, 12/31/2026), beside the Egnyte
// folder until that one is retired. `book` is GET /kb/handbook.
export function NexusHandbookRow({ book }) {
  if (!book?.available) return null;
  const toSign = book.required && !book.signed;
  const line = toSign ? `Read it and sign it${book.due ? ` by ${fmtDate(book.due)}` : ''}` : book.signed ? `You signed it on ${fmtDate(book.signed_on || book.signed_at)}` : '';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line)' }}>
      <BookOpen size={15} style={{ color: 'hsl(var(--color-green))', flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0, fontSize: 13 }}>
        <span style={{ fontWeight: 600, color: 'var(--ink)' }}>{book.title}</span>
        {line && <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>{line}</span>}
      </span>
      <button type="button" className={toSign ? 'primary-btn' : 'secondary-btn'} style={{ fontSize: 12, padding: '5px 12px', flexShrink: 0 }} onClick={() => goKb('page', book.id)}>{toSign ? 'Read and Sign' : 'Open'}</button>
    </div>
  );
}

// Workday > My Documents > Employee Handbook (Neil, 12/02/2026), when HR set a
// SHARE LINK: one row that opens Egnyte in a new tab (an Egnyte page cannot be
// shown inside Nexus). With the folder's Egnyte path set instead, My Documents
// lists the files itself and this row is not drawn. The server sends a link to
// California employees only (employee_handbook.py). No line under the name
// (Pranshu, 12/02/2026).
export default function EmployeeHandbookRow({ url }) {
  if (!/^https:\/\//i.test(url || '')) return null;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer"
      style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line)', textDecoration: 'none' }}>
      <Folder size={15} style={{ color: 'hsl(var(--color-purple))', flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>Employee Handbook</span>
      <span className="secondary-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '5px 12px', flexShrink: 0 }}>
        <ArrowUpRight size={12} /> Open
      </span>
    </a>
  );
}
