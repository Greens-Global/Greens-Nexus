// Options for the project cell's picker. Archived projects are left out of
// every task picker - filing new work into an archive is the confusion
// archiving exists to avoid - and the rest are alphabetical, because database
// order is no order at all once a workspace carries ~90 of them.
//
// Built once per projects list, not once per row (12/16/2026): every row on
// My Tasks called this, and each call sorted every project again - 200 rows
// over ~90 projects was 200 sorts on every render of the list.
const projectOptionsOf = new WeakMap();
export function projectOptions(projects) {
  const cached = projects && projectOptionsOf.get(projects);
  if (cached) return cached;
  const out = [{ id: '', label: 'No project' },
    ...(projects || []).filter((p) => !p.archived).slice()
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }))
      .map((p) => ({ id: p.id, label: p.name }))];
  if (projects) projectOptionsOf.set(projects, out);
  return out;
}
