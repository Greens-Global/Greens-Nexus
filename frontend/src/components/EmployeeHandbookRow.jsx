import { Folder, ArrowUpRight } from 'lucide-react';

// Workday > My Documents > Employee Handbook (Neil, 12/02/2026): the handbook's
// folder, opened in a new tab. The server sends a link to California employees
// only (employee_handbook.py) - everyone else gets none and sees no row.
export default function EmployeeHandbookRow({ url }) {
  if (!/^https:\/\//i.test(url || '')) return null;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer"
      style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line)', textDecoration: 'none' }}>
      <Folder size={15} style={{ color: 'hsl(var(--color-purple))', flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>Employee Handbook</span>
        <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>The company handbook for California employees</span>
      </span>
      <span className="secondary-btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '5px 12px', flexShrink: 0 }}>
        <ArrowUpRight size={12} /> Open
      </span>
    </a>
  );
}
