// Many rows at once (Pranshu, 12/06/2026: "multi select any document or
// template and delete at once"). Each row is its own call, so one refusal
// never stops the rest; a refused row is named with the server's words.
export async function settleEach(rows, act) {
  const results = await Promise.allSettled(rows.map((r) => act(r)));
  const done = [];
  const failed = [];
  results.forEach((res, i) => {
    if (res.status === 'fulfilled') done.push(rows[i]);
    else failed.push({ row: rows[i], message: res.reason?.message || 'That did not work.' });
  });
  return { done, failed };
}

// "Site Plan: This template has generated documents - archive it instead."
export const refusalText = (failed, nameOf) => failed.map((f) => `${nameOf(f.row)}: ${f.message}`).join(' ');

// The rows picked among those on screen - a row filtered away is never acted on.
export const pickedAmong = (rows, picked) => rows.filter((r) => picked.has(r.id));

export function togglePick(picked, id) {
  const next = new Set(picked);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}

// The header box: all on screen picked -> none; otherwise all on screen.
export const toggleAll = (picked, rows) => (rows.length && rows.every((r) => picked.has(r.id))
  ? new Set([...picked].filter((id) => !rows.some((r) => r.id === id)))
  : new Set([...picked, ...rows.map((r) => r.id)]));
