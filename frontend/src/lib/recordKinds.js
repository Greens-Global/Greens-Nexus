// One list of record kinds (Neil, 12/05/2026 - One Record Reference).
//
// A record reference is `<kind>:<id>`. This is the browser's copy of the ONE
// list in backend/record_kinds.py: what a kind is called, its icon and how one
// opens. Links ([[ chips), the header search, Mentioned In and a From line all
// read it - add a kind here and on the server and it works in all of them.
// backend/test_record_kinds.py fails when the two lists name different kinds
// or put them in a different order.
//
// `open(id, row)` opens the record the way its own module's links open it.
// `href(id)` is the address for a place that needs one (an exported board).
// `finds: true` = the server finds it by words (GET /records/search); the
// rest keep their module's own search route, which the header already reads.
import { StickyNote, SquareCheckBig, HardHat, BookOpen, LifeBuoy, Building2, Warehouse, User, FileText, Truck, ClipboardCheck, Repeat, ChartNoAxesCombined, Landmark } from 'lucide-react';
import BoardIcon from '../components/icons/BoardIcon';
import { api } from '../api';
import { setPendingOpen } from './pendingOpen';
import { openContact } from './contactNav';
import { openFacility } from '../operations/facilityChoice';

const navigate = (view, sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: sub ? { view, sub } : { view } }));
const enc = encodeURIComponent;
// The note for a module still loading, the view, then the live event (lib/pendingOpen.js).
const handOff = (kind, id, view, sub, event, detail) => {
  setPendingOpen(kind, id);
  navigate(view, sub);
  setTimeout(() => window.dispatchEvent(new CustomEvent(event, { detail })), 0);
};

export const DOCUMENT_OPEN_EVENT = 'nexus:open-document';
export const VENDOR_OPEN_KIND = 'accounting-vendor';
export const VENDOR_OPEN_EVENT = 'nexus:open-vendor';

export const RECORD_KINDS = [
  { key: 'note', label: 'Note', plural: 'Notes', icon: StickyNote,
    open: (id) => navigate('dashboard', `notes:${id}`), href: (id) => `/dashboard/notes:${enc(id)}` },
  { key: 'task', label: 'Task', plural: 'Tasks', icon: SquareCheckBig,
    open: (id) => handOff('task', id, 'tasks', 'mine', 'nexus:open-task', { taskId: id }), href: (id) => `/tasks?task=${enc(id)}` },
  { key: 'job', label: 'Job', plural: 'Jobs', icon: HardHat,
    open: (id) => navigate('ops', `project:${id}`), href: (id) => `/construction/project:${enc(id)}` },
  { key: 'kb', label: 'Knowledge Base', plural: 'Knowledge Base', icon: BookOpen,
    open: (id) => navigate('sop', `page:${enc(id)}`), href: (id) => `/sop/page:${enc(id)}` },
  { key: 'ticket', label: 'Ticket', plural: 'Tickets', icon: LifeBuoy,
    open: (id) => { setPendingOpen('ticket', id); window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } })); navigate('tickets'); },
    href: (id) => `/tickets?ticket=${enc(id)}` },
  { key: 'property', label: 'Property', plural: 'Properties', icon: Building2, finds: true,
    open: (id) => navigate('property-asset', `a:${enc(id)}:property`), href: (id) => `/property-asset/a:${enc(id)}:property` },
  { key: 'facility', label: 'Facility', plural: 'Facilities', icon: Warehouse, finds: true,
    open: (id) => openFacility(id), href: () => '/operations' },
  { key: 'person', label: 'Person', plural: 'People', icon: User, finds: true,
    // A person's card opens by email, which a ref does not carry: the row has it, else the server says.
    open: (id, row) => (row?.email ? openContact(row.email)
      : api.resolveRecords([`person:${id}`]).then((r) => openContact(r?.records?.[`person:${id}`]?.email)).catch(() => {})),
    href: () => '/shifts/contact' },
  { key: 'document', label: 'Document', plural: 'Documents', icon: FileText, finds: true,
    open: (id) => handOff('document', id, 'documents', 'documents-browse', DOCUMENT_OPEN_EVENT, { id }), href: () => '/documents/documents-browse' },
  { key: 'vendor', label: 'Vendor', plural: 'Vendors', icon: Truck, finds: true,
    open: (id) => handOff(VENDOR_OPEN_KIND, id, 'accounting', 'partners', VENDOR_OPEN_EVENT, { id }), href: () => '/accounting/partners' },
  // Named, never searched for or linked with [[ yet: what a task was made from (its From line).
  { key: 'entry', label: 'Form Entry', plural: 'Form Entries', icon: ClipboardCheck,
    open: (id) => navigate('documents', `documents-forms:entry:${id}`), href: (id) => `/documents/documents-forms:entry:${enc(id)}` },
  { key: 'expense', label: 'Recurring Expense', plural: 'Recurring Expenses', icon: Repeat,
    open: () => navigate('accounting', 'mre'), href: () => '/accounting/mre' },
  // An Underwriting deal (12/09/2026): found and named only for someone with the Underwriting grant.
  { key: 'deal', label: 'Deal', plural: 'Deals', icon: ChartNoAxesCombined, finds: true,
    open: (id) => navigate('underwriting', `d:${id}`), href: (id) => `/underwriting/d:${enc(id)}` },
  // An Investor Relations deal (Neil, 12/10/2026: "Investment"): found and named only for Investor Relations' readers.
  { key: 'investment', label: 'Investment', plural: 'Investments', icon: Landmark, finds: true,
    open: (id) => navigate('investor-relations', `investor-funds~${id}`), href: (id) => `/investor-relations/investor-funds~${enc(id)}` },
];

