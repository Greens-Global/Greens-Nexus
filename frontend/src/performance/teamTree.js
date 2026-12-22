// My Team's people as one tree (Neil, 12/21/2026): the viewer's direct reports
// first, whoever reports to them underneath, and - for a principal - the rest
// of the company the same way. The server decides who is in the list
// (GET /performance/people); this only arranges it.
const low = (s) => String(s || '').trim().toLowerCase();
const byName = (a, b) => (a.name || '').localeCompare(b.name || '', 'en', { sensitivity: 'base' });

/** { direct, others, kids: Map(email -> people), under: Set(emails below me) } */
export function buildTree(people, me) {
  const mine = low(me);
  const list = (people || []).filter((p) => low(p.email) && low(p.email) !== mine);
  const known = new Set(list.map((p) => low(p.email)));
  const kids = new Map();
  for (const p of list) {
    const m = low(p.manager);
    if (m && m !== low(p.email)) kids.set(m, [...(kids.get(m) || []), p]);
  }
  for (const v of kids.values()) v.sort(byName);
  const direct = kids.get(mine) || [];
  const under = new Set();
  const todo = [...direct];
  while (todo.length) {
    const p = todo.pop();
    if (under.has(low(p.email))) continue;
    under.add(low(p.email));
    todo.push(...(kids.get(low(p.email)) || []));
  }
  // The rest: the people at the top of every other line. Someone whose
  // manager is not in the list stands at the top themself, never dropped.
  const rest = list.filter((p) => !under.has(low(p.email)));
  const tops = rest.filter((p) => !known.has(low(p.manager)));
  // A loop in the data (two people who report to each other) has no top.
  const reached = new Set();
  const walk = [...tops];
  while (walk.length) {
    const p = walk.pop();
    if (reached.has(low(p.email))) continue;
    reached.add(low(p.email));
    walk.push(...(kids.get(low(p.email)) || []));
  }
  const others = [...tops, ...rest.filter((p) => !reached.has(low(p.email)))].sort(byName);
  return { direct, others, kids, under };
}

/** Everyone below `email`, all the way down. */
export function everyoneUnder(kids, email) {
  const out = []; const seen = new Set([low(email)]);
  const todo = [...(kids.get(low(email)) || [])];
  while (todo.length) {
    const p = todo.shift();
    if (seen.has(low(p.email))) continue;
    seen.add(low(p.email)); out.push(p);
    todo.push(...(kids.get(low(p.email)) || []));
  }
  return out;
}

export const SHOW = [
  { key: 'all', label: 'All', test: () => true },
  { key: 'approve', label: 'To Approve', test: (p) => p.goals?.proposed > 0 },
  { key: 'behind', label: 'Behind', test: (p) => p.goals?.behind > 0 },
  { key: 'at_risk', label: 'At Risk', test: (p) => p.goals?.atRisk > 0 },
  { key: 'no_goals', label: 'No Goals', test: (p) => !p.goals?.total },
];

export const kpiWords = (k) => (!k?.total ? '' : !k.measured ? 'No number yet' : `${k.met} of ${k.measured} on target`);

export function matches(p, q) {
  const hay = `${p.name} ${p.title || ''} ${p.department || ''} ${p.companyName || ''} ${p.managerName || ''}`.toLowerCase();
  return q.trim().toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/** The goal form's "For" choices: my direct reports as one pick, then each lead's team. */
export function goalTeams(people, me) {
  const { direct, kids } = buildTree(people, me);
  const out = direct.length ? [{ id: 'direct', name: 'All My Direct Reports', memberIds: direct.map((p) => p.email) }] : [];
  for (const p of people || []) {
    const under = everyoneUnder(kids, p.email);
    if (under.length > 1) out.push({ id: `t:${p.email}`, name: `${p.name}'s Team`, memberIds: under.map((x) => x.email) });
  }
  return out;
}
