// A task's name in a one-line list row. A Cubby task's name ends with its unit
// ("10th - Call Past Due Tenants - B123", Neil, 12/14/2026), and a narrow
// column used to cut exactly that off - so the middle shortens and the unit
// always shows. Any other task is its plain title.
const UNIT = /^(.+)( - [^-]{1,24})$/;

export default function TaskTitle({ task }) {
  const m = task.cubbyTaskId ? UNIT.exec(task.title || '') : null;
  if (!m) return task.title;
  return (
    <span title={task.title} style={{ display: 'flex', minWidth: 0 }}>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m[1]}</span>
      <span style={{ flexShrink: 0, whiteSpace: 'pre' }}>{m[2]}</span>
    </span>
  );
}