export const KIND = Object.fromEntries(RECORD_KINDS.map((k) => [k.key, k]));
export const KIND_KEYS = RECORD_KINDS.map((k) => k.key);
/** The kinds the server finds by words. */
export const FOUND_KINDS = RECORD_KINDS.filter((k) => k.finds).map((k) => k.key);

// What a row is called and drawn with. A board is a note that draws: its own
// words and icon, the note's ref.
export const RECORD_META = {
  ...Object.fromEntries(RECORD_KINDS.map((k) => [k.key, { label: k.label, icon: k.icon }])),
  board: { label: 'Board', icon: BoardIcon },
};

const REF = new RegExp(`^(${KIND_KEYS.join('|')}):[A-Za-z0-9_\\-.]{1,100}$`);
/** `v` when it is a well-formed record ref, else ''. */
export const safeRef = (v) => (typeof v === 'string' && REF.test(v) ? v : '');
export const refOf = (kind, id) => safeRef(`${kind === 'board' ? 'note' : kind}:${id}`);
export const splitRef = (ref) => {
  const r = safeRef(ref);
  if (!r) return { kind: '', id: '' };
  const i = r.indexOf(':');
  return { kind: r.slice(0, i), id: r.slice(i + 1) };
};

/** Open the record a ref points at, the way its module's own links open it. `row` is the search row, when there is one. */
export function openRecord(ref, row) {
  const { kind, id } = splitRef(ref);
  if (kind) KIND[kind].open(id, row);
}

/** The address a record opens at ('' for a bad ref). */
export function recordHref(ref) {
  const { kind, id } = splitRef(ref);
  return kind ? KIND[kind].href(id) : '';
}

/** The records a few words find, as flat rows { key, kind, id, title, detail, ... } in the list's order. Never throws. */
export async function findRecords(term, kinds = FOUND_KINDS, limit = 5) {
  const t = String(term || '').trim();
  if (t.length < 2 || !kinds.length) return [];
  try {
    const r = await api.searchRecords(t, kinds, limit);
    return (r?.groups || []).flatMap((g) => (KIND[g.kind] ? (g.rows || []) : []))
      .map((row) => ({ ...row, key: refOf(row.kind, row.id) })).filter((row) => row.key);
  } catch { return []; }
}
