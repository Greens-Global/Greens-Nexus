// Send To Many (Neil, 12/01/2026): one document, a list of people, one
// envelope each. These are the list's rules - reading a pasted list, keeping
// one row per email - so the wizard's switch and its Paste a List box agree.
export const MAX_PEOPLE = 100;

const EMAIL = /[^\s<>,;"']+@[^\s<>,;"']+\.[^\s<>,;"']+/;
const clean = (s) => String(s || '').replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ');

// A pasted list, one person a line: "Name, email", "Name <email>", an email
// alone, or cells copied from a spreadsheet (tabs) in any order. What is left
// after the name and the email (a unit, an account) is kept as the row's note.
// -> { people: [{ name, email, note }], skipped: [lines with no email] }
export function parsePeople(text) {
  const people = []; const skipped = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(EMAIL);
    if (!m) {
      // A header row ("Name, Email, Unit") is not a person and not a mistake.
      if (!/^\W*(name|email|e-mail)\b/i.test(line)) skipped.push(line);
      continue;
    }
    const email = m[0].replace(/[.)\]]+$/, '').toLowerCase();
    const cells = line.replace(m[0], '\t').replace(/[<>]/g, '\t').split(/\t|,|;/).map(clean).filter(Boolean);
    const name = cells[0] || email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    people.push({ name, email, note: cells.slice(1).join(', ') });
  }
  return { people, skipped };
}

// Add to the list: one row per email (the first wins), never past the cap.
// -> { list, added, repeats, over }
export function addPeople(list, more) {
  const seen = new Set(list.map(p => p.email.toLowerCase()));
  const out = [...list]; let added = 0, repeats = 0, over = 0;
  for (const p of more) {
    const email = String(p.email || '').trim().toLowerCase();
    if (!email) continue;
    if (seen.has(email)) {
      // Already here: nothing is added, but a note the first row lacked is kept.
      const at = out.findIndex(q => q.email.toLowerCase() === email);
      if (at >= 0 && !out[at].note && clean(p.note)) out[at] = { ...out[at], note: clean(p.note) };
      repeats++; continue;
    }
    if (out.length >= MAX_PEOPLE) { over++; continue; }
    seen.add(email); out.push({ name: clean(p.name) || email, email, note: clean(p.note), kind: p.kind || '' }); added++;
  }
  return { list: out, added, repeats, over };
}

export const personOk = (p) => !!clean(p?.name) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(p?.email || ''));

// A teammate signs inside Nexus, anyone else on a link: decided by whether
// the email is a work email in Nexus People.
export function kindOf(email, employees = []) {
  const e = String(email || '').toLowerCase();
  return employees.some(x => (x.workEmail || '').toLowerCase() === e) ? 'internal' : 'external';
}

// Each person's envelope keeps the document's name, with their note after it
// when the list had one ("Rate Change Addendum - Unit 214"), so forty rows in
// Sent Requests are forty different rows.
export const titleFor = (title, person) => (person?.note ? `${title} - ${person.note}` : title).slice(0, 200);
