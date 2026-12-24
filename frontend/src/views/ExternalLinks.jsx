import { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from 'react';
import { useRole } from '../contexts/RoleContext';
import { api } from '../api';
import NewButton from '../components/NewButton';
import AsyncSection, { SkeletonBlocks } from '../components/AsyncState';
import { PersonalLockGate } from '../credvault/vaultShared';
import { revealPersonal } from '../credvault/personalCrypto';
import { LinkIcon } from '../components/LinkIcon.jsx';
import { useLinkViews } from './useLinkViews';
import { useTileDrag } from './useTileDrag';
import { useIsMobile } from '../lib/useIsMobile';
// The IT desk's triage taxonomy - a link carries one so a ticket raised
// against this app lands in the right queue. Defined by the Ticket module.
import { SERVICE_AREAS } from '../tickets/ticketMeta';
import { useUnsavedGuard } from '../lib/useUnsavedGuard';
import UnsavedChangesPrompt from '../components/UnsavedChangesPrompt';
import AnchoredMenu from '../components/AnchoredMenu';
// Personal Link add/edit form + URL dupe check, and the per-browser Recently
// Used trail, live in src/links/ now - shared with the dashboard's Favorites
// and My Personal Links widgets and its "Add Personal Link" quick action
// (Sep 24), so both screens run one form and read one recents list.
import { PersonalLinkModal, normalizeUrl } from '../links/personalLinkModal.jsx';
import { readIds, writeIds } from '../links/shortcutStorage';
import { parseBookmarks } from '../links/bookmarks';
import { Modal } from '../tasks/components';
import { formatDate } from '../lib/datetime';
import { resetLinksSearchCache } from '../components/search/useNexusSearch';
import {
  canonDepartment, canonLink, canonPersonalLink, matchDepartment, sortDepartments,
  readPickedDepartment, writePickedDepartment,
} from '../links/departments';
import {
  Search, Plus, Pencil, Trash2, X, Star, Globe, LayoutGrid, List,
  Settings2, Bookmark, History,
  GripVertical, AlertTriangle, Upload, FolderOpen, Download, Lock, KeyRound, Info,
  FolderPlus, Check, RefreshCw, SlidersHorizontal, Save,
  MoreHorizontal, Copy, ArrowUp, ArrowDown, Send,
} from 'lucide-react';
import { dialog } from '../ui/dialog';
import { HOLD_MAJOR_MS, HOLD_RECORD_MS } from '../ui/HoldButton';

// Mirrors the old start.greensglobal.com department dropdown (Neil, Aug 12) -
// "Development" deliberately excluded per that ask. Admin-managed now (Aug
// 14, "give the option to add, rename and remove any department and
// categories" in Manage) via external-links/taxonomy, no longer a
// hardcoded frontend constant - see ExternalLinks' own `taxonomy` state
// below, fetched on mount and threaded down as props everywhere a
// department/category picker needs the curated list.

// Stable color per category, cycling the app's existing --color-* tokens
// (same palette InventoryManagement's TYPE_META draws from) so every tile's
// accent is consistent without an admin having to pick a color by hand.
const PALETTE = ['blue', 'green', 'orange', 'purple', 'red', 'gold'];
function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
function colorFor(category) {
  const tone = PALETTE[hashStr(category || '') % PALETTE.length];
  return { fg: `hsl(var(--color-${tone}))`, bg: `hsla(var(--color-${tone}),0.12)` };
}
// A Company Link can carry several categories now (Aug 14, "add multiple
// checkbox option in departments and category") - a tile still only shows
// one accent color, so this picks the first one consistently everywhere a
// single "the" category is needed (tile color, list-view subtitle).
const primaryCategory = (link) => (link.categories && link.categories[0]) || '';

// Company and Personal Links share one launcher/folders now (Aug 13), but
// stay two different backend records with two different ownership models -
// a folder entry is just {item_type, item_id}, so every place that renders
// one needs to resolve which table it came from and which actions/who's
// allowed to use them. Centralized here once rather than re-branching this
// at every call site: a Personal Link is always fully editable by its owner
// (that's the whole point of it being personal), a Company Link is only
// editable by someone who already holds the existing manager/admin grant -
// personalization (position, folder, favorite) never changes that.
// itemsById is {external: Map<id,link>, personal: Map<id,link>} - a plain
// Map<id,link> stops being safe once two tables share the same autoincrement
// id space in one view.
function resolveEntryLink(itemsById, entry) {
  return entry.item_type === 'personal' ? itemsById.personal.get(entry.item_id) : itemsById.external.get(entry.item_id);
}
// The default order for a pristine (never-arranged) tab, expressed as
// layout `items` entries - used both to seed a user's first mutation (see
// makeSeededMutate) and to render the very first paint before any mutation
// has happened at all. Company Links default to pinned first, then admin
// sort_order, then name (mirrors Manage's own list); Personal Links have no
// pin concept, so just sort_order then name.
function defaultOrderItems(links, sourceType = 'external') {
  const ordered = [...links].sort((a, b) => (sourceType === 'external'
    ? (Number(b.is_pinned) - Number(a.is_pinned)) || (a.sort_order - b.sort_order) || a.name.localeCompare(b.name)
    : (a.sort_order - b.sort_order) || a.name.localeCompare(b.name)));
  return ordered.map((l, i) => ({ item_type: sourceType, item_id: l.id, folder_id: null, position: i }));
}
// Whether this tab (external|personal) has any real customization yet -
// NOT the hook's isCustomized flag alone, which just means "a layout row
// exists" (true the moment someone favorites a single link, since favorites
// live in the same document) - using that directly would dump a user into
// an otherwise-empty custom view the first time they favorite anything,
// before they ever touched ordering.
function hasCustomOrderFor(layout, sourceType) {
  return layout.items.some(i => i.item_type === sourceType)
    || layout.folders.some(f => (f.item_type || 'external') === sourceType);
}
// A tab that HAS been arranged lists only the links its saved layout places.
// A link added since - Manage > Add Link, an import, a new Personal Link -
// has no place in it yet, so it used to stay hidden until a page reload, when
// the server appends missing Company Links (link_layouts._clean_and_merge);
// a new Personal Link never appeared at all, since the server does not merge
// those. Every live link the layout has not placed is put after the arranged
// top-level ones, in the default order - the same place the server puts a
// Company Link - so it shows the moment it is added, and the next change to
// the layout saves it there (seedFirst).
function withUnplaced(items, links, sourceType) {
  const placed = new Set(items.filter(i => i.item_type === sourceType).map(i => i.item_id));
  const unplaced = links.filter(l => !placed.has(l.id));
  if (!unplaced.length) return items;
  const top = items.filter(i => i.item_type === sourceType && i.folder_id === null).map(i => i.position);
  const start = top.length ? Math.max(...top) + 1 : 0;
  return [...items, ...defaultOrderItems(unplaced, sourceType).map((i, n) => ({ ...i, position: start + n }))];
}
function entryActions(entry, itemsById, ctx) {
  const link = resolveEntryLink(itemsById, entry);
  if (!link) return null;
  if (entry.item_type === 'personal') {
    return {
      // No favorite toggle and no "move to folder" picker on Personal Links
      // (Aug 14 - "i don't have to see bookmark, folder icon we hover over
      // the application") - just grip/edit/delete. Folders still work by
      // drag, this only drops the two extra hover-row icons.
      link, sourceType: 'personal', color: PERSONAL_COLOR, canManage: true, canDelete: true,
      vaultLinked: !!link.vault_cred_id,
      onOpen: () => ctx.onOpenPersonal(link), onEdit: () => ctx.onEditPersonal(link), onDelete: () => ctx.onDeletePersonal(link),
    };
  }
  return {
    // Edit/Delete deliberately omitted for Company Links (Neil, Aug 13) -
    // Manage is the one place those live now, not the tile hover row.
    // canManage still gates whether Manage itself is reachable elsewhere on
    // the page; it's just no longer what shows/hides an inline pencil here.
    link, sourceType: 'external', color: colorFor(primaryCategory(link)), canManage: ctx.canManage, canDelete: ctx.canDelete,
    vaultLinked: false,
    isFavorite: ctx.favoriteExternalIds.includes(link.id),
    onToggleFavorite: () => ctx.toggleFavorite(link.id),
    onOpen: () => ctx.onOpenExternal(link),
  };
}

const emptyForm = { name: '', url: '', categories: [], description: '', departments: [], companies: [], icon: 'Link2', is_pinned: false, service_area: '' };

export default function ExternalLinks() {
  const { canAccessModule, myEmail } = useRole();
  const canManage = canAccessModule('external-links', 'manager', 'editor');
  const canDelete = canAccessModule('external-links', 'administrator', 'full');

  const [links, setLinks] = useState(null);
  const [meta, setMeta] = useState({ departments: [], categories: [] });
  const [error, setError] = useState(false);
  const [banner, setBanner] = useState(null); // { kind: 'ok'|'err', text }

  const [q, setQ] = useState('');

  // Personal Links' own filter bar (Aug 14) - separate state from the
  // Company filters above so switching tabs doesn't clobber either one's
  // in-progress search/filter.
  const [pDepartment, setPDepartment] = useState('');
  const [pCategory, setPCategory] = useState('');
  const [pq, setPq] = useState('');

  // List/Tile view toggle (Aug 14) for the main grid, beside All Categories.
  // (Favorites carried its own toggle until Sep 22; it is a tile-only strip
  // now.) Tile is the only mode Customize/drag works in - list is read-only
  // browsing, so switching to Customize forces tile view (see the `editing`
  // effect further down, after `editing` itself is available from
  // useLinkViews()).
  const [gridView, setGridView] = useState('tile');

  // Company list for the filter/Add-Link dropdown, sourced from the same
  // curated People directory every other company/department picker in Nexus
  // uses (CLAUDE.md: never M365/GAL-derived) - NOT the HR module's own
  // /hr/entities endpoint, which is gated to HR viewers and would leave most
  // managers unable to even see the option list when adding a link.
  const [companies, setCompanies] = useState([]);
  // The viewer's own department, from their People record in that same
  // directory (one request, already made for the Company list). undefined
  // until the directory answers; '' when they are not in it or it has no
  // department for them - the default view then shows every department.
  const [myDepartment, setMyDepartment] = useState(undefined);
  useEffect(() => {
    api.getPeopleDirectory().then(dir => {
      const map = new Map();
      (dir || []).forEach(p => { if (p.company && !map.has(p.company)) map.set(p.company, p.companyName || p.company); });
      setCompanies([...map.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)));
      const me = (dir || []).find(p => (p.email || '').toLowerCase() === myEmail);
      setMyDepartment((me && me.department) || '');
    }).catch(() => { setCompanies([]); setMyDepartment(''); });
  }, [myEmail]);
  const companyName = (id) => companies.find(c => c.id === id)?.name || id;

  const [modal, setModal] = useState(null); // { mode: 'add'|'edit', form, id }
  const [saving, setSaving] = useState(false);
  const [showManage, setShowManage] = useState(false);
  // Request a Link (11/08/2026): anyone asks; the open requests sit at the
  // top of Manage for the links admins. Import Bookmarks: a browser's
  // exported bookmarks file into Personal Links.
  const [showRequest, setShowRequest] = useState(false);
  const [showImportBookmarks, setShowImportBookmarks] = useState(false);
  const [requests, setRequests] = useState([]);
  const loadRequests = useCallback(() => {
    if (!canManage) return;
    api.getLinkRequests().then(r => setRequests(Array.isArray(r) ? r : [])).catch(() => {});
  }, [canManage]);
  useEffect(() => { loadRequests(); }, [loadRequests]);
  // Personal Links' own entry point into the same admin-managed Department/
  // Category picker Company Links' Manage modal has (Aug 14, "we should add
  // manage section in personal links also") - same taxonomy, same
  // TaxonomyManager component, just reachable from this tab too since
  // Personal Links now has its own department/category fields and filters.
  const [showPersonalTaxonomy, setShowPersonalTaxonomy] = useState(false);

  // Admin-managed Department/Category picker options (Aug 14) - shared by
  // both Company and Personal Links now that Personal Links also carry
  // department/category. `taxonomy.departments`/`.categories` are the raw
  // {id, kind, name} rows (Manage needs the id to rename/delete); the plain
  // name arrays below are what every dropdown/datalist/filter actually maps
  // over.
  const [taxonomy, setTaxonomy] = useState({ departments: [], categories: [] });
  const [taxonomyLoaded, setTaxonomyLoaded] = useState(false);
  const loadTaxonomy = useCallback(() => {
    api.getExternalLinksTaxonomy().then(t => {
      // Departments read canonical ("Storage" -> "Operations", see
      // links/departments.js) and alphabetical, so Manage, every picker
      // and the filter agree on one list in one order.
      const departments = (t?.departments || []).map(d => ({ ...d, name: canonDepartment(d.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      setTaxonomy({ departments, categories: t?.categories || [] });
    }).catch(() => {}).finally(() => setTaxonomyLoaded(true));
  }, []);
  useEffect(() => { loadTaxonomy(); }, [loadTaxonomy]);
  const departmentNames = useMemo(() => sortDepartments(taxonomy.departments.map(d => d.name)), [taxonomy]);
  const categoryNames = useMemo(() => taxonomy.categories.map(c => c.name), [taxonomy]);

  const addTaxonomy = async (kind, name) => {
    await api.createExternalLinkTaxonomy(kind, name);
    loadTaxonomy();
  };
  const renameTaxonomy = async (id, name) => {
    await api.renameExternalLinkTaxonomy(id, name);
    loadTaxonomy();
    load(); // a rename bulk-updates every link using the old name server-side - resync so the grid reflects it immediately
  };
  const deleteTaxonomy = async (id) => {
    await api.deleteExternalLinkTaxonomy(id);
    loadTaxonomy();
  };

  // Company/Personal split (same "which vault am I looking at" pattern as the
  // Credential Vault's Company/Personal toggle) - Personal Links used to sit
  // as a strip pinned above the shared directory regardless of what an
  // employee was actually browsing, which read as clutter ahead of the thing
  // most people open this view for. Now it's its own section, switched to
  // deliberately rather than always-on.
  const [section, setSection] = useState('company'); // 'company' | 'personal'

  // Personal Links - private, owner-scoped rows from their own table (not
  // client-local like favorites/recents above): visible only to the signed-in
  // user, both by API filtering (owner_email) and by never being surfaced
  // anywhere in Manage/Needs Attention/the command palette, which all stay
  // scoped to the shared ExternalLink directory.
  const [personalLinks, setPersonalLinks] = useState(null);
  const [personalModal, setPersonalModal] = useState(null); // { mode: 'add'|'edit', form, id }
  const [personalSaving, setPersonalSaving] = useState(false);

  // Copy-and-go: a Personal Link can still be paired with one of the
  // owner's own Credential Vault personal credentials on links that already
  // have one set (opening it reveals + copies the password to the
  // clipboard first, then opens the site) - the Add/Edit modal's own
  // picker for attaching a NEW one was removed (Aug 14, "i don't want
  // password section" in that modal). No in-page autofill either way (a
  // website can't reach into another origin's login form; that needs a
  // browser extension, which this is not).
  const [pendingVaultOpen, setPendingVaultOpen] = useState(null); // link waiting on Personal Vault unlock
  const [showVaultLockGate, setShowVaultLockGate] = useState(false);

  // Personalization (Aug 13, multi-view Aug 14) - app ordering, folders,
  // and favorites are backend-persisted per account as named, switchable
  // "Link Views" (see useLinkViews.js), not localStorage, so they follow
  // the signed-in user across devices/browsers. Recent stays localStorage-
  // only on purpose - it's an auto-derived, ephemeral trail (last 8
  // clicked), not something deliberately arranged.
  const {
    views, activeId, activeView, layout, loading: layoutLoading, editing, dirty, saveError,
    setEditing, mutate, mutateNow, switchView, save: saveView, saveAsNew, createNewView,
    setDefaultView, clearDefaultView, removeView, renameView, toggleFavorite: toggleFavoriteRaw,
    setFilters, clearSaveError, reload: reloadViews,
  } = useLinkViews();
  useEffect(() => {
    if (saveError) { setBanner({ kind: 'err', text: saveError }); clearSaveError(); }
  }, [saveError, clearSaveError]);
  useEffect(() => { if (editing) setGridView('tile'); }, [editing]);

  // Company filter bar state now lives IN the active view's layout (Aug 14,
  // "when i am making a customize view, i should also be able to include
  // department, company and category in that view") rather than as plain
  // component state - derived from layout.filters, with setters that write
  // straight back through setFilters (always-live, same as favoriting) so
  // switching views restores whichever filters that view had.
  // Canonical on read: a view saved while the department was still called
  // "Storage" keeps showing its links under Operations instead of none. A
  // view with no department of its own shows autoDepartment - the viewer's
  // remembered pick or their own department (see the default effect below)
  // - without writing anything to the view just for opening the screen.
  const [autoDepartment, setAutoDepartment] = useState('');
  const viewDepartment = canonDepartment(layout.filters?.department || '');
  const department = viewDepartment || autoDepartment;
  const companyFilter = layout.filters?.company || '';
  const category = layout.filters?.category || '';
  const setCategory = (v) => setFilters({ category: v });

  // Favorites can reference either a Company Link or a Personal Link (their
  // ids are both plain autoincrement ints on separate tables, hence the
  // item_type tag) - derive the plain-id arrays each call site already
  // expects (favorites.includes(l.id)) so AppTile doesn't need to know
  // about the type distinction. Favoriting stays instant regardless of
  // Customize/edit state - see useLinkViews.js's toggleFavorite docstring.
  const favoriteExternalIds = useMemo(() => layout.favorites.filter(f => f.item_type === 'external').map(f => f.item_id), [layout.favorites]);
  const favoritePersonalIds = useMemo(() => layout.favorites.filter(f => f.item_type === 'personal').map(f => f.item_id), [layout.favorites]);
  const toggleFavorite = useCallback((id) => toggleFavoriteRaw('external', id), [toggleFavoriteRaw]);
  const togglePersonalFavorite = useCallback((id) => toggleFavoriteRaw('personal', id), [toggleFavoriteRaw]);

  // Keyboard (Neil, Sep 22): "/" anywhere on the page focuses the search
  // box (unless something editable already has focus), and Enter in the
  // search box opens the first app on screen - whatever the grid shows
  // first under the current filters and arrangement.
  const searchRef = useRef(null);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector('.modal-overlay, [role="dialog"]')) return;
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const openFirstOnScreen = () => document.querySelector('.app-grid .app-tile:not(.app-tile-add), .dash-link-row')?.click();

  // 3. A one-time hint that the gesture exists - dismissed once, per browser.
  const [hintDismissed, setHintDismissed] = useState(() => { try { return localStorage.getItem('nexus-links-folder-hint') === '1'; } catch { return true; } });
  const dismissHint = () => { setHintDismissed(true); try { localStorage.setItem('nexus-links-folder-hint', '1'); } catch { /* private mode */ } };

  const [recents, setRecents] = useState(() => readIds(myEmail, 'recents'));
  useEffect(() => { setRecents(readIds(myEmail, 'recents')); }, [myEmail]);

  const pushRecent = useCallback((id) => {
    setRecents(prev => {
      const next = [id, ...prev.filter(x => x !== id)].slice(0, 8);
      writeIds(myEmail, 'recents', next);
      return next;
    });
  }, [myEmail]);

  const load = useCallback(() => {
    setError(false);
    Promise.all([api.getExternalLinks(), api.getExternalLinksMeta()])
      .then(([l, m]) => {
        setLinks((l || []).map(canonLink));
        setMeta({ departments: sortDepartments((m?.departments || []).map(canonDepartment)), categories: m?.categories || [] });
      })
      .catch(() => { setError(true); });
    // Separate, independent load - a Personal Links hiccup shouldn't block
    // the shared directory from rendering (and vice versa).
    api.getPersonalLinks().then(p => setPersonalLinks((p || []).map(canonPersonalLink))).catch(() => setPersonalLinks([]));
  }, []);
  useEffect(() => { load(); }, [load]);
  // Every link write lands in one of these two lists, so this is the one
  // place that tells the header search to read the directory again.
  useEffect(() => { resetLinksSearchCache(); }, [links, personalLinks]);

  useEffect(() => {
    if (!banner) return;
    const t = setTimeout(() => setBanner(null), 3500);
    return () => clearTimeout(t);
  }, [banner]);

  const all = links || [];

  // Personal shortcuts - shown above the filtered grid regardless of the
  // current department/category filter (mirrors Okta's own "recent apps"
  // ribbon, which isn't scoped by the app-group filters either). A favorite
  // can be either a Company or a Personal Link, so resolve against whichever
  // list matches its item_type - `_uid` disambiguates the render key since
  // the two tables' autoincrement ids can collide.
  const favoriteLinks = useMemo(() => layout.favorites
    .map(f => {
      const link = (f.item_type === 'personal' ? (personalLinks || []) : all).find(l => l.id === f.item_id);
      return link ? { ...link, _uid: `${f.item_type}-${link.id}`, _favType: f.item_type } : null;
    })
    .filter(Boolean), [layout.favorites, all, personalLinks]);
  const recentLinks = useMemo(() => recents.map(id => all.find(l => l.id === id)).filter(Boolean), [recents, all]);

  // Favorites rearrange with the same gesture as the grid (Neil, Sep 22) -
  // a small drag scope of their own; the order IS the favorites array's
  // order. Saved live outside Customize (like favoriting itself), part of
  // the draft while Customizing so Save / Done keep their meaning.
  const favStripRef = useRef(null);
  const favScopes = useRef({});
  useLayoutEffect(() => {
    favScopes.current.fav = { keys: favoriteLinks.map(l => l._uid), folderCount: 0, container: favStripRef.current, canFold: () => false };
  });
  const favDrag = useTileDrag({
    editable: editing, onRequestEdit: () => setEditing(true), scopesRef: favScopes,
    onReorder: (_scope, order) => {
      const rank = new Map(order.map((k, i) => [k, i]));
      const keyFor = (f) => `${f.item_type}-${f.item_id}`;
      const reorder = (prev) => ({ ...prev, favorites: [...prev.favorites].sort((a, b) => (rank.get(keyFor(a)) ?? 1e9) - (rank.get(keyFor(b)) ?? 1e9)) });
      favDrag.commitWithFlip('fav', () => { if (editing) mutate(reorder); else mutateNow(reorder).catch(() => {}); });
    },
  });

  // Every department the filter can offer: the curated picker rows plus any
  // name a link still carries that the picker no longer lists.
  const departmentOptions = useMemo(() => sortDepartments([...departmentNames, ...meta.departments]), [departmentNames, meta.departments]);
  const departmentHasLinks = useCallback((d) => all.some(l => (l.departments || []).some(x => x.toLowerCase() === d.toLowerCase())), [all]);

  // The department chosen in the dropdown: into the active view like any
  // filter, and remembered per account in this browser so the next visit
  // opens on it (links/departments.js) - '' = All Departments, on purpose.
  const pickDepartment = useCallback((d) => {
    setAutoDepartment('');
    writePickedDepartment(myEmail, d);
    setFilters({ department: d, category: '' });
  }, [myEmail, setFilters]);

  // Default department (Neil, Oct 21 2026): the screen opens on the links
  // for the department the viewer is in, so what they see is relevant. Once
  // per visit, after the links, picker, directory and view have all
  // answered, and only when the view carries no department of its own: the
  // department they last picked here wins (All Departments included);
  // otherwise their own HR department, when the picker knows it and it has
  // at least one link - a department with nothing filed under it, or no
  // department on record, lands on All Departments rather than an empty
  // screen.
  const defaultedRef = useRef(false);
  useEffect(() => {
    if (defaultedRef.current) return;
    if (links === null || layoutLoading || !taxonomyLoaded || myDepartment === undefined) return;
    defaultedRef.current = true;
    if (viewDepartment) return;
    const remembered = readPickedDepartment(myEmail);
    if (remembered !== null) {
      setAutoDepartment(departmentOptions.find(d => d.toLowerCase() === remembered.toLowerCase()) || '');
      return;
    }
    const own = matchDepartment(myDepartment, departmentOptions);
    setAutoDepartment(own && departmentHasLinks(own) ? own : '');
  }, [links, layoutLoading, taxonomyLoaded, myDepartment, myEmail, viewDepartment, departmentOptions, departmentHasLinks]);

  // Department/Company filters: "All ..." shows everything; a department
  // shows the links filed under it PLUS the company-wide ones (no
  // department), since the screen now opens on the viewer's own department
  // (Oct 21 2026) and Outlook, Teams and the like belong to everyone. (Aug
  // 13 had excluded company-wide links from a picked department - "shows
  // too many links" - back when the default was All Departments.) Company
  // stays independent of department (AND'd).
  const deptFiltered = useMemo(() => all.filter(l => {
    const depts = l.departments || [];
    const deptOk = !department || depts.length === 0 || depts.some(d => d.toLowerCase() === department.toLowerCase());
    const coOk = !companyFilter || !(l.companies || []).length || l.companies.includes(companyFilter);
    return deptOk && coOk;
  }), [all, department, companyFilter]);

  // categoriesInUse drives the header stat ("N categories") - only what
  // actually has links. categoriesAvailable drives the filter chips, which
  // show the fixed CATEGORIES list up front (Neil, Aug 13) plus any
  // additional ones present in the data, so a category isn't hidden until
  // something's filed under it. A link can carry several categories now
  // (Aug 14) - flatMap instead of map so it shows up under each one.
  const categoriesInUse = useMemo(
    () => [...new Set(deptFiltered.flatMap(l => l.categories || []))],
    [deptFiltered]
  );
  const categoriesAvailable = useMemo(() => {
    const extra = categoriesInUse.filter(c => !categoryNames.includes(c)).sort();
    return [...categoryNames, ...extra];
  }, [categoriesInUse, categoryNames]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return deptFiltered.filter(l => {
      if (category && !(l.categories || []).includes(category)) return false;
      if (!needle) return true;
      return [l.name, l.description, ...(l.categories || []), ...(l.departments || [])].some(v => (v || '').toLowerCase().includes(needle));
    });
  }, [deptFiltered, category, q]);

  // Company My Layout and Personal Links each get their own itemsById with
  // the OTHER type left as an empty Map on purpose - even though both types
  // can now live in the same layout document (Aug 14, folders on Personal
  // Links too), resolveEntryLink returning undefined for the other type is
  // what makes it structurally impossible for a Company entry to render
  // inside Personal Links or vice versa, regardless of what's in the data.
  const unifiedItemsById = useMemo(() => ({
    external: new Map(filtered.map(l => [l.id, l])),
    personal: new Map(),
  }), [filtered]);
  // Personal Links' own filter bar (Aug 14) - mirrors the Company filter
  // logic above, minus the Company dropdown (Personal Links has no
  // company-portfolio concept). Only narrows what's resolvable via
  // personalItemsById (the same "quietly drops out of the grid/any folder"
  // behavior filtered has for Company) - never touches the underlying
  // personalLinks list or what seededPersonalMutate seeds from.
  const personalFiltered = useMemo(() => {
    const needle = pq.trim().toLowerCase();
    return (personalLinks || []).filter(l => {
      if (pDepartment && (l.department || '').toLowerCase() !== pDepartment.toLowerCase()) return false;
      if (pCategory && l.category !== pCategory) return false;
      if (!needle) return true;
      return [l.name, l.description, l.category, l.department].some(v => (v || '').toLowerCase().includes(needle));
    });
  }, [personalLinks, pDepartment, pCategory, pq]);
  const personalCategoriesAvailable = useMemo(
    () => [...new Set([...categoryNames, ...(personalLinks || []).map(l => l.category).filter(Boolean)])].sort(),
    [categoryNames, personalLinks]
  );
  const personalDepartmentsAvailable = useMemo(
    () => sortDepartments([...departmentNames, ...(personalLinks || []).map(l => l.department)]),
    [departmentNames, personalLinks]
  );
  const personalItemsById = useMemo(() => ({
    external: new Map(),
    personal: new Map(personalFiltered.map(l => [l.id, l])),
  }), [personalFiltered]);

  // A view (or Home) can easily have zero items for one of the two types -
  // e.g. every existing view was built before Personal folders existed, or
  // this is Home itself. LinksLayoutSection renders the synthesized default
  // order for display in that case, but an actual drag needs something real
  // in `items` to reorder - this wraps a mutator (the hook's dirty-tracked
  // `mutate`, or its always-live `mutateNow`) to seed that tab's default
  // order in first, on whichever mutator is passed. On a tab that is already
  // arranged it places any link the layout has not yet (withUnplaced), so a
  // drag saves a just-added link where it was shown.
  const seedFirst = (sourceType, sourceLinks, updater) => (prev) => {
    const seeded = hasCustomOrderFor(prev, sourceType)
      ? { ...prev, items: withUnplaced(prev.items, sourceLinks, sourceType) }
      : { ...prev, items: [...prev.items, ...defaultOrderItems(sourceLinks, sourceType)] };
    return updater(seeded);
  };
  const makeSeededMutate = (sourceType, sourceLinks) => (updater) => mutate(seedFirst(sourceType, sourceLinks, updater));
  const seededMutate = makeSeededMutate('external', all);
  const seededPersonalMutate = makeSeededMutate('personal', personalLinks || []);
  // Always-live counterpart used only for organizing an already-open
  // folder's contents (Aug 14, "when we drag an application from folder it
  // is not responsive... we should have the option to drag the application
  // from folder also and move to any other folder or just keep it on main
  // screen") - saves immediately, same as favoriting, so this works without
  // first entering Customize mode. Rearranging the main screen itself still
  // requires Customize/Save/Done, unchanged.
  const makeSeededMutateNow = (sourceType, sourceLinks) => (updater) => mutateNow(seedFirst(sourceType, sourceLinks, updater));
  const seededMutateNow = makeSeededMutateNow('external', all);
  const seededPersonalMutateNow = makeSeededMutateNow('personal', personalLinks || []);

  // View switcher name-prompt modal state + the actions that open it -
  // mirrors CustomDashboard.jsx's NameModal/openName/wrap pattern one
  // screen over. `wrap` is what turns a silent NameModal-swallowed
  // rejection into a visible banner - without it, a failed save/rename/
  // create just left the modal re-clickable with no explanation.
  const [nameModal, setNameModal] = useState(null);
  const [viewMenu, setViewMenu] = useState(false);
  const viewGroupRef = useRef(null);
  const openName = (opts) => { setViewMenu(false); setNameModal(opts); };
  const wrap = (fn, okMsg) => async (...a) => {
    try { await fn(...a); if (okMsg) setBanner({ kind: 'ok', text: okMsg }); }
    catch (e) { setBanner({ kind: 'err', text: e?.message || 'Something went wrong.' }); throw e; }
  };
  const confirmDiscard = async () => !dirty || dialog.confirm('You have unsaved changes to your layout - discard them?', { title: 'Unsaved Changes', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true });
  const guardedSwitch = async (id) => { if (await confirmDiscard()) switchView(id); };
  const isOwnView = !!activeView;
  const saveViewLayout = wrap(async () => {
    if (isOwnView) { await saveView(); return; }
    openName({
      title: 'Save your layout', initial: 'My view', cta: 'Save view',
      onSubmit: wrap(async (name) => { const v = await saveAsNew(name); await setDefaultView(v.id); }, 'Layout saved'),
    });
  }, isOwnView ? 'Layout saved' : null);
  const saveAsNewView = () => openName({
    title: 'Save as a new view', initial: '', cta: 'Create view',
    onSubmit: wrap(name => saveAsNew(name), 'View created'),
  });
  const renameCurrentView = () => openName({
    title: 'Rename view', initial: activeView?.name || '', cta: 'Rename',
    onSubmit: wrap(name => renameView(activeId, name), 'Renamed'),
  });
  const createNew = () => openName({
    title: 'Create a new view', label: 'Starts from the default layout - customize it after', initial: '', cta: 'Create view',
    onSubmit: wrap(name => createNewView(name), 'View created - customize away'),
  });
  const guardedNew = async () => { if (await confirmDiscard()) createNew(); };
  const guardedDone = async () => { if (await confirmDiscard()) { setEditing(false); reloadViews(); } };
  // Customize mode is unmistakable (Neil, Sep 22): the page fades around
  // the tiles (body.links-editing, see style.css), a bar at the bottom
  // holds Save / Done, and Escape leaves - unless a drag, a folder, or a
  // dialog is open, in which case Escape belongs to that.
  useEffect(() => {
    document.body.classList.toggle('links-editing', editing);
    return () => document.body.classList.remove('links-editing');
  }, [editing]);
  useEffect(() => {
    if (!editing) return;
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (nameModal || document.body.classList.contains('links-dragging')) return;
      if (document.querySelector('.modal-overlay, [role="dialog"]')) return;
      guardedDone();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
  const makeDefault = wrap(async () => { setViewMenu(false); if (activeId) await setDefaultView(activeId); }, 'Set as your default');
  const deleteCurrentView = async () => {
    setViewMenu(false);
    if (!activeId) return;
    if (await dialog.confirm(`Delete "${activeView?.name}"?`, { title: 'Delete View', confirmText: 'Delete', danger: true })) removeView(activeId).catch(e => setBanner({ kind: 'err', text: e?.message }));
  };

  const openLink = (link) => {
    window.open(link.url, '_blank', 'noopener,noreferrer');
    pushRecent(link.id);
    api.clickExternalLink(link.id).then(updated => {
      setLinks(prev => (prev || []).map(l => (l.id === link.id ? updated : l)));
    }).catch(() => {});
  };

  // Drag-reorder (Manage > All Links) - optimistic update, one bulk PATCH per
  // drop rather than per-row, then resync from the server if it fails so a
  // rejected reorder doesn't leave the UI showing an order that didn't save.
  const reorderCategory = async (orderedIds) => {
    const rank = new Map(orderedIds.map((id, i) => [id, (i + 1) * 10]));
    setLinks(prev => (prev || []).map(l => (rank.has(l.id) ? { ...l, sort_order: rank.get(l.id) } : l)));
    try {
      await api.reorderExternalLinks(orderedIds.map(id => ({ id, sort_order: rank.get(id) })));
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || 'Could not save the new order.' });
      load();
    }
  };

  const onImported = (importedLinks) => {
    if (!importedLinks.length) return;
    const createdLinks = importedLinks.map(canonLink);
    setLinks(prev => [...(prev || []), ...createdLinks]);
    createdLinks.forEach(l => {
      (l.categories || []).forEach(c => {
        if (!meta.categories.includes(c)) setMeta(m => ({ ...m, categories: [...new Set([...m.categories, c])].sort() }));
      });
      (l.departments || []).forEach(d => {
        if (!meta.departments.includes(d)) setMeta(m => ({ ...m, departments: sortDepartments([...m.departments, d]) }));
      });
    });
  };

  // Shorten Descriptions (Aug 14) - the short-category autofill only ever
  // applied going forward to new Add Link submissions; a link added before
  // that shipped (or via CSV import, which never set a description at all)
  // keeps its old long description until someone explicitly refreshes it,
  // here or per-row.
  const refreshDescription = async (link) => {
    try {
      const updated = await api.refreshLinkDescription(link.id);
      setLinks(prev => (prev || []).map(l => (l.id === link.id ? updated : l)));
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || `Could not refresh "${link.name}"'s description.` });
    }
  };
  const refreshAllDescriptions = async () => {
    try {
      const res = await api.refreshAllLinkDescriptions();
      await load(); // one bulk call already wrote every row server-side - just resync the list
      setBanner({ kind: 'ok', text: `Updated ${res.updated} of ${res.total} link descriptions.` });
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || 'Could not refresh descriptions.' });
    }
  };

  const openAdd = () => setModal({ mode: 'add', id: null, form: { ...emptyForm, departments: department ? [department] : [], companies: companyFilter ? [companyFilter] : [], categories: category ? [category] : [] } });
  const openAddForDept = (dept) => setModal({ mode: 'add', id: null, form: { ...emptyForm, departments: [dept] } });
  // Add from a request: the create form prefilled; the save marks the request added.
  const openAddFromRequest = (req) => setModal({ mode: 'add', id: null, requestId: req.id, form: { ...emptyForm, name: req.name, url: req.url } });
  const declineRequest = async (req) => {
    try {
      await api.declineLinkRequest(req.id);
      setRequests(prev => prev.filter(r => r.id !== req.id));
      setBanner({ kind: 'ok', text: `Request for "${req.name}" declined.` });
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || 'Could not decline this request.' });
    }
  };
  const checkLink = async (link) => {
    try {
      const r = await api.checkExternalLink(link.id);
      const updated = canonLink(r.link);
      setLinks(prev => (prev || []).map(l => (l.id === link.id ? updated : l)));
      // ok = answered; miss = no answer (a first miss is a strike, a second
      // marks it); skipped = only reachable from inside the network, not checked.
      setBanner(r.result === 'skipped' ? { kind: 'ok', text: `"${link.name}": ${r.message}.` }
        : r.result === 'miss' ? { kind: 'err', text: updated.unreachable_since ? `"${link.name}" is not reachable.` : `"${link.name}" did not answer - one more miss marks it.` }
        : { kind: 'ok', text: `"${link.name}" is reachable.` });
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || 'Could not check this link.' });
    }
  };
  const openEdit = (link) => setModal({
    mode: 'edit', id: link.id,
    form: {
      name: link.name, url: link.url, categories: link.categories || [], description: link.description || '',
      departments: link.departments || [], companies: link.companies || [], icon: link.icon || 'Link2', is_pinned: !!link.is_pinned,
      service_area: link.service_area || '',
    },
  });

  const save = async () => {
    const f = modal.form;
    if (!f.name.trim() || !f.url.trim()) {
      setBanner({ kind: 'err', text: 'Name and URL are required.' });
      return;
    }
    const url = /^https?:\/\//i.test(f.url.trim()) ? f.url.trim() : `https://${f.url.trim()}`;
    const dupe = all.find(l => l.id !== modal.id && normalizeUrl(l.url) === normalizeUrl(url));
    if (dupe) {
      setBanner({ kind: 'err', text: `This link is already added as "${dupe.name}"${dupe.departments?.length ? ` (${dupe.departments.join(', ')})` : ''}.` });
      return;
    }
    setSaving(true);
    try {
      if (modal.mode === 'add') {
        const created = canonLink(await api.createExternalLink({ ...f, url }));
        setLinks(prev => [...(prev || []), created]);
        setBanner({ kind: 'ok', text: `"${created.name}" added.` });
        if (modal.requestId) api.markLinkRequestAdded(modal.requestId, created.id).then(loadRequests).catch(() => {});
      } else {
        const updated = canonLink(await api.updateExternalLink(modal.id, { ...f, url }));
        setLinks(prev => (prev || []).map(l => (l.id === modal.id ? updated : l)));
        setBanner({ kind: 'ok', text: `"${updated.name}" updated.` });
      }
      if (!meta.categories.includes(f.category)) setMeta(m => ({ ...m, categories: [...m.categories, f.category].sort() }));
      if (f.department && !meta.departments.includes(f.department)) setMeta(m => ({ ...m, departments: [...m.departments, f.department].sort() }));
      setModal(null);
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || 'Could not save this link.' });
    } finally {
      setSaving(false);
    }
  };

  const remove = (link) => dialog.confirm(`Remove "${link.name}" from Links? This cannot be undone.`, {
    title: 'Remove Link?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Remove', doneText: 'Removed',
    onConfirm: async () => {
      try {
        await api.deleteExternalLink(link.id);
        setLinks(prev => (prev || []).filter(l => l.id !== link.id));
        setBanner({ kind: 'ok', text: `"${link.name}" removed.` });
      } catch (e) {
        throw new Error(e?.message || 'Could not remove this link.', { cause: e });
      }
    },
  });

  // Bulk category/department reassignment (Manage > All Links, Aug 14) -
  // no dedicated bulk endpoint; loops the existing single-link PATCH since
  // Manage's own link counts are small enough that N requests is fine, and
  // it reuses the exact same validation/audit path each individual edit
  // already goes through rather than adding a second bulk code path server-
  // side to keep in sync. Applies whichever of category/department was
  // actually picked - an empty array is left untouched, not cleared. Sets
  // categories/departments to exactly the picked set (replaces, doesn't
  // merge into each link's existing values) - simplest mental model for
  // "reassign these N links," now that the picker itself supports several
  // values at once (Aug 14, checkboxes here matching Add/Edit).
  const bulkUpdateLinks = async (ids, patch) => {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => Array.isArray(v) ? v.length > 0 : v !== '' && v != null));
    if (!ids.length || Object.keys(clean).length === 0) return;
    const results = await Promise.allSettled(ids.map(id => api.updateExternalLink(id, clean)));
    const updatedById = new Map();
    let failed = 0;
    results.forEach((r, i) => { if (r.status === 'fulfilled') updatedById.set(ids[i], r.value); else failed++; });
    setLinks(prev => (prev || []).map(l => updatedById.get(l.id) || l));
    if (failed) setBanner({ kind: 'err', text: `Updated ${updatedById.size} link${updatedById.size === 1 ? '' : 's'}, ${failed} failed.` });
    else setBanner({ kind: 'ok', text: `Updated ${updatedById.size} link${updatedById.size === 1 ? '' : 's'}.` });
  };

  // Bulk delete (Manage > All Links, Aug 14) - same loop-the-single-endpoint
  // approach as bulkUpdateLinks above, same reasoning. Returns whether it
  // actually proceeded, so the caller can leave the selection intact on a
  // cancelled confirm instead of clearing it as if something happened.
  const bulkDeleteLinks = async (ids) => {
    if (!ids.length) return false;
    return dialog.confirm(`Remove ${ids.length} link${ids.length === 1 ? '' : 's'} from Links? This cannot be undone.`, {
      title: `Remove ${ids.length} Link${ids.length === 1 ? '' : 's'}?`, hold: true, holdMs: HOLD_MAJOR_MS, confirmText: 'Remove', doneText: 'Removed',
      onConfirm: async () => {
        const results = await Promise.allSettled(ids.map(id => api.deleteExternalLink(id)));
        const removed = new Set();
        let failed = 0;
        results.forEach((r, i) => { if (r.status === 'fulfilled') removed.add(ids[i]); else failed++; });
        setLinks(prev => (prev || []).filter(l => !removed.has(l.id)));
        if (failed) setBanner({ kind: 'err', text: `Removed ${removed.size} link${removed.size === 1 ? '' : 's'}, ${failed} failed.` });
        else setBanner({ kind: 'ok', text: `Removed ${removed.size} link${removed.size === 1 ? '' : 's'}.` });
      },
    });
  };

  const bumpPersonalClick = (link) => {
    api.clickPersonalLink(link.id).then(updated => {
      setPersonalLinks(prev => (prev || []).map(l => (l.id === link.id ? updated : l)));
    }).catch(() => {});
  };

  // No vault credential attached - the plain open, unchanged from before.
  const openPersonalLink = (link) => {
    if (!link.vault_cred_id) {
      window.open(link.url, '_blank', 'noopener,noreferrer');
      bumpPersonalClick(link);
      return;
    }
    // A window opened synchronously in the click handler is never treated as
    // a popup; one opened after the `await` below (once reveal() returns)
    // usually would be, since the click's user-activation window has likely
    // expired by then - so open a blank tab now and point it at the real URL
    // once we know whether the copy succeeded. Deliberately no noopener/
    // noreferrer here: per spec, either one makes window.open() return null
    // instead of a handle, which would leave this tab permanently stuck on
    // about:blank since there'd be nothing left to navigate. Sever the
    // opener link manually right after navigating it instead, once it's
    // safe to do so.
    const win = window.open('', '_blank');
    revealAndOpen(link, win);
  };

  const gotoAndDetach = (win, url) => {
    if (!win) { window.open(url, '_blank', 'noopener,noreferrer'); return; }
    win.location = url;
    try { win.opener = null; } catch { /* older browser - opener link stays, acceptable fallback */ }
  };

  const revealAndOpen = async (link, win) => {
    try {
      const secret = await revealPersonal(link.vault_cred_id);   // opened in this browser when encrypted (12/01/2026)
      try { await navigator.clipboard?.writeText(secret); } catch { /* clipboard blocked - link still opens */ }
      setBanner({ kind: 'ok', text: `Password for "${link.name}" copied to your clipboard - paste it on the page that just opened.` });
      gotoAndDetach(win, link.url);
      bumpPersonalClick(link);
    } catch (e) {
      if (e?.status === 403 && e?.detail?.code === 'personal_vault_locked') {
        win?.close();
        setPendingVaultOpen(link);
        setShowVaultLockGate(true);
        return;
      }
      setBanner({ kind: 'err', text: e?.message || 'Could not copy the linked password - opening the link only.' });
      gotoAndDetach(win, link.url);
      bumpPersonalClick(link);
    }
  };

  const openAddPersonal = () => setPersonalModal({ mode: 'add', id: null, form: { name: '', url: '', description: '', icon: 'Link2', vault_cred_id: '', department: '', category: '' } });
  const openEditPersonal = (link) => setPersonalModal({
    mode: 'edit', id: link.id,
    form: {
      name: link.name, url: link.url, description: link.description || '', icon: link.icon || 'Link2', vault_cred_id: link.vault_cred_id || '',
      department: link.department || '', category: link.category || '',
    },
  });

  const savePersonal = async () => {
    const f = personalModal.form;
    if (!f.name.trim() || !f.url.trim()) {
      setBanner({ kind: 'err', text: 'Name and URL are required.' });
      return;
    }
    const url = /^https?:\/\//i.test(f.url.trim()) ? f.url.trim() : `https://${f.url.trim()}`;
    const dupe = (personalLinks || []).find(l => l.id !== personalModal.id && normalizeUrl(l.url) === normalizeUrl(url));
    if (dupe) {
      setBanner({ kind: 'err', text: `This is already in your Personal Links as "${dupe.name}".` });
      return;
    }
    setPersonalSaving(true);
    try {
      if (personalModal.mode === 'add') {
        const created = await api.createPersonalLink({ ...f, url });
        setPersonalLinks(prev => [...(prev || []), created]);
        setBanner({ kind: 'ok', text: `"${created.name}" added to Personal Links.` });
      } else {
        const updated = await api.updatePersonalLink(personalModal.id, { ...f, url });
        setPersonalLinks(prev => (prev || []).map(l => (l.id === personalModal.id ? updated : l)));
        setBanner({ kind: 'ok', text: `"${updated.name}" updated.` });
      }
      setPersonalModal(null);
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || 'Could not save this link.' });
    } finally {
      setPersonalSaving(false);
    }
  };

  const removePersonal = async (link) => {
    if (!(await dialog.confirm(`Remove "${link.name}" from your Personal Links?`, { title: 'Remove Personal Link', confirmText: 'Remove', danger: true }))) return;
    try {
      await api.deletePersonalLink(link.id);
      setPersonalLinks(prev => (prev || []).filter(l => l.id !== link.id));
      setBanner({ kind: 'ok', text: `"${link.name}" removed.` });
    } catch (e) {
      setBanner({ kind: 'err', text: e?.message || 'Could not remove this link.' });
    }
  };

  // My Layout's per-entry action/permission set (see entryActions) - built
  // here, after every handler it references is defined, since this is a
  // plain object evaluated immediately (unlike the JSX below, which only
  // reads these closures once actually invoked on a later render pass).
  const actionCtx = {
    canManage, canDelete,
    favoriteExternalIds, toggleFavorite, favoritePersonalIds, togglePersonalFavorite,
    onOpenExternal: openLink, onEditExternal: openEdit, onDeleteExternal: remove,
    onOpenPersonal: openPersonalLink, onEditPersonal: openEditPersonal, onDeletePersonal: removePersonal,
  };

  // Gate on layoutLoading too, not just links - resolving personalization
  // after the grid has already painted the default category view would flash
  // straight into "My Layout" for anyone customized, which is exactly the
  // visible layout jump the personalization spec calls out to avoid.
  const isLoading = (links === null || layoutLoading) && !error;
  const isEmpty = !isLoading && !error && filtered.length === 0;


  return (
    <div>
      {banner && (
        <div style={{
          marginBottom: 14, padding: '10px 14px', borderRadius: 10, fontSize: 13, fontWeight: 500,
          background: banner.kind === 'ok' ? 'hsla(var(--color-green),0.12)' : 'hsla(var(--color-red),0.12)',
          color: banner.kind === 'ok' ? 'hsl(var(--color-green))' : 'hsl(var(--color-red))',
        }}>
          {banner.text}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 20 }}>
        <div className="links-dim" style={{ display: 'inline-flex', alignItems: 'center', gap: 2, borderRadius: 12, border: '1px solid var(--wk-line2)', background: 'var(--mist)', padding: 4 }}>
          <button onClick={() => setSection('company')} style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '7px 16px', borderRadius: 8, fontSize: 13, fontWeight: 600,
            border: 'none', cursor: 'pointer', fontFamily: 'inherit', transition: 'background .15s, color .15s',
            background: section === 'company' ? 'var(--card)' : 'transparent',
            color: section === 'company' ? 'var(--ink)' : 'var(--muted)',
            boxShadow: section === 'company' ? '0 1px 4px rgba(0,0,0,.12)' : 'none',
          }}>
            <Globe size={13} /> Company Links
          </button>
          <button onClick={() => setSection('personal')} style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '7px 16px', borderRadius: 8, fontSize: 13, fontWeight: 600,
            border: 'none', cursor: 'pointer', fontFamily: 'inherit', transition: 'background .15s, color .15s',
            background: section === 'personal' ? PERSONAL_COLOR.fg : 'transparent',
            color: section === 'personal' ? '#fff' : 'var(--muted)',
            boxShadow: section === 'personal' ? '0 1px 4px rgba(0,0,0,.12)' : 'none',
          }}>
            <Lock size={13} /> Personal Links{personalLinks && personalLinks.length > 0 ? ` (${personalLinks.length})` : ''}
          </button>
        </div>
        {/* No page title (Neil, 11/06/2026): the module bar names the module and
            the lit Links tab. The view picker, Customize and Manage stand at the
            right end of the Company / Personal line (12/09/2026: they had a row
            of their own above it). */}
        <div className="links-dim" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginLeft: 'auto' }}>
          {/* View select + "..." menu trigger read as ONE joined control
              (Aug 14 - "i don't see the use of 3 dot button separately,
              incorporate them with... view selection") rather than two
              separate pill buttons sitting side by side. The dropdown menu
              is portaled (AnchoredMenu) and pinned under the pill - rendered
              inside the overflow:hidden pill it was clipped to invisible
              ("its just a placeholder", Aug 14), and a scrolling toolbar
              above it on a phone clips it the same way. */}
          <div>
            <div ref={viewGroupRef} style={{ display: 'flex', alignItems: 'stretch', border: '1px solid var(--wk-line2)', borderRadius: 10, overflow: 'hidden' }}>
              <select value={activeId || ''}
                onChange={e => { const val = e.target.value; if (val === '__new__') guardedNew(); else guardedSwitch(val || null); }}
                className="form-select" title="Switch layout view"
                style={{ fontSize: 13, fontWeight: 600, width: 150, padding: '7px 30px 7px 11px', lineHeight: 1.4, height: 'auto', border: 'none', borderRadius: 0, background: 'var(--card)' }}>
                <option value="">Home</option>
                {views.length > 0 && (
                  <optgroup label="My views">
                    {views.map(v => <option key={v.id} value={v.id}>{v.name}{v.isDefault ? ' ★' : ''}</option>)}
                  </optgroup>
                )}
                <option value="__new__">＋ New view…</option>
              </select>
              <button onClick={() => setViewMenu(m => !m)} title="View options" aria-label="View options" aria-haspopup="menu" aria-expanded={viewMenu}
                style={{ display: 'flex', alignItems: 'center', padding: '0 9px', border: 'none', borderLeft: '1px solid var(--wk-line2)', background: 'var(--card)', cursor: 'pointer', color: 'var(--muted)' }}>
                <MoreHorizontal size={15} />
              </button>
            </div>
            <AnchoredMenu anchorRef={viewGroupRef} open={viewMenu} onClose={() => setViewMenu(false)} align="end" minWidth={210}
              style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 12, boxShadow: '0 18px 50px rgba(17,24,39,0.18)', padding: 6 }}>
              <div style={{ padding: '6px 10px 9px', borderBottom: '1px solid var(--line)', marginBottom: 5 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', maxWidth: 210, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{activeView?.name || 'Home'}</div>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)', marginTop: 2 }}>{activeView ? (activeView.isDefault ? 'Your default view' : 'Personal view') : 'Built-in layout'}</div>
              </div>
              {isOwnView && <ViewMenuItem icon={Pencil} label="Rename view" onClick={() => { setViewMenu(false); renameCurrentView(); }} />}
              {isOwnView && !activeView.isDefault && <ViewMenuItem icon={Star} label="Set as my default" onClick={makeDefault} />}
              {!isOwnView && views.some(v => v.isDefault) && (
                <ViewMenuItem icon={LayoutGrid} label="Make Home my default"
                  onClick={() => { setViewMenu(false); clearDefaultView().catch(e => setBanner({ kind: 'err', text: e?.message })); }} />
              )}
              {/* Divider only under actions - with none (built-in Home) the
                  header's own rule already separates, and two read as a glitch. */}
              {(isOwnView || views.some(v => v.isDefault)) && <div style={{ borderTop: '1px solid var(--line)', margin: '5px 0' }} />}
              <ViewMenuItem icon={Copy} label="Save as new view" onClick={() => { setViewMenu(false); saveAsNewView(); }} />
              {isOwnView && <ViewMenuItem icon={Trash2} label="Delete view" danger onClick={deleteCurrentView} />}
            </AnchoredMenu>
          </div>
          {editing ? (
            <>
              <button className="primary-btn" style={{ opacity: dirty ? 1 : 0.6 }} onClick={saveViewLayout} disabled={!dirty}>
                <Save size={14} /> {dirty ? 'Save' : 'Saved'}
              </button>
              <button className="secondary-btn" onClick={guardedDone}><X size={14} /> Done</button>
            </>
          ) : (
            <button className="secondary-btn" onClick={() => setEditing(true)}><SlidersHorizontal size={14} /> Customize</button>
          )}
          {/* One Manage, same spot on both tabs (Neil, Sep 29): Personal's
              used to sit down in its filter row, so switching tabs moved it
              ~150px and slid Customize over - the header jumped. It opens
              what that tab manages: all links, or the personal taxonomy. */}
          {canManage && (
            <button className="primary-btn"
              onClick={() => (section === 'company' ? setShowManage(true) : setShowPersonalTaxonomy(true))}
              title={section === 'company' ? 'Manage company links' : 'Manage departments and categories for your links'}>
              <Settings2 size={14} /> Manage
            </button>
          )}
          {!canManage && section === 'company' && (
            <button className="secondary-btn" onClick={() => setShowRequest(true)} title="Ask for a company link to be added">
              <Send size={14} /> Request a Link
            </button>
          )}
        </div>
      </div>

      {section === 'personal' && (<>
        <div className="links-dim" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 20, alignItems: 'center' }}>
          <div style={{ position: 'relative', flex: '1 1 260px', minWidth: 220 }}>
            <Search size={15} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
            <input
              className="form-input" placeholder="Search your links..."
              style={{ paddingLeft: 36 }} value={pq} onChange={e => setPq(e.target.value)}
            />
          </div>
          <select className="form-select" style={{ width: 'auto', minWidth: 170 }} value={pDepartment} onChange={e => setPDepartment(e.target.value)}>
            <option value="">All Departments</option>
            {personalDepartmentsAvailable.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
          <select className="form-select" style={{ width: 'auto', minWidth: 170 }} value={pCategory} onChange={e => setPCategory(e.target.value)}>
            <option value="">All Categories</option>
            {personalCategoriesAvailable.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <button className="secondary-btn" onClick={() => setShowImportBookmarks(true)} title="Bring in a bookmarks file exported from your browser">
            <Upload size={14} /> Import Bookmarks
          </button>
          {/* Same tile/list toggle as Company, so the row keeps its shape
              across the tab switch instead of the search box resizing. */}
          {!editing && <ViewToggle view={gridView} onChange={setGridView} />}
        </div>
        <PersonalLinksSection
          layout={layout} itemsById={personalItemsById} actionCtx={actionCtx}
          mutate={seededPersonalMutate} immediateMutate={seededPersonalMutateNow} allLinks={personalLinks || []}
          onAdd={openAddPersonal} editable={editing} onRequestEdit={() => setEditing(true)} view={gridView}
        />
        {showPersonalTaxonomy && (
          <TaxonomyModal taxonomy={taxonomy} onAdd={addTaxonomy} onRename={renameTaxonomy} onDelete={deleteTaxonomy}
            onClose={() => setShowPersonalTaxonomy(false)} />
        )}
      </>)}

      {section === 'company' && (<>
        {/* Personal shortcuts - client-local, not scoped by the filters below.
            Favorites on the left and Recently Used on the right (Sep 22) so
            the two short strips share one row instead of stacking, each
            beside a wide empty margin; auto-fit collapses them to one column
            on narrow screens. Favorites is tile-only - the tile/list toggle
            it used to carry was dropped the same day. */}
        {(favoriteLinks.length > 0 || recentLinks.length > 0) && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', columnGap: 24 }}>
            {favoriteLinks.length > 0 && (
              <PersonalStrip title="Favorites" icon={Bookmark} links={favoriteLinks}
                onOpen={(l) => (l._favType === 'personal' ? openPersonalLink(l) : openLink(l))}
                drag={favDrag} scope="fav" editable={editing} stripRef={favStripRef} />
            )}
            {recentLinks.length > 0 && (
              <PersonalStrip title="Recently Used" icon={History} links={recentLinks}
                onOpen={openLink} className="links-dim" />
            )}
          </div>
        )}

        {/* Filter bar - category chips sit inline beside the Companies
            dropdown (Aug 14), not stacked on their own row below, so the
            filter bar reads as one control group instead of two. The chip
            strip gets its own shrinkable/scrollable flex item (minWidth: 0)
            so a long category list scrolls horizontally in place rather
            than pushing the search box and dropdowns off narrower screens. */}
        <div className="links-dim" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 20, alignItems: 'center' }}>
          <div style={{ position: 'relative', flex: '1 1 260px', minWidth: 220 }}>
            <Search size={15} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
            <input
              ref={searchRef}
              className="form-input" placeholder="Search Links..."
              style={{ paddingLeft: 36 }} value={q} onChange={e => setQ(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); openFirstOnScreen(); } }}
            />
          </div>
          <select className="form-select" style={{ width: 'auto', minWidth: 170 }} value={department}
            aria-label="Department" onChange={e => pickDepartment(e.target.value)}>
            <option value="">All Departments</option>
            {departmentOptions.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
          {companies.length > 0 && (
            <select className="form-select" style={{ width: 'auto', minWidth: 170 }} value={companyFilter}
              onChange={e => setFilters({ company: e.target.value, category: '' })}>
              <option value="">All Companies</option>
              {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {categoriesAvailable.length > 0 && (
            <select className="form-select" style={{ width: 'auto', minWidth: 170 }} value={category}
              onChange={e => setCategory(e.target.value)}>
              <option value="">All Categories</option>
              {categoriesAvailable.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          {!editing && <ViewToggle view={gridView} onChange={setGridView} />}
        </div>

        <AsyncSection
          loading={isLoading}
          error={error}
          isEmpty={isEmpty}
          onRetry={load}
          skeleton={<SkeletonBlocks count={16} height={86} borderRadius={16} gridTemplateColumns="repeat(auto-fill, 86px)" />}
          emptyContent={
            <div style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--muted)' }}>
              <LayoutGrid size={32} style={{ opacity: 0.4, marginBottom: 10 }} />
              <p style={{ fontSize: 14 }}>{department ? `No links for ${department} yet.` : 'No links match these filters yet.'}</p>
              {canManage && <p style={{ fontSize: 13, marginTop: 4 }}>Use "Manage" to start building this department's directory.</p>}
              {department && (
                <button type="button" className="secondary-btn" style={{ marginTop: 12 }} onClick={() => pickDepartment('')}>
                  Show All Departments
                </button>
              )}
            </div>
          }
        >
          <Section title="Links" icon={LayoutGrid}>
            <LinksLayoutSection
              sourceType="external" layout={layout} itemsById={unifiedItemsById} actionCtx={actionCtx}
              mutate={seededMutate} immediateMutate={seededMutateNow} allLinks={all} editable={editing}
              view={gridView} onRequestEdit={() => setEditing(true)}
            />
            {!hintDismissed && !editing && gridView === 'tile' && all.length > 1 && (
              <div className="links-hint links-dim">
                <FolderPlus size={14} />
                <span>Tip: drag an app onto another to make a folder. Press and hold to rearrange.</span>
                <button type="button" className="links-hint-close" onClick={dismissHint} aria-label="Dismiss tip" title="Dismiss"><X size={13} /></button>
              </div>
            )}
          </Section>
        </AsyncSection>
      </>)}

      {editing && (
        <div className="links-edit-bar" role="toolbar" aria-label="Customize">
          <span className="links-edit-bar-text">
            <SlidersHorizontal size={14} style={{ color: 'var(--wk-brand-ink)' }} />
            <b>Editing layout</b>
            <span className="links-edit-bar-hint">Drag to arrange, drop one app on another to make a folder, Esc to finish</span>
          </span>
          <button className="primary-btn" style={{ opacity: dirty ? 1 : 0.6 }} onClick={saveViewLayout} disabled={!dirty}>
            <Save size={14} /> {dirty ? 'Save' : 'Saved'}
          </button>
          <button className="secondary-btn" onClick={guardedDone}><X size={14} /> Done</button>
        </div>
      )}

      {showManage && (
        <ManageModal
          links={all} onClose={() => setShowManage(false)}
          onAdd={openAdd} onAddForDept={openAddForDept} onEdit={openEdit} onDelete={remove}
          canDelete={canDelete} onReorder={reorderCategory} onImported={onImported}
          companyName={companyName}
          onRefreshDescription={refreshDescription} onRefreshAllDescriptions={refreshAllDescriptions}
          taxonomy={taxonomy} onAddTaxonomy={addTaxonomy} onRenameTaxonomy={renameTaxonomy} onDeleteTaxonomy={deleteTaxonomy}
          departmentNames={departmentNames} categoryNames={categoryNames} onBulkUpdate={bulkUpdateLinks} onBulkDelete={bulkDeleteLinks}
          requests={requests} onAddFromRequest={openAddFromRequest} onDeclineRequest={declineRequest} onCheck={checkLink}
        />
      )}

      {showRequest && (
        <LinkRequestModal onClose={() => setShowRequest(false)}
          onSent={(name) => { setShowRequest(false); setBanner({ kind: 'ok', text: `Request for "${name}" sent to the links admins.` }); }} />
      )}

      {showImportBookmarks && (
        <ImportBookmarksModal existing={personalLinks || []} onClose={() => setShowImportBookmarks(false)}
          onImported={(created) => { if (created.length) setPersonalLinks(prev => [...(prev || []), ...created.map(canonPersonalLink)]); }} />
      )}

      {modal && (
        <LinkModal
          modal={modal} setModal={setModal} save={save} saving={saving}
          departments={departmentOptions}
          categories={[...new Set([...categoryNames, ...meta.categories])].sort()} companies={companies}
          existingLinks={all}
        />
      )}

      {personalModal && (
        <PersonalLinkModal modal={personalModal} setModal={setPersonalModal} save={savePersonal} saving={personalSaving} existingLinks={personalLinks || []}
          departments={departmentNames} categories={categoryNames} />
      )}

      {showVaultLockGate && (
        <PersonalLockGate
          userEmail={myEmail}
          onClose={() => { setShowVaultLockGate(false); setPendingVaultOpen(null); }}
          onUnlocked={() => {
            setShowVaultLockGate(false);
            const link = pendingVaultOpen;
            setPendingVaultOpen(null);
            if (link) openPersonalLink(link);
          }}
        />
      )}

      {nameModal && <NameModal {...nameModal} onClose={() => setNameModal(null)} />}
    </div>
  );
}

// The one section-heading treatment on this page - uppercase kicker, icon,
// a rule that fills the rest of the line. Links, Favorites and Recently
// Used all use it (Neil, Sep 22: same line style, same size, consistent).
function SectionHeader({ title, icon: Icon, color }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
      {Icon && <Icon size={15} style={{ color: color?.fg || 'var(--muted)' }} />}
      <h3 style={{
        fontSize: 13, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.06em',
        color: color?.fg || 'var(--muted)', margin: 0,
      }}>
        {title}
      </h3>
      <div style={{ flex: 1, height: 1, background: 'var(--line)' }} />
    </div>
  );
}

function Section({ title, icon, color, children }) {
  return (
    <div style={{ marginBottom: 28 }}>
      <SectionHeader title={title} icon={icon} color={color} />
      {children}
    </div>
  );
}

// Tile/List toggle (Aug 14) - one instance, on the main grid beside All
// Categories. Favorites had its own until Sep 22; it is tile-only now.
function ViewToggle({ view, onChange }) {
  return (
    <div style={{ display: 'inline-flex', background: 'var(--mist)', borderRadius: 8, padding: 2 }}>
      <button type="button" onClick={() => onChange('tile')} title="Tile view"
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 26, border: 'none',
          borderRadius: 6, cursor: 'pointer', background: view === 'tile' ? 'var(--card)' : 'transparent',
          color: view === 'tile' ? 'var(--ink)' : 'var(--muted)', boxShadow: view === 'tile' ? '0 1px 3px rgba(0,0,0,.12)' : 'none',
        }}>
        <LayoutGrid size={14} />
      </button>
      <button type="button" onClick={() => onChange('list')} title="List view"
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 26, border: 'none',
          borderRadius: 6, cursor: 'pointer', background: view === 'list' ? 'var(--card)' : 'transparent',
          color: view === 'list' ? 'var(--ink)' : 'var(--muted)', boxShadow: view === 'list' ? '0 1px 3px rgba(0,0,0,.12)' : 'none',
        }}>
        <List size={14} />
      </button>
    </div>
  );
}

// Category shown to the right of a link in list view. Bulk-imported links
// whose sheet row had no category are saved under a literal "Imported"
// placeholder category (import_external_links in external_links.py) so they
// still group together in the filters - that is bookkeeping, not something
// worth a label beside the name, so it reads as no category here. Assign a
// real category in Manage and it shows like any other.
const IMPORT_PLACEHOLDER_CATEGORY = 'Imported';
function listCategory(link) {
  // External carries `categories` (array, Aug 14); Personal still has the
  // single `category` string.
  const cat = link.categories ? primaryCategory(link) : link.category;
  return cat === IMPORT_PLACEHOLDER_CATEGORY ? '' : cat;
}

// Compact list-view row - the read-only alternative to an icon AppTile/
// FolderTile, used only when a Tile/List toggle is set to List. Folders
// show a member count instead of a description; both open the same way
// tiles do (a link opens the URL, a folder opens FolderModal).
function LinksListRow({ icon, name, sub, onOpen, isFolder }) {
  return (
    <button onClick={onOpen} className="dash-link-row"
      style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 10px', border: 'none', background: 'none', borderRadius: 8, cursor: 'pointer', textAlign: 'left', width: '100%', fontFamily: 'inherit' }}
      onMouseEnter={e => e.currentTarget.style.background = 'var(--mist)'}
      onMouseLeave={e => e.currentTarget.style.background = 'none'}>
      {icon}
      <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
      {sub && <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}>{sub}</span>}
      {isFolder && <FolderOpen size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />}
    </button>
  );
}

// One flat accent (not category-hashed like colorFor, since personal links
// have no category) so every tile in this section reads as visually distinct
// from the shared directory below it at a glance.
const PERSONAL_COLOR = { fg: 'hsl(var(--color-purple))', bg: 'hsla(var(--color-purple),0.12)' };

// Full section, not a compact strip like Favorites/Recently Used - the user
// asked for these to be a first-class section they build up themselves, not
// just a shortcut ribbon. Private end to end: PersonalLink rows are scoped to
// owner_email server-side, so nothing here is visible to anyone else,
// regardless of role - not even in Manage or the command palette, which only
// ever touch the shared ExternalLink directory.
//
// Drag-to-reorder and folders (Aug 14, "add folders to personal links too")
// reuse the exact same LinksLayoutSection Company Links already uses, just
// pointed at item_type: "personal" - see that component's own docstring for
// how one layout document stays split cleanly between the two tabs.
function PersonalLinksSection({ layout, itemsById, actionCtx, mutate, immediateMutate, allLinks, onAdd, editable, onRequestEdit, view }) {
  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Lock size={14} style={{ color: PERSONAL_COLOR.fg }} />
        <h3 style={{ fontSize: 13, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.06em', color: PERSONAL_COLOR.fg, margin: 0 }}>
          Personal Links
        </h3>
        <span style={{ fontSize: 11, color: 'var(--muted)' }}>Only visible to you</span>
        <div style={{ flex: 1, height: 1, background: 'var(--line)' }} />
      </div>
      <LinksLayoutSection
        sourceType="personal" layout={layout} itemsById={itemsById} actionCtx={actionCtx}
        mutate={mutate} immediateMutate={immediateMutate} allLinks={allLinks} editable={editable}
        extraAddTile={{ label: 'Add Link', onClick: onAdd }} onRequestEdit={onRequestEdit} view={view}
      />
    </div>
  );
}

// Horizontal shortcut row (Favorites / Recently Used) - compact pill-tiles,
// distinct from the full card grid below so personal shortcuts read as a
// quick-launch strip rather than another section to scan top to bottom.
// `drag` / `scope` / `editable` / `stripRef` (Favorites only): the strip
// is a drag scope of the same engine the grid uses, so its round tiles
// lift, slide and settle exactly like the big ones - just no folding.
function PersonalStrip({ title, icon, links, onOpen, className, drag, scope, editable, stripRef }) {
  return (
    // minWidth 0: as a grid item (Favorites beside Recently Used) the
    // default min-width:auto would stop the cell shrinking and the row
    // would push the page wider instead of scrolling in place.
    <div className={className} style={{ minWidth: 0, ...(title ? { marginBottom: 22 } : null) }}>
      {title && <SectionHeader title={title} icon={icon} />}
      <div ref={stripRef} className={`scroll-tabs fav-strip${drag && editable ? ' jiggle' : ''}`} style={{ display: 'flex', gap: 10, overflowX: 'auto', padding: '2px 2px 20px' }}>
        {links.map(l => {
          // External links carry `categories` (array, Aug 14); Personal
          // Links still have the single `category` string.
          const { fg, bg } = colorFor(l.categories ? primaryCategory(l) : l.category);
          const key = l._uid || String(l.id);
          const gesture = drag ? drag.tileProps(scope, key, 'item', { draggable: editable, holdToEdit: !editable }) : {};
          const shift = drag ? drag.tileStyle(scope, key) : undefined;
          return (
            // Icon-only (Aug 15) - the name showed as a permanent label
            // before; now it's just the native `title` tooltip on hover,
            // same as every other icon-only control in this file, so the
            // strip stays a compact quick-launch row instead of widening
            // with every long app name.
            <button
              key={key} onClick={() => onOpen(l)} className="fav-tile" data-name={l.name}
              style={{
                position: 'relative', flexShrink: 0, width: 44, height: 44, display: 'flex', alignItems: 'center', justifyContent: 'center',
                borderRadius: '50%', border: '1px solid var(--wk-line2)', background: 'var(--card)', cursor: 'pointer',
                transition: 'border-color .12s, transform .12s',
                ...(shift || {}), '--jiggle-phase': jigglePhase(key),
              }}
              onMouseEnter={e => { e.currentTarget.style.borderColor = fg; }}
              onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--wk-line2)'; }}
              {...gesture}
            >
              <span className="fav-body">
                <LinkIcon url={l.url} iconKey={l.icon} size={30} iconSize={15} radius="50%" fg={fg} bg={bg} gradient={false} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ── App Launcher tiles (Aug 2026 redesign) ──────────────────────────────────
// Replaces the old description-cards with compact iPhone/Android-style app
// icons: icon + name only. Description/category/admin actions surface on
// hover (or an explicit tap on touch devices, since CSS :hover doesn't fire
// reliably there) instead of sitting on the tile permanently - see the
// .app-tile rules in style.css for the hover/tooltip mechanics themselves.
// One shared tile for Company Links, Personal Links, and any future
// dashboard/folder surface - `data-link-id` is there so a future
// drag-and-drop library or folder feature can hook in without a rewrite;
// .app-grid is a plain flex-wrap for the same reason (easy to wrap in a DnD
// context or split into folder sub-grids later, unlike a CSS Grid with fixed
// track counts).
function AppGrid({ children, jiggle, gridRef }) {
  return <div ref={gridRef} className={`app-grid${jiggle ? ' jiggle' : ''}`}>{children}</div>;
}

// A stable per-tile phase offset for the Customize-mode jiggle, so the grid
// wobbles organically rather than as one synchronized block - derived from
// the key, not Math.random, so it never changes between renders.
function jigglePhase(key) {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return `-${h % 400}ms`;
}

// `drag` / `dragStyle` / `dragging` / `foldTarget` come from useTileDrag via
// LinksLayoutSection (Sep 22): the pointer handlers and registration ref,
// the live slide-over transform while another tile is being dragged, the
// invisible-in-place state of the tile that IS being dragged, and the
// "opening up to receive" state when the dragged tile rests on this one.
function AppTile({
  link, color, canManage, canDelete, isFavorite, onToggleFavorite, onOpen, onEdit, onDelete,
  iconSize = 60, iconGradient = true, vaultLinked = false, sourceType,
  drag, dragStyle, dragging, foldTarget, phase, moveControls,
}) {
  const [showTip, setShowTip] = useState(false);
  const tipTimer = useRef(null);
  useEffect(() => () => clearTimeout(tipTimer.current), []);
  const toggleTip = (e) => {
    e.stopPropagation();
    setShowTip(s => {
      const next = !s;
      clearTimeout(tipTimer.current);
      if (next) tipTimer.current = setTimeout(() => setShowTip(false), 2500);
      return next;
    });
  };

  const description = link.description || '';
  const hasActions = !!((canManage && (onEdit || onDelete)) || moveControls);
  // Stable per-link id (not React's own, which isn't guaranteed unique
  // across a whole page) so aria-describedby can point at this tile's own
  // tooltip specifically - undefined (no attribute at all) when there's
  // nothing to describe, rather than pointing at an element that doesn't
  // exist.
  const tooltipId = description ? `app-tile-tip-${link.id}` : undefined;
  // Subtle source indicator (Aug 13) - Company and Personal Links now share
  // one launcher/folders, so at-a-glance it must still be obvious which is
  // which. Company Links get no badge (the implicit default, keeps the
  // common case visually quiet); Personal gets a small lock in the corner
  // ExternalLink's is_pinned always leaves empty (PersonalLink has no pin
  // concept, so the two badges never collide) plus a tooltip/title suffix -
  // "small badge" + "tooltip information" from the two suggested approaches,
  // deliberately not a third visual element that would bulk up the tile.
  const isPersonal = sourceType === 'personal';
  // Capped independent of however long the stored description actually is
  // (Aug 14 - a link added before the short-description autofill shipped,
  // or added while ANTHROPIC_API_KEY wasn't configured, can still carry its
  // original full scraped sentence) - an unbounded tooltip is what was
  // overlapping neighboring tiles and getting clipped by whatever ancestor
  // it happened to overflow into; a short, predictable box avoids both.
  const shortDescription = description.length > 90 ? `${description.slice(0, 90).trim()}…` : description;
  const tooltipText = description ? (isPersonal ? `${shortDescription} · Personal` : shortDescription) : undefined;
  const plainTitle = !description ? (isPersonal ? `${link.name} (Personal)` : link.name) : undefined;

  return (
    <div
      className={`app-tile${dragging ? ' app-tile-dragging' : ''}${foldTarget ? ' app-tile-fold-target' : ''}`}
      onClick={onOpen} data-link-id={link.id} data-item-type={sourceType || 'external'}
      role="button" tabIndex={0}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
      title={plainTitle}
      aria-describedby={tooltipId}
      style={{ ...(dragStyle || {}), '--jiggle-phase': phase }}
      {...(drag || {})}
    >
      <div className="app-tile-body">
        <div className="app-tile-icon-wrap">
          <LinkIcon url={link.url} iconKey={link.icon} size={iconSize} radius={Math.round(iconSize * 0.28)} fg={color.fg} bg={color.bg} gradient={iconGradient} />
          {link.is_pinned && <span className="app-tile-pin" title="Pinned"><Star size={9} fill="currentColor" /></span>}
          {!link.is_pinned && isPersonal && <span className="app-tile-pin app-tile-personal-badge" title="Personal Link - only visible to you"><Lock size={8} /></span>}
          {/* The bookmark lives in the top-left corner (Neil, Sep 22): it
              appears there on hover as the toggle, and stays there, filled,
              once the app is a favorite - one spot, one meaning. */}
          {onToggleFavorite && (
            <button
              type="button" className={`app-tile-fav${isFavorite ? ' on' : ''}`}
              title={isFavorite ? 'Remove from Favorites' : 'Add to Favorites'} aria-pressed={isFavorite}
              onClick={e => { e.stopPropagation(); onToggleFavorite(); }} onPointerDown={e => e.stopPropagation()}
            >
              <Bookmark size={12} fill={isFavorite ? 'currentColor' : 'none'} />
            </button>
          )}
          {vaultLinked && <span className="app-tile-key-badge" title="Copies its saved password when opened"><KeyRound size={9} /></span>}
          {hasActions && (
            <div className="app-tile-actions"
              // Only the buttons themselves claim a tap or a press; the
              // strip's gaps (always visible on touch, in the flow beside
              // the icon) still open the link or start a drag of the tile
              // underneath, so the middle of a tile is never a dead zone.
              onClick={e => { if (e.target.closest('button')) e.stopPropagation(); }}
              onPointerDown={e => { if (e.target.closest('button')) e.stopPropagation(); }}>
              {canManage && onEdit && <IconBtn onClick={onEdit} title="Edit link"><Pencil size={11} /></IconBtn>}
              {canManage && canDelete && onDelete && <IconBtn onClick={onDelete} title="Delete link" danger><Trash2 size={11} /></IconBtn>}
              {moveControls?.extra}
            </div>
          )}
          {description && (
            <>
              <div id={tooltipId} role="tooltip" className={`app-tile-tooltip${showTip ? ' show' : ''}`}>{tooltipText}</div>
              <button
                type="button" className="app-tile-info-btn" onClick={toggleTip} onPointerDown={e => e.stopPropagation()}
                title="Show description" aria-label={showTip ? 'Hide description' : 'Show description'}
                aria-expanded={showTip} aria-controls={tooltipId}
              >
                <Info size={10} />
              </button>
            </>
          )}
        </div>
        <span className="app-tile-name">{link.name}</span>
      </div>
    </div>
  );
}

function AddAppTile({ label, onClick, testId }) {
  return (
    <button type="button" className="app-tile app-tile-add" onClick={onClick} data-testid={testId}>
      <div className="app-tile-add-icon"><Plus size={22} /></div>
      <span className="app-tile-name">{label}</span>
    </button>
  );
}

// ── Personalization: My Layout (Aug 13) ─────────────────────────────────────
// Once a user customizes (reorders, favorites into a folder, etc.), Company
// Links switches from the admin category-grouped view to this - the user's
// own arrangement, backend-persisted (see useLinkLayout.js). Small, focused
// components rather than one giant one so drag-and-drop/folders stay
// separable pieces, per the "prepare for future enhancements" precedent this
// module has followed all session (data-link-id on tiles, plain flex grid).

// Folder picker for "move this item to a folder" - self-contained rather
// than pulled in from credvault's Dropdown, which is scoped to that module's
// own stylesheet. Portaled (AnchoredMenu): the tiles it sits on carry drag/
// jiggle transforms, which trapped the old in-place menu under neighbors.
function FolderPicker({ folders, currentFolderId, onMove, onCreateNew }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  return (
    <div ref={ref}>
      <IconBtn onClick={() => setOpen(o => !o)} title="Move to folder...">
        <FolderOpen size={11} />
      </IconBtn>
      {/* .folder-picker's centering transform/margin are for in-place use. */}
      <AnchoredMenu anchorRef={ref} open={open} onClose={() => setOpen(false)} className="folder-picker"
        style={{ transform: 'none', margin: 0, right: 'auto', bottom: 'auto' }}>
        {currentFolderId && (
          <button type="button" className="folder-picker-item" onClick={() => { onMove(null); setOpen(false); }}>
            Remove from folder
          </button>
        )}
        {folders.filter(f => f.id !== currentFolderId).map(f => (
          <button key={f.id} type="button" className="folder-picker-item" onClick={() => { onMove(f.id); setOpen(false); }}>
            {f.name}
          </button>
        ))}
        <button type="button" className="folder-picker-item folder-picker-new" onClick={() => { onCreateNew(); setOpen(false); }}>
          <FolderPlus size={12} /> New Folder...
        </button>
      </AnchoredMenu>
    </div>
  );
}

function FolderTile({ folder, memberLinks, onOpen, drag, dragStyle, dragging, foldTarget, phase }) {
  const preview = memberLinks.slice(0, 4);
  return (
    <div
      className={`app-tile app-tile-folder${dragging ? ' app-tile-dragging' : ''}${foldTarget ? ' app-tile-fold-target' : ''}`}
      onClick={onOpen} data-folder-id={folder.id}
      role="button" tabIndex={0}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
      title={folder.name}
      style={{ ...(dragStyle || {}), '--jiggle-phase': phase }}
      {...(drag || {})}
    >
      <div className="app-tile-body">
        <div className="app-tile-icon-wrap">
          <div className="app-folder-preview">
            {preview.length === 0
              ? <FolderOpen size={22} style={{ color: 'var(--muted)' }} />
              : preview.map(l => (
                <div key={l.id} className="app-folder-preview-cell">
                  <LinkIcon url={l.url} iconKey={l.icon} size={24} radius={6} fg="var(--muted)" bg="var(--mist)" gradient={false} />
                </div>
              ))}
          </div>
        </div>
        <span className="app-tile-name">{folder.name}</span>
      </div>
    </div>
  );
}

// The name a folder made by dropping one app onto another starts with: the
// category the two share, when they share one (a real one, not the import
// placeholder), otherwise "New Folder". The panel opens straight into rename
// either way, so it is only ever a starting point.
function autoFolderName(a, b) {
  const cat = (l) => (l ? (l.categories ? primaryCategory(l) : l.category) : '');
  const ca = cat(a), cb = cat(b);
  return (ca && ca === cb && ca !== IMPORT_PLACEHOLDER_CATEGORY) ? ca : 'New Folder';
}
const newFolderId = () => `f_${Math.random().toString(36).slice(2, 8)}`;

// An open folder - the phone's folder view (Sep 22): it grows out of its own
// tile over a blurred page, its title is renamable in place, and its apps
// are dragged with the same gesture as the main grid. Drag one past the
// panel's edge and the panel fades away under the pointer while the drag
// carries on over the main grid - see useTileDrag's eject path. Organizing
// inside a folder is always live (immediateMutate), never gated behind
// Customize - unchanged from Aug 14.
function FolderModal({
  folder, memberEntries, itemsById, actionCtx, editable, jiggle,
  onClose, onRename, onDeleteFolder, onMoveOut, allFolders, onCreateFolder,
  drag, scope, scopesRef, ejecting, startRenaming, originRect,
}) {
  const [nameDraft, setNameDraft] = useState(folder.name);
  const [renaming, setRenaming] = useState(!!startRenaming);
  const [closing, setClosing] = useState(false);
  const contentRef = useRef(null);
  const gridRef = useRef(null);
  const entryKey = (entry) => `${entry.item_type}:${entry.item_id}`;

  // This folder's grid is a drag scope of its own; the panel box is the
  // boundary a drag has to cross to eject back onto the main grid.
  useLayoutEffect(() => {
    scopesRef.current[scope] = {
      keys: memberEntries.map(entryKey), folderCount: 0,
      container: gridRef.current, bounds: contentRef.current, ejectTo: 'top',
    };
  });
  useEffect(() => () => { delete scopesRef.current[scope]; }, [scope, scopesRef]);

  const requestClose = () => {
    if (closing) return;
    setClosing(true);
    setTimeout(onClose, 200);
  };
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented && !drag.active && !renaming) requestClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
  const commitRename = () => {
    const trimmed = nameDraft.trim();
    if (trimmed && trimmed !== folder.name) onRename(trimmed);
    setRenaming(false);
  };
  // Where the panel grows from / shrinks back to: its own tile's center,
  // expressed as an offset from the viewport center the panel sits at.
  const fromX = originRect ? `${Math.round(originRect.left + originRect.width / 2 - window.innerWidth / 2)}px` : '0px';
  const fromY = originRect ? `${Math.round(originRect.top + originRect.height / 2 - window.innerHeight / 2)}px` : '0px';
  const draggingHere = drag.active && drag.ui?.scope === scope && !ejecting;

  return (
    <div
      className={`modal-overlay folder-overlay${closing ? ' closing' : ''}${ejecting ? ' ejecting' : ''}`}
      style={{ '--from-x': fromX, '--from-y': fromY }}
      // The tail of a drop that ended over the backdrop arrives as a click
      // here too - that must not close the folder the person just organized.
      onClick={() => { if (!drag.recentlyDropped()) requestClose(); }}
    >
      <div
        ref={contentRef} className="modal-content folder-panel nx-popup"
        onClick={e => e.stopPropagation()}
      >
        <div className="modal-header">
          {renaming ? (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flex: 1 }}>
              <input
                className="form-input" value={nameDraft} onChange={e => setNameDraft(e.target.value)} autoFocus
                onFocus={e => e.target.select()} maxLength={60} placeholder="Folder name"
                onKeyDown={e => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') setRenaming(false); }}
              />
              <button className="secondary-btn" onClick={commitRename}><Check size={14} /></button>
            </div>
          ) : editable ? (
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }} onClick={() => setRenaming(true)} title="Click to rename">
              {folder.name} <Pencil size={13} style={{ color: 'var(--muted)' }} />
            </h3>
          ) : (
            <h3>{folder.name}</h3>
          )}
          <button aria-label="Close" className="close-btn" onClick={requestClose}><X size={16} /></button>
        </div>
        {draggingHere && (
          <p style={{ margin: '10px 24px 0', fontSize: 12, color: 'var(--wk-brand-ink)', fontWeight: 600, textAlign: 'center' }}>
            Drag past the edge to move it back to the main screen
          </p>
        )}
        <div style={{ padding: '20px 24px' }}>
          {memberEntries.length === 0 ? (
            <p data-testid="folder-empty-hint" style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 13, padding: '20px 0' }}>
              {folder.item_type === 'personal'
                ? 'Empty - drag an app onto this folder\'s tile to add it here.'
                : 'Empty - drag an app onto this folder\'s tile, or use Move to Folder on an app.'}
            </p>
          ) : (
            <AppGrid gridRef={gridRef} jiggle={jiggle}>
              {memberEntries.map((entry) => {
                const key = entryKey(entry);
                const a = entryActions(entry, itemsById, actionCtx);
                if (!a) return null;
                return (
                  <AppTile
                    key={key} link={a.link} color={a.color} sourceType={a.sourceType} vaultLinked={a.vaultLinked}
                    canManage={a.canManage} canDelete={a.canDelete}
                    isFavorite={a.isFavorite} onToggleFavorite={a.onToggleFavorite}
                    onOpen={a.onOpen} onEdit={a.onEdit} onDelete={a.onDelete}
                    drag={drag.tileProps(scope, key, 'item', { draggable: editable })}
                    dragStyle={drag.tileStyle(scope, key)} dragging={drag.ui?.key === key}
                    phase={jigglePhase(key)}
                    // No "move to folder" picker icon on Personal Links (Aug
                    // 14) - matches the background grid's own gate.
                    moveControls={(editable && folder.item_type !== 'personal') ? {
                      extra: (
                        <FolderPicker
                          folders={allFolders} currentFolderId={folder.id}
                          onMove={(destId) => onMoveOut(entry, destId)}
                          onCreateNew={() => onCreateFolder(entry)}
                        />
                      ),
                    } : undefined}
                  />
                );
              })}
            </AppGrid>
          )}
        </div>
        <div className="modal-footer">
          {editable && (
            <button className="secondary-btn" style={{ color: 'hsl(var(--color-red))' }} onClick={onDeleteFolder}>
              <Trash2 size={14} /> Delete Folder
            </button>
          )}
          <button className="primary-btn" onClick={requestClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

// Orchestrates the customized Company Links grid once hasCustomOrder is
// true: folders first (their own position space), then loose top-level apps
// (their own position space) - both in one AppGrid so grid flow stays
// uniform. All mutations funnel through the parent's `mutate` (from
// useLinkLayout), which optimistically applies + auto-saves + rolls back on
// failure - this component never calls the API directly.
// itemsById: {external: Map<id,link>, personal: Map<id,link>} - pre-filtered
// by the parent (department/category/search/type-filter all collapse down
// to "is this id present in these maps or not"), so a Company or Personal
// Link that's currently filtered out simply can't be found here and quietly
// drops out of both the top-level grid and any folder it's placed in -
// no separate filtering logic needed inside this component. actionCtx
// carries the two link types' very different permission/handler sets (see
// entryActions) - a Company Link is admin-gated, a Personal Link is always
// fully owner-editable, and personalization (position/folder/favorite)
// never blurs that line.
// sourceType ('external' | 'personal') scopes every read/write in this
// component to just that tab's slice of the one shared layout document -
// Company Links and Personal Links each get their own instance (Aug 14,
// "add folders to personal links too"). extraAddTile is an optional extra
// tile rendered at the end, after every folder/item (Personal Links' "Add
// Link", which creates a brand-new PersonalLink row rather than organizing
// existing ones - Company Links has no equivalent since new Company Links
// are only ever added from Manage). Both tabs start with a "New Folder"
// tile (Neil, Oct 8) that makes an empty folder at the front of the folders
// and opens it for naming - see createEmptyFolder.
//
// Drag-and-drop (Sep 22) is the phone home-screen model, run by
// useTileDrag: tiles slide aside live, resting one on another folds them
// into a folder, and an app dragged out past an open folder's edge lands
// wherever it is dropped on this grid. In Customize mode every tile is
// draggable and the grid jiggles; in browse mode a long press on a tile
// enters Customize and lifts it in one motion (onRequestEdit). Folders and
// apps keep their separate position spaces - a folder only reorders among
// folders, an app only among apps - the same folders-first layout as before.
function LinksLayoutSection({ sourceType, layout, itemsById, actionCtx, mutate, immediateMutate, allLinks, extraAddTile, editable = false, view = 'tile', onRequestEdit }) {
  const [openFolderId, setOpenFolderId] = useState(null);
  const [ejectingFolderId, setEjectingFolderId] = useState(null);
  const [freshFolderId, setFreshFolderId] = useState(null); // just made by a fold - opens into rename
  const [folderOrigin, setFolderOrigin] = useState(null);   // the tile the open panel grew from
  const gridRef = useRef(null);
  const scopesRef = useRef({});
  const sameEntry = (a, b) => a && b && a.item_type === b.item_type && a.item_id === b.item_id;
  // Opaque drag keys: `folder:<id>` for folders, `<type>:<id>` for apps
  // (composite, since Company and Personal ids come from separate tables
  // and can collide).
  const keyOf = (e) => `${e.item_type}:${e.item_id}`;
  const folderKeyOf = (f) => `folder:${f.id}`;
  const parseKey = (key) => {
    if (key.startsWith('folder:')) return { folderId: key.slice(7) };
    const i = key.indexOf(':');
    return { entry: { item_type: key.slice(0, i), item_id: Number(key.slice(i + 1)) } };
  };

  const entryExists = useCallback((entry) => !!resolveEntryLink(itemsById, entry), [itemsById]);
  // Nothing saved yet for THIS tab (brand-new user, or one who's customized
  // the other tab but never touched this one) - render the same default
  // order makeSeededMutate would write on the first real mutation, so drag/
  // folder-drop targets exist to grab from the very first paint, not only
  // after some other action has already triggered a save. Once this tab has
  // any real data, its own items are used even if empty (e.g. every item
  // moved into folders leaves an empty top-level list on purpose).
  // An arranged tab also shows the links it has not placed yet (withUnplaced).
  const displayItems = useMemo(() => (hasCustomOrderFor(layout, sourceType)
    ? withUnplaced(layout.items, allLinks, sourceType) : defaultOrderItems(allLinks, sourceType)),
  [layout, allLinks, sourceType]);
  const topItems = useMemo(
    () => displayItems.filter(i => i.item_type === sourceType && i.folder_id === null && entryExists(i)).sort((a, b) => a.position - b.position),
    [displayItems, sourceType, entryExists]
  );
  const folders = useMemo(
    () => layout.folders.filter(f => (f.item_type || 'external') === sourceType).sort((a, b) => a.position - b.position),
    [layout.folders, sourceType]
  );
  const folderMembers = useCallback(
    (folderId) => layout.items.filter(i => i.item_type === sourceType && i.folder_id === folderId && entryExists(i)).sort((a, b) => a.position - b.position),
    [layout.items, sourceType, entryExists]
  );

  // What the drag controller needs to know about the main grid, refreshed
  // every render so a lift always measures the tiles that are on screen.
  useLayoutEffect(() => {
    scopesRef.current.top = {
      keys: [...folders.map(folderKeyOf), ...topItems.map(keyOf)],
      folderCount: folders.length, container: gridRef.current,
    };
  });

  // ── Layout mutators ─────────────────────────────────────────────────
  // Folder-membership mutators all take an explicit mutateFn (defaulting to
  // the dirty-tracked `mutate`) rather than closing over it directly, so
  // the SAME logic can drive both the main-grid drag (gated behind
  // Customize, via `mutate`) and FolderModal's always-live internal
  // organizing (via `immediateMutate`).
  const applyTopOrder = (orderKeys, mutateFn = mutate) => mutateFn(prev => {
    const folderRank = new Map(), itemRank = new Map();
    for (const k of orderKeys) {
      const p = parseKey(k);
      if (p.folderId) folderRank.set(p.folderId, folderRank.size); else itemRank.set(keyOf(p.entry), itemRank.size);
    }
    return {
      ...prev,
      folders: prev.folders.map(f => folderRank.has(f.id) ? { ...f, position: folderRank.get(f.id) } : f),
      items: prev.items.map(i => (i.folder_id === null && itemRank.has(keyOf(i))) ? { ...i, position: itemRank.get(keyOf(i)) } : i),
    };
  });
  const reorderWithinFolder = (folderId, orderedEntries, mutateFn = mutate) => mutateFn(prev => {
    const rank = new Map(orderedEntries.map((e, i) => [keyOf(e), i]));
    return {
      ...prev,
      items: prev.items.map(i => (i.folder_id === folderId && rank.has(keyOf(i))) ? { ...i, position: rank.get(keyOf(i)) } : i),
    };
  });
  // A folder left with nothing in it disappears, the way a phone folder
  // does - only on the drag paths; the picker's "Remove from folder" keeps
  // its explicit Delete Folder step.
  const pruneEmptyFolder = (state, folderId) => {
    if (!folderId || state.items.some(i => i.folder_id === folderId)) return state;
    return { ...state, folders: state.folders.filter(f => f.id !== folderId) };
  };
  const moveToFolder = (entry, folderId, mutateFn = mutate, pruneFrom = null) => mutateFn(prev => {
    const dest = prev.items.filter(i => i.folder_id === folderId && !sameEntry(i, entry));
    const nextPos = dest.length ? Math.max(...dest.map(i => i.position)) + 1 : 0;
    const next = { ...prev, items: prev.items.map(i => sameEntry(i, entry) ? { ...i, folder_id: folderId, position: nextPos } : i) };
    return pruneEmptyFolder(next, pruneFrom);
  });
  // An app dragged out of a folder and dropped on the main grid: back to
  // top level, at exactly the slot it was dropped in.
  const ejectToTop = (entry, orderKeys, mutateFn, fromFolderId) => mutateFn(prev => {
    const itemRank = new Map(orderKeys.filter(k => !k.startsWith('folder:')).map((k, i) => [k, i]));
    const next = {
      ...prev,
      items: prev.items.map(i => {
        const k = keyOf(i);
        if (sameEntry(i, entry)) return { ...i, folder_id: null, position: itemRank.get(k) ?? 0 };
        return (i.folder_id === null && itemRank.has(k)) ? { ...i, position: itemRank.get(k) } : i;
      }),
    };
    return pruneEmptyFolder(next, fromFolderId);
  });
  const foldersOfType = (allFolders) => allFolders.filter(f => (f.item_type || 'external') === sourceType);
  // Drop one app onto another: a new folder holding both (target first, the
  // dropped one after it - the phone's order), opened for naming once the
  // fold animation has landed.
  const createFolderWithPair = (dragged, target, mutateFn = mutate, pruneFrom = null) => {
    const id = newFolderId();
    const name = autoFolderName(resolveEntryLink(itemsById, dragged), resolveEntryLink(itemsById, target));
    mutateFn(prev => {
      const own = foldersOfType(prev.folders);
      const position = own.length ? Math.max(...own.map(f => f.position)) + 1 : 0;
      const next = {
        ...prev,
        folders: [...prev.folders, { id, name, position, item_type: sourceType }],
        items: prev.items.map(i => sameEntry(i, target) ? { ...i, folder_id: id, position: 0 }
          : sameEntry(i, dragged) ? { ...i, folder_id: id, position: 1 } : i),
      };
      return pruneEmptyFolder(next, pruneFrom);
    });
    setTimeout(() => { setFreshFolderId(id); showFolder(id); }, 320);
  };
  const createFolderWithItem = (entry, mutateFn = mutate) => {
    const id = newFolderId();
    mutateFn(prev => {
      const own = foldersOfType(prev.folders);
      const position = own.length ? Math.max(...own.map(f => f.position)) + 1 : 0;
      return {
        ...prev,
        folders: [...prev.folders, { id, name: 'New Folder', position, item_type: sourceType }],
        items: prev.items.map(i => sameEntry(i, entry) ? { ...i, folder_id: id, position: 0 } : i),
      };
    });
    setTimeout(() => { setFreshFolderId(id); showFolder(id); }, 0);
  };
  // The New Folder tile (Neil, Oct 8): an empty folder at the FRONT of the
  // folders, opened straight into rename. It is a Customize edit like any
  // other arrangement change (Save / Done decide its fate), so from browse
  // mode the click enters Customize first. An empty folder is kept as long
  // as the person keeps it - nothing here, in the layout hook or in the
  // backend drops a folder for having no items; only dragging the LAST app
  // out of a folder removes it (pruneEmptyFolder - the phone's rule).
  const createEmptyFolder = () => {
    const id = newFolderId();
    if (!editable) onRequestEdit?.();
    mutate(prev => ({
      ...prev,
      folders: [
        ...prev.folders.map(f => ((f.item_type || 'external') === sourceType ? { ...f, position: f.position + 1 } : f)),
        { id, name: 'New Folder', position: 0, item_type: sourceType },
      ],
    }));
    setTimeout(() => { setFreshFolderId(id); showFolder(id); }, 0);
  };
  const renameFolder = (folderId, name, mutateFn = mutate) => mutateFn(prev => ({ ...prev, folders: prev.folders.map(f => f.id === folderId ? { ...f, name } : f) }));
  const deleteFolder = (folderId, mutateFn = mutate) => mutateFn(prev => {
    const topPositions = prev.items.filter(i => i.folder_id === null).map(i => i.position);
    let nextPos = topPositions.length ? Math.max(...topPositions) + 1 : 0;
    return {
      ...prev,
      folders: prev.folders.filter(f => f.id !== folderId),
      items: prev.items.map(i => i.folder_id === folderId ? { ...i, folder_id: null, position: nextPos++ } : i),
    };
  });

  // Open a folder's panel, remembering which tile it grows out of.
  const showFolder = (id) => {
    const el = gridRef.current?.querySelector(`[data-folder-id="${CSS.escape(id)}"]`);
    setFolderOrigin(el ? el.getBoundingClientRect() : null);
    setOpenFolderId(id);
  };
  const closeFolder = () => { setOpenFolderId(null); setFreshFolderId(null); setEjectingFolderId(null); };

  // ── The gesture ──────────────────────────────────────────────────────
  // Every commit goes through commitWithFlip so the tiles that stay glide
  // to their new places instead of jumping.
  const drag = useTileDrag({
    editable, onRequestEdit, scopesRef,
    onReorder: (scope, order) => {
      if (scope === 'top') {
        drag.commitWithFlip('top', () => applyTopOrder(order, mutate));
      } else {
        const folderId = scope.slice(7);
        // Live in browse mode, part of the draft while Customizing - see
        // folderCommit below.
        drag.commitWithFlip(scope, () => reorderWithinFolder(folderId, order.map(k => parseKey(k).entry), editable ? mutate : immediateMutate));
      }
    },
    onFold: (scope, dragKey, targetKey, fromFolderScope) => {
      const dragged = parseKey(dragKey).entry;
      const target = parseKey(targetKey);
      const fromFolderId = fromFolderScope ? fromFolderScope.slice(7) : null;
      // Folding straight off the main grid is a Customize edit (saved with
      // the rest); folding an app that was just pulled out of a folder is
      // live unless Customize is on, same as the folder's own organizing.
      const commit = fromFolderId ? (editable ? mutate : immediateMutate) : mutate;
      drag.commitWithFlip('top', () => {
        if (target.folderId) moveToFolder(dragged, target.folderId, commit, fromFolderId);
        else createFolderWithPair(dragged, target.entry, commit, fromFolderId);
      });
      if (fromFolderId) closeFolder();
    },
    onEjectStart: (scope) => setEjectingFolderId(scope.slice(7)),
    onEject: (fromScope, key, _toScope, order) => {
      const commit = editable ? mutate : immediateMutate;
      drag.commitWithFlip('top', () => ejectToTop(parseKey(key).entry, order, commit, fromScope.slice(7)));
      closeFolder();
    },
    onEjectCancel: () => setEjectingFolderId(null),
  });

  const openFolder = folders.find(f => f.id === openFolderId) || null;
  // Always fully interactive regardless of the outer Customize mode (Aug
  // 14) - organizing an already-open folder is lightweight and expected to
  // just work, same posture as favoriting, so in browse mode every mutator
  // here saves right away (`immediateMutate`). While Customize is on, the
  // folder's changes join the draft instead (`mutate`, Save / Done decide) -
  // the same rule the eject and fold paths below already follow. Saving
  // live mid-Customize wrote the WHOLE unsaved draft to the server and, from
  // Home, reloaded the views and closed the panel under the person - which
  // is what renaming a folder made by the New Folder tile ran into (Oct 8).
  const folderCommit = editable ? mutate : immediateMutate;
  const folderPanel = openFolder && (
    <FolderModal
      folder={openFolder}
      memberEntries={folderMembers(openFolder.id)}
      itemsById={itemsById}
      actionCtx={actionCtx}
      editable={true} jiggle={editable && view !== 'list'}
      onClose={closeFolder}
      onRename={(name) => renameFolder(openFolder.id, name, folderCommit)}
      onDeleteFolder={async () => {
        if (!(await dialog.confirm(`Delete "${openFolder.name}"? Apps inside will move back to the main view.`, { title: 'Delete Folder', confirmText: 'Delete', danger: true }))) return;
        deleteFolder(openFolder.id, folderCommit);
        closeFolder();
      }}
      onMoveOut={(entry, destId) => moveToFolder(entry, destId, folderCommit)}
      allFolders={folders}
      onCreateFolder={(entry) => createFolderWithItem(entry, folderCommit)}
      drag={drag} scope={`folder:${openFolder.id}`} scopesRef={scopesRef}
      ejecting={ejectingFolderId === openFolder.id}
      startRenaming={freshFolderId === openFolder.id}
      originRect={folderOrigin}
    />
  );

  // List view (Aug 14) - read-only rows instead of the drag-and-drop icon
  // grid; Customize forces tile view (see the `editing` effect in the
  // parent), so this branch never needs to carry drag handlers at all.
  if (view === 'list') {
    return (
      <>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <LinksListRow icon={<Plus size={17} style={{ color: 'var(--muted)', flexShrink: 0 }} />}
            name="New Folder" onOpen={createEmptyFolder} />
          {folders.map((f) => {
            const members = folderMembers(f.id).map(e => resolveEntryLink(itemsById, e)).filter(Boolean);
            return (
              <LinksListRow key={f.id} isFolder
                icon={<FolderOpen size={17} style={{ color: 'var(--muted)', flexShrink: 0 }} />}
                name={f.name} sub={members.length > 0 ? `${members.length} apps` : 'Empty'}
                onOpen={() => showFolder(f.id)} />
            );
          })}
          {topItems.map((entry) => {
            const a = entryActions(entry, itemsById, actionCtx);
            if (!a) return null;
            return (
              <LinksListRow key={keyOf(entry)}
                icon={<LinkIcon url={a.link.url} iconKey={a.link.icon} size={26} iconSize={13} radius={7} fg={a.color.fg} bg={a.color.bg} gradient={false} />}
                name={a.link.name} sub={listCategory(a.link)} onOpen={a.onOpen} />
            );
          })}
          {extraAddTile && (
            <LinksListRow icon={<Plus size={17} style={{ color: 'var(--muted)', flexShrink: 0 }} />}
              name={extraAddTile.label} onOpen={extraAddTile.onClick} />
          )}
        </div>
        {folderPanel}
      </>
    );
  }

  const tileGesture = { draggable: editable, holdToEdit: !editable && !!onRequestEdit };
  const isFoldTarget = (key) => drag.ui?.scope === 'top' && drag.ui?.foldKey === key;

  return (
    <>
      <AppGrid gridRef={gridRef} jiggle={editable}>
        {/* First in the grid, before folders and apps (Neil, Oct 8). Not a
            drag slot: the engine only measures registered tiles, so the
            carried icon over this tile is "over nothing". */}
        <AddAppTile label="New Folder" onClick={createEmptyFolder} testId="new-folder-tile" />
        {folders.map((f) => {
          const key = folderKeyOf(f);
          return (
            <FolderTile
              key={f.id} folder={f}
              memberLinks={folderMembers(f.id).map(e => resolveEntryLink(itemsById, e)).filter(Boolean)}
              onOpen={() => showFolder(f.id)}
              drag={drag.tileProps('top', key, 'folder', tileGesture)}
              dragStyle={drag.tileStyle('top', key)} dragging={drag.ui?.key === key}
              foldTarget={isFoldTarget(key)} phase={jigglePhase(key)}
            />
          );
        })}
        {topItems.map((entry) => {
          const key = keyOf(entry);
          const a = entryActions(entry, itemsById, actionCtx);
          if (!a) return null;
          return (
            <AppTile
              key={key} link={a.link} color={a.color} sourceType={a.sourceType} vaultLinked={a.vaultLinked}
              canManage={a.canManage} canDelete={a.canDelete}
              isFavorite={a.isFavorite} onToggleFavorite={a.onToggleFavorite}
              onOpen={a.onOpen} onEdit={a.onEdit} onDelete={a.onDelete}
              drag={drag.tileProps('top', key, 'item', tileGesture)}
              dragStyle={drag.tileStyle('top', key)} dragging={drag.ui?.key === key}
              foldTarget={isFoldTarget(key)} phase={jigglePhase(key)}
              // No "move to folder" picker icon on Personal Links (Aug 14) -
              // folders work by dragging one tile onto another; the picker
              // stays on Company Links as the keyboard-reachable path.
              moveControls={(editable && sourceType !== 'personal') ? {
                extra: (
                  <FolderPicker
                    folders={folders} currentFolderId={null}
                    onMove={(destId) => moveToFolder(entry, destId)}
                    onCreateNew={() => createFolderWithItem(entry)}
                  />
                ),
              } : undefined}
            />
          );
        })}
        {extraAddTile && <AddAppTile label={extraAddTile.label} onClick={extraAddTile.onClick} />}
      </AppGrid>
      {folderPanel}
    </>
  );
}

// One row in the view "…" menu - mirrors CustomDashboard.jsx's inline menu
// button markup exactly, pulled out here since Links only has one menu
// (no publish/department sections) rather than CustomDashboard's grouped list.
function ViewMenuItem({ icon: Icon, label, onClick, danger }) {
  return (
    <button onClick={onClick}
      style={{ display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: '8px 10px', border: 'none', background: 'none', borderRadius: 7, cursor: 'pointer', fontSize: 13, textAlign: 'left', fontFamily: 'var(--wk-font)', color: danger ? 'hsl(var(--color-red))' : 'var(--ink)' }}
      onMouseEnter={e => e.currentTarget.style.background = 'var(--mist)'} onMouseLeave={e => e.currentTarget.style.background = 'none'}>
      <Icon size={14} /> {label}
    </button>
  );
}

// Small, reliable name dialog for saving/renaming/creating a view - mirrors
// CustomDashboard.jsx's own NameModal (replaces window.prompt, which
// wouldn't let the user type / was silently blocked in this app before).
// Auto-focuses; Enter submits, Esc cancels.
function NameModal({ title, label = 'View name', initial = '', cta = 'Save', onSubmit, onClose }) {
  const [v, setV] = useState(initial);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!v.trim() || busy) return;
    setBusy(true);
    try { await onSubmit(v.trim()); onClose(); } catch { setBusy(false); }
  };
  const dirty = v.trim() !== (initial || '').trim();
  const guard = useUnsavedGuard(dirty, onClose, v.trim() ? submit : undefined);
  return (
    <div onClick={e => { if (e.target === e.currentTarget) guard.requestClose(); }}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1450, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div className="nx-popup" style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, boxShadow: '0 24px 70px rgba(17,24,39,0.30)', fontFamily: 'var(--wk-font)' }}>
        <div style={{ padding: '15px 20px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, flex: 1 }}>{title}</h3>
          <button data-nx-asks="" aria-label="Close" onClick={guard.requestClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex' }}><X size={18} /></button>
        </div>
        <div style={{ padding: 18 }}>
          <label style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)', display: 'block', marginBottom: 6 }}>{label}</label>
          <input autoFocus value={v} onChange={e => setV(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') guard.requestClose(); }}
            className="form-input" style={{ width: '100%' }} placeholder="e.g. Finance apps" />
          <div style={{ display: 'flex', gap: 8, marginTop: 18, justifyContent: 'flex-end' }}>
            <button className="secondary-btn" onClick={onClose}>Cancel</button>
            <button className="primary-btn" onClick={submit} disabled={!v.trim() || busy}>{busy ? 'Saving…' : cta}</button>
          </div>
        </div>
      </div>
      {guard.confirming && (
        <UnsavedChangesPrompt onKeepEditing={guard.keepEditing} onDiscard={onClose} onSave={v.trim() ? guard.saveAndClose : undefined} saving={busy} />
      )}
    </div>
  );
}

function IconBtn({ children, onClick, title, danger, disabled, size = 24 }) {
  return (
    <button
      onClick={onClick} title={title} aria-label={title} disabled={disabled}
      style={{
        width: size, height: size, borderRadius: size > 28 ? 10 : 6, border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        background: 'var(--card)', boxShadow: '0 1px 4px rgba(0,0,0,.15)', cursor: disabled ? 'default' : 'pointer',
        color: danger ? 'hsl(var(--color-red))' : 'var(--muted)', opacity: disabled ? 0.35 : 1,
      }}
    >
      {children}
    </button>
  );
}

// Checkbox multi-select for Category/Department in Add/Edit Link (Aug 14,
// "add multiple checkbox option in departments and category") - a closed
// button showing what's picked (or a placeholder), opens a checklist panel
// on click, closes on an outside click. `allowCustom` adds a small text
// input at the bottom so Category (always free text - CLAUDE.md: "so a
// one-off category isn't blocked") can still introduce a brand-new value
// beyond the curated taxonomy list, the same way its old free-text+datalist
// input could; Department stays picker-only (no free text), matching how
// it worked before this was a checkbox list.
function CheckboxMultiSelect({ options, selected, onChange, placeholder, allowCustom, customPlaceholder, labelFor }) {
  const [open, setOpen] = useState(false);
  const [customValue, setCustomValue] = useState('');
  const ref = useRef(null);
  // The panel matches the button's width, measured when it opens.
  const [panelWidth, setPanelWidth] = useState();

  const toggle = (opt) => onChange(selected.includes(opt) ? selected.filter(s => s !== opt) : [...selected, opt]);
  const addCustom = () => {
    const v = customValue.trim();
    if (v && !selected.includes(v)) onChange([...selected, v]);
    setCustomValue('');
  };
  // labelFor lets the underlying value be an opaque id (e.g. a company's
  // HrEntity.id) while what's shown/sorted is its human name - options and
  // selected still operate on the id, unchanged for every existing caller
  // (categories/departments) that doesn't pass it.
  const labelOf = labelFor || (v => v);
  // Union with `selected` so a value picked earlier (e.g. a custom one
  // typed in, or a department that's since been removed from the curated
  // taxonomy) still shows up checked rather than silently disappearing.
  const allOptions = [...new Set([...options, ...selected])].sort((a, b) => labelOf(a).localeCompare(labelOf(b)));

  return (
    <div>
      <button ref={ref} type="button" className="form-select" onClick={(e) => { setPanelWidth(e.currentTarget.offsetWidth); setOpen(o => !o); }} aria-expanded={open}
        style={{ width: '100%', textAlign: 'left', display: 'flex', alignItems: 'center', cursor: 'pointer' }}>
        <span style={{ color: selected.length ? 'var(--ink)' : 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {selected.length ? selected.map(labelOf).join(', ') : placeholder}
        </span>
      </button>
      {/* Portaled so the Add/Edit Link modal's scrolling body can't clip it. */}
      <AnchoredMenu anchorRef={ref} open={open} onClose={() => setOpen(false)} role="dialog"
        style={{ width: panelWidth, background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 10, boxShadow: '0 12px 30px rgba(0,0,0,.18)', maxHeight: 220, padding: 6 }}>
        {allOptions.length === 0 && (
          <p style={{ fontSize: 12, color: 'var(--muted)', padding: '6px 8px', margin: 0 }}>Nothing added yet.</p>
        )}
        {allOptions.map(opt => (
          <label key={opt}
            style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 13 }}
            onMouseEnter={e => e.currentTarget.style.background = 'var(--mist)'} onMouseLeave={e => e.currentTarget.style.background = 'none'}>
            <input type="checkbox" checked={selected.includes(opt)} onChange={() => toggle(opt)} />
            {labelOf(opt)}
          </label>
        ))}
        {allowCustom && (
          <div style={{ display: 'flex', gap: 6, padding: '6px 8px 2px', borderTop: allOptions.length > 0 ? '1px solid var(--line)' : 'none', marginTop: allOptions.length > 0 ? 4 : 0 }}>
            <input className="form-input" style={{ padding: '5px 8px', fontSize: 13 }} value={customValue}
              onChange={e => setCustomValue(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } }}
              placeholder={customPlaceholder || 'Add new...'} />
            <button type="button" className="secondary-btn" style={{ padding: '5px 10px', fontSize: 13 }} onClick={addCustom}>Add</button>
          </div>
        )}
      </AnchoredMenu>
    </div>
  );
}

function LinkModal({ modal, setModal, save, saving, departments, categories, companies, existingLinks }) {
  const { mode, form } = modal;
  const setForm = (patch) => setModal(m => ({ ...m, form: { ...m.form, ...patch } }));

  // Live duplicate warning as the admin types/pastes a URL - save() below
  // re-checks this at submit time too (the source of truth), this is just
  // faster feedback than waiting for the Save click to bounce.
  const duplicate = useMemo(() => {
    if (!form.url.trim()) return null;
    return existingLinks.find(l => l.id !== modal.id && normalizeUrl(l.url) === normalizeUrl(form.url)) || null;
  }, [form.url, existingLinks, modal.id]);
  const initialFormRef = useRef(form);
  const dirty = JSON.stringify(form) !== JSON.stringify(initialFormRef.current);
  const closeModal = () => setModal(null);
  const guard = useUnsavedGuard(dirty, closeModal, duplicate ? undefined : save);

  // Auto-fill description from the site's own <meta name="description"> once
  // the admin tabs out of the URL field, so Add Link doesn't require copying
  // a blurb by hand for every link. Only ever overwrites a description this
  // same auto-fill put there (autoFilledDescRef tracks that value) or an
  // empty one - never something the admin actually typed. Best-effort and
  // silent: a site with no meta description, or the fetch failing outright,
  // just leaves the field as it was.
  const [fetchingPreview, setFetchingPreview] = useState(false);
  const autoFilledDescRef = useRef('');
  const fetchPreview = async () => {
    const raw = form.url.trim();
    if (!raw || (form.description && form.description !== autoFilledDescRef.current)) return;
    const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    setFetchingPreview(true);
    try {
      const preview = await api.previewExternalLink(url);
      if (preview?.description) {
        autoFilledDescRef.current = preview.description;
        setForm({ description: preview.description });
      }
    } catch {
      /* best-effort prefill - the field just stays as it was */
    } finally {
      setFetchingPreview(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={() => !saving && guard.requestClose()}>
      <div className="modal-content nx-popup" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h3>{mode === 'add' ? 'Add Link' : 'Edit Link'}</h3>
          <button data-nx-asks="" aria-label="Close" className="close-btn" onClick={guard.requestClose}><X size={16} /></button>
        </div>
        <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="form-group">
            <label>Name</label>
            <input className="form-input" value={form.name} onChange={e => setForm({ name: e.target.value })} placeholder="e.g. Sage Intacct" autoFocus />
          </div>
          <div className="form-group">
            <label>URL</label>
            <input className="form-input" value={form.url} onChange={e => setForm({ url: e.target.value })} onBlur={fetchPreview} placeholder="https://..." />
            {duplicate && (
              <p style={{ fontSize: 12, color: 'hsl(var(--color-red))', margin: '5px 0 0', display: 'flex', alignItems: 'flex-start', gap: 5 }}>
                <AlertTriangle size={12} style={{ flexShrink: 0, marginTop: 1 }} />
                Already added as "{duplicate.name}"{duplicate.departments?.length ? ` (${duplicate.departments.join(', ')})` : ''} - pick a different link, or edit that one instead.
              </p>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <div className="form-group">
              <label>Category <span style={{ fontWeight: 500, color: 'var(--muted)', textTransform: 'none' }}>(pick one or more)</span></label>
              <CheckboxMultiSelect
                options={categories} selected={form.categories} onChange={v => setForm({ categories: v })}
                placeholder="Pick categories..." allowCustom customPlaceholder="Add a new category..."
              />
            </div>
            <div className="form-group">
              <label>Department <span style={{ fontWeight: 500, color: 'var(--muted)', textTransform: 'none' }}>(blank = all)</span></label>
              <CheckboxMultiSelect
                options={departments} selected={form.departments} onChange={v => setForm({ departments: v })}
                placeholder="All Departments"
              />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <div className="form-group">
              <label>Company <span style={{ fontWeight: 500, color: 'var(--muted)', textTransform: 'none' }}>(blank = all)</span></label>
              <CheckboxMultiSelect
                options={companies.map(c => c.id)} selected={form.companies} onChange={v => setForm({ companies: v })}
                placeholder="All Companies" labelFor={id => companies.find(c => c.id === id)?.name || id}
              />
            </div>
            {/* Classifies the app for the IT desk: a ticket raised against it
                copies this at intake and is triaged by it. Set here because
                this is the one screen where an app is added, so a new app is
                classified once, by the person adding it. */}
            <div className="form-group">
              <label>Service Area <span style={{ fontWeight: 500, color: 'var(--muted)', textTransform: 'none' }}>(for IT tickets)</span></label>
              <select className="form-select" value={form.service_area || ''} onChange={e => setForm({ service_area: e.target.value })}>
                <option value="">General (unclassified)</option>
                {SERVICE_AREAS.map(a => <option key={a.key} value={a.key}>{a.label}</option>)}
              </select>
            </div>
          </div>
          <div className="form-group">
            <label>
              Description
              {fetchingPreview && <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--muted)', marginLeft: 8 }}>Fetching from site...</span>}
            </label>
            <textarea className="form-input" rows={2} value={form.description}
              onChange={e => setForm({ description: e.target.value })} placeholder="What is this for, in one line - or leave blank, we'll try to pull it from the site" />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 500, color: 'var(--ink)', cursor: 'pointer' }}>
            <input type="checkbox" checked={form.is_pinned} onChange={e => setForm({ is_pinned: e.target.checked })} />
            Pin to top (featured for everyone)
          </label>
        </div>
        <p style={{ textAlign: 'center', fontSize: 13, fontWeight: 700, color: 'var(--muted)', margin: '4px 0 18px' }}>
          Icon Auto Fetched From AI
        </p>
        <div className="modal-footer">
          <button className="secondary-btn" onClick={() => setModal(null)} disabled={saving}>Cancel</button>
          <button className="primary-btn" onClick={save} disabled={saving || !!duplicate}>{saving ? 'Saving...' : mode === 'add' ? 'Add Link' : 'Save Changes'}</button>
        </div>
      </div>
      {guard.confirming && (
        <UnsavedChangesPrompt onKeepEditing={guard.keepEditing} onDiscard={closeModal} onSave={duplicate ? undefined : guard.saveAndClose} saving={saving} />
      )}
    </div>
  );
}

// URLs shared by more than one row - a placeholder marker or an admin paste
// mistake (e.g. two apps pointed at the same portal by copy/paste error) are
// both "needs attention", not just the ones the seed data happened to flag.
function attentionFor(links) {
  const urlCounts = new Map();
  links.forEach(l => urlCounts.set(l.url, (urlCounts.get(l.url) || 0) + 1));
  const items = [];
  links.forEach(l => {
    if (l.url.includes('TBD.greensglobal.com')) items.push({ link: l, reason: 'Placeholder URL - needs the real link' });
    else if (urlCounts.get(l.url) > 1) items.push({ link: l, reason: `URL shared with ${urlCounts.get(l.url) - 1} other link${urlCounts.get(l.url) > 2 ? 's' : ''}` });
  });
  return items;
}

// Admin hub for the directory: All Links (grouped by category, drag to
// reorder, search, edit/delete) and Needs Attention (placeholder/duplicate
// URLs + departments with nothing in them yet) - plus Add Link and batch
// Import. Not scoped by the tile grid's department/category filter, so
// managing 30+ links doesn't mean hunting through sections first.
function ManageModal({
  links, onClose, onAdd, onAddForDept, onEdit, onDelete, canDelete, onReorder, onImported, companyName,
  onRefreshDescription, onRefreshAllDescriptions,
  taxonomy, onAddTaxonomy, onRenameTaxonomy, onDeleteTaxonomy, departmentNames, categoryNames, onBulkUpdate, onBulkDelete,
  requests = [], onAddFromRequest, onDeclineRequest, onCheck,
}) {
  const isMobile = useIsMobile();
  const [q, setQ] = useState('');
  const [tab, setTab] = useState('all');
  // Usage (11/08/2026): sort each category by how often it was opened; the
  // drag order comes back when the sort is off. Check Now: one link's
  // reachability, at once.
  const [byOpened, setByOpened] = useState(false);
  const [checkingId, setCheckingId] = useState(null);
  const doCheck = async (link) => {
    setCheckingId(link.id);
    try { await onCheck?.(link); } finally { setCheckingId(null); }
  };
  const [showImport, setShowImport] = useState(false);
  const [dragId, setDragId] = useState(null);
  const [dropCategory, setDropCategory] = useState(null);
  const [deptPick, setDeptPick] = useState('');
  const [refreshingId, setRefreshingId] = useState(null); // per-row spinner
  const [refreshingAll, setRefreshingAll] = useState(false);
  // Bulk category/department reassignment (Aug 14) - a plain Set of ids
  // checked in the All Links list; cleared on tab/search change so a
  // selection never silently applies to a different filtered view than the
  // one it was made against.
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [bulkCategories, setBulkCategories] = useState([]);
  const [bulkDepartments, setBulkDepartments] = useState([]);
  const [bulkApplying, setBulkApplying] = useState(false);
  const toggleSelected = (id) => setSelectedIds(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const clearSelection = () => { setSelectedIds(new Set()); setBulkCategories([]); setBulkDepartments([]); };
  const applyBulk = async () => {
    setBulkApplying(true);
    try { await onBulkUpdate([...selectedIds], { categories: bulkCategories, departments: bulkDepartments }); clearSelection(); }
    finally { setBulkApplying(false); }
  };
  const applyBulkDelete = async () => {
    setBulkApplying(true);
    try { const proceeded = await onBulkDelete([...selectedIds]); if (proceeded) clearSelection(); }
    finally { setBulkApplying(false); }
  };
  // A selection made against one search/tab shouldn't silently carry over
  // and apply to a completely different filtered set.
  useEffect(() => { clearSelection(); }, [q, tab]); // eslint-disable-line react-hooks/exhaustive-deps

  const doRefreshOne = async (link) => {
    setRefreshingId(link.id);
    try { await onRefreshDescription(link); } finally { setRefreshingId(null); }
  };
  const doRefreshAll = async () => {
    if (!(await dialog.confirm('Re-fetch and shorten the description for every Company Link? This overwrites current descriptions.', { title: 'Refresh All Descriptions', confirmText: 'Refresh All' }))) return;
    setRefreshingAll(true);
    try { await onRefreshAllDescriptions(); } finally { setRefreshingAll(false); }
  };

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle
      ? links.filter(l => [l.name, l.description, ...(l.categories || []), ...(l.departments || [])].some(v => (v || '').toLowerCase().includes(needle)))
      : links;
  }, [links, q]);

  // A link with several categories (Aug 14) appears in EACH of its
  // category's groups here, not just its first - Manage is where an admin
  // goes to find "everything filed under Banking," and a link missing from
  // that list because it's ALSO filed under something else would be a real
  // gap, not a simplification.
  const grouped = useMemo(() => {
    const map = new Map();
    rows.forEach(l => {
      const cats = l.categories && l.categories.length ? l.categories : ['Other'];
      cats.forEach(k => { if (!map.has(k)) map.set(k, []); map.get(k).push(l); });
    });
    for (const arr of map.values()) arr.sort((a, b) => (byOpened ? ((b.clicks || 0) - (a.clicks || 0)) : (a.sort_order - b.sort_order)) || a.name.localeCompare(b.name));
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [rows, byOpened]);

  const attention = useMemo(() => attentionFor(links), [links]);
  const emptyDepartments = useMemo(() => departmentNames.filter(d => !links.some(l => (l.departments || []).includes(d))), [links, departmentNames]);
  useEffect(() => {
    if (!emptyDepartments.includes(deptPick)) setDeptPick(emptyDepartments[0] || '');
  }, [emptyDepartments]); // eslint-disable-line react-hooks/exhaustive-deps
  const canReorder = q.trim() === '' && !byOpened;

  // `cat` is which GROUP COLUMN this drop landed in (from the render loop's
  // own closure), not "the" category of either link - a link can be in
  // several groups now (Aug 14), so dedicating one canonical category per
  // link no longer makes sense; reordering is scoped to the column you
  // actually dropped into instead.
  const dropOnRow = (targetLink, cat) => {
    if (dragId == null || dragId === targetLink.id) return;
    const group = grouped.find(([c]) => c === cat);
    if (!group) return;
    const dragged = group[1].find(l => l.id === dragId);
    if (!dragged) return; // the dragged link isn't in this column - no-op
    const ids = group[1].map(l => l.id).filter(id => id !== dragId);
    ids.splice(ids.indexOf(targetLink.id), 0, dragId);
    onReorder(ids);
    setDragId(null);
    setDropCategory(null);
  };

  // The phone gets its own layout of the same state (Sep 23) - every hook
  // above has run by here, so branching on the breakpoint is safe.
  if (isMobile) {
    return (
      <ManageMobileSheet m={{
        q, setQ, tab, setTab, showImport, setShowImport, rows, grouped, attention, emptyDepartments, deptPick, setDeptPick,
        selectedIds, toggleSelected, clearSelection, bulkCategories, setBulkCategories, bulkDepartments, setBulkDepartments,
        bulkApplying, applyBulk, applyBulkDelete, refreshingId, doRefreshOne, refreshingAll, doRefreshAll, canReorder,
        onClose, onAdd, onAddForDept, onEdit, onDelete, canDelete, onReorder, onImported, companyName,
        taxonomy, onAddTaxonomy, onRenameTaxonomy, onDeleteTaxonomy, departmentNames, categoryNames,
        requests, onAddFromRequest, onDeclineRequest, byOpened, setByOpened,
      }} />
    );
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content nx-popup" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Manage Links</h3>
          <button aria-label="Close" className="close-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div style={{ display: 'flex', gap: 4, padding: '12px 24px 0' }}>
          <ManageTab active={tab === 'all'} onClick={() => setTab('all')}>All Links</ManageTab>
          <ManageTab active={tab === 'attention'} onClick={() => setTab('attention')}>
            Needs Attention{(attention.length + emptyDepartments.length) > 0 && (
              <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700, background: 'hsla(var(--color-orange),0.18)', color: 'hsl(var(--color-orange))', padding: '1px 6px', borderRadius: 10 }}>
                {attention.length + emptyDepartments.length}
              </span>
            )}
          </ManageTab>
          <ManageTab active={tab === 'taxonomy'} onClick={() => setTab('taxonomy')}>Departments &amp; Categories</ManageTab>
        </div>

        {tab !== 'taxonomy' && (
          <div style={{ padding: '14px 24px 0', display: 'flex', gap: 10 }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <Search size={14} style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
              <input className="form-input" style={{ paddingLeft: 32 }} placeholder="Search links..." value={q} onChange={e => setQ(e.target.value)} />
            </div>
            <button className="secondary-btn" onClick={doRefreshAll} disabled={refreshingAll} title="Re-fetch and shorten every link's description">
              <RefreshCw size={14} className={refreshingAll ? 'spin' : undefined} /> {refreshingAll ? 'Shortening...' : 'Shorten Descriptions'}
            </button>
            <button className="secondary-btn" onClick={() => setByOpened(v => !v)} aria-pressed={byOpened} title="Sort each category by how often its links are opened">
              <ArrowDown size={14} /> {byOpened ? 'Sorted By Opened' : 'Sort By Opened'}
            </button>
            {/* "+ New", the one create button across Nexus (Neil, 11/13/2026): Import rides its menu. */}
            <NewButton items={[
              { key: 'link', label: 'Link', hint: 'One app or site', Icon: Plus },
              { key: 'import', label: 'Import...', hint: 'Many at once from a file', Icon: Upload },
            ]} onPick={(k) => (k === 'link' ? onAdd() : setShowImport(true))} />
          </div>
        )}

        {tab === 'all' && requests.length > 0 && (
          <RequestedList requests={requests} onAdd={onAddFromRequest} onDecline={onDeclineRequest} style={{ margin: '12px 24px 0' }} />
        )}

        {tab === 'all' && selectedIds.size > 0 && (
          <div style={{ margin: '12px 24px 0', padding: '10px 12px', borderRadius: 10, background: 'var(--wk-brand-tint)', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--wk-brand-ink)' }}>{selectedIds.size} selected</span>
            <div style={{ width: 180 }}>
              <CheckboxMultiSelect
                options={categoryNames} selected={bulkCategories} onChange={setBulkCategories}
                placeholder="Set categories..." allowCustom customPlaceholder="Add a new category..."
              />
            </div>
            <div style={{ width: 180 }}>
              <CheckboxMultiSelect
                options={departmentNames} selected={bulkDepartments} onChange={setBulkDepartments}
                placeholder="Set departments..."
              />
            </div>
            <button className="primary-btn" onClick={applyBulk} disabled={bulkApplying || (bulkCategories.length === 0 && bulkDepartments.length === 0)}>
              {bulkApplying ? 'Applying...' : 'Apply'}
            </button>
            {canDelete && (
              <button className="secondary-btn" style={{ color: 'hsl(var(--color-red))' }} onClick={applyBulkDelete} disabled={bulkApplying}>
                <Trash2 size={13} /> {bulkApplying ? 'Removing...' : `Delete ${selectedIds.size}`}
              </button>
            )}
            <button className="secondary-btn" onClick={clearSelection} disabled={bulkApplying}>Clear</button>
          </div>
        )}

        <div style={{ padding: '16px 24px 20px', maxHeight: '60vh', overflowY: 'auto' }}>
          {tab === 'taxonomy' ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
              <TaxonomyManager kind="department" label="Departments" items={taxonomy.departments}
                onAdd={onAddTaxonomy} onRename={onRenameTaxonomy} onDelete={onDeleteTaxonomy} />
              <TaxonomyManager kind="category" label="Categories" items={taxonomy.categories}
                onAdd={onAddTaxonomy} onRename={onRenameTaxonomy} onDelete={onDeleteTaxonomy} />
            </div>
          ) : tab === 'all' ? (
            rows.length === 0 ? (
              <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 13, padding: '30px 0' }}>No links match "{q}".</p>
            ) : (
              <>
                {!canReorder && (
                  <p style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>Clear the search to drag-reorder within a category.</p>
                )}
                {grouped.map(([cat, items]) => (
                  <div key={cat} style={{ marginBottom: 18 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: colorFor(cat).fg, textTransform: 'uppercase', letterSpacing: '.06em', marginBottom: 6 }}>
                      {cat}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {items.map(l => {
                        const { fg, bg } = colorFor(primaryCategory(l));
                        return (
                          <div
                            key={l.id}
                            draggable={canReorder}
                            onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; setDragId(l.id); }}
                            onDragOver={(e) => { if (canReorder && dragId != null) { e.preventDefault(); setDropCategory(cat); } }}
                            onDrop={(e) => { e.preventDefault(); dropOnRow(l, cat); }}
                            onDragEnd={() => { setDragId(null); setDropCategory(null); }}
                            style={{
                              display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderRadius: 8,
                              background: dragId === l.id ? 'var(--wk-brand-tint)' : (dropCategory === cat && dragId != null ? 'var(--mist)' : 'transparent'),
                              border: '1px solid var(--line)',
                            }}
                          >
                            <input type="checkbox" checked={selectedIds.has(l.id)} onClick={e => e.stopPropagation()}
                              onChange={() => toggleSelected(l.id)} style={{ flexShrink: 0, cursor: 'pointer' }} />
                            {canReorder && <GripVertical size={13} style={{ color: 'var(--muted)', cursor: 'grab', flexShrink: 0 }} />}
                            <LinkIcon url={l.url} iconKey={l.icon} size={26} iconSize={14} radius={7} fg={fg} bg={bg} gradient={false} />
                            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', flexShrink: 0 }}>{l.name}</span>
                            {l.is_pinned && <Star size={11} style={{ color: 'hsl(var(--color-gold))', flexShrink: 0 }} fill="hsl(var(--color-gold))" />}
                            <span style={{ fontSize: 12, color: 'var(--muted)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {(l.departments && l.departments.length) ? l.departments.join(', ') : 'All departments'}{(l.companies && l.companies.length) ? ` · ${l.companies.map(companyName).join(', ')}` : ''}
                            </span>
                            <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0 }} title={l.last_opened_at ? `Last opened ${formatDate(l.last_opened_at)}` : 'Never opened'}>{openedText(l)}</span>
                            {staleLink(l) && <span style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>Not opened in 90 days</span>}
                            {l.unreachable_since && <span style={{ fontSize: 11, color: 'hsl(var(--color-red))', flexShrink: 0 }}>Not reachable since {formatDate(l.unreachable_since)}</span>}
                            {onCheck && (
                              <IconBtn onClick={() => doCheck(l)} title="Check Now - is this site reachable?" disabled={checkingId === l.id}>
                                <Globe size={13} className={checkingId === l.id ? 'spin' : undefined} />
                              </IconBtn>
                            )}
                            <IconBtn onClick={() => doRefreshOne(l)} title="Re-fetch and shorten this link's description" disabled={refreshingId === l.id}>
                              <RefreshCw size={13} className={refreshingId === l.id ? 'spin' : undefined} />
                            </IconBtn>
                            <IconBtn onClick={() => onEdit(l)} title="Edit link"><Pencil size={13} /></IconBtn>
                            {canDelete && <IconBtn onClick={() => onDelete(l)} title="Delete link" danger><Trash2 size={13} /></IconBtn>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </>
            )
          ) : (
            <div>
              {emptyDepartments.length > 0 && (
                <div style={{ marginBottom: 20, padding: 12, borderRadius: 10, background: 'hsla(var(--color-orange),0.08)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: 'hsl(var(--color-orange))', marginBottom: 8 }}>
                    <FolderOpen size={14} /> Departments with no links yet
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <select className="form-select" style={{ width: 'auto', minWidth: 180 }} value={deptPick} onChange={e => setDeptPick(e.target.value)}>
                      {emptyDepartments.map(d => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <button className="secondary-btn" onClick={() => onAddForDept(deptPick)} disabled={!deptPick}>
                      <Plus size={13} /> Add Link
                    </button>
                  </div>
                </div>
              )}
              {attention.length === 0 ? (
                <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 13, padding: '20px 0' }}>No placeholder or duplicate links - nicely done.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {attention.map(({ link: l, reason }) => {
                    const { fg, bg } = colorFor(primaryCategory(l));
                    return (
                      <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 10px', borderRadius: 8, border: '1px solid var(--line)' }}>
                        <AlertTriangle size={14} style={{ color: 'hsl(var(--color-orange))', flexShrink: 0 }} />
                        <LinkIcon url={l.url} iconKey={l.icon} size={26} iconSize={14} radius={7} fg={fg} bg={bg} gradient={false} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{l.name}</div>
                          <div style={{ fontSize: 12, color: 'hsl(var(--color-orange))' }}>{reason}</div>
                        </div>
                        <button className="secondary-btn" onClick={() => onEdit(l)} style={{ flexShrink: 0 }}><Pencil size={12} /> Fix</button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {showImport && <ImportModal onClose={() => setShowImport(false)} onImported={onImported} departmentNames={departmentNames} categoryNames={categoryNames} />}
    </div>
  );
}

// Usage (11/08/2026): "3 uses · opened 11/02/2026"; quiet when the last open
// (or, never opened, the add date) is more than 90 days back.
const DAY_MS = 86400000;
const openedText = (l) => `${l.clicks || 0} use${l.clicks === 1 ? '' : 's'}${l.last_opened_at ? ` · opened ${formatDate(l.last_opened_at)}` : ''}`;
function staleLink(l) {
  const ref = l.last_opened_at || l.created_at;
  if (!ref) return false;
  const t = new Date(ref).getTime();
  return Number.isFinite(t) && Date.now() - t > 90 * DAY_MS;
}

// The open link requests at the top of Manage (11/08/2026): Add opens the
// create form prefilled; Decline closes the request.
function RequestedList({ requests, onAdd, onDecline, style }) {
  return (
    <div style={{ ...style, padding: '10px 12px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--mist)' }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)', marginBottom: 6 }}>Requested ({requests.length})</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {requests.map(r => {
          let host = r.url;
          try { host = new URL(r.url).hostname.replace(/^www\./, ''); } catch { /* shown as typed */ }
          return (
            <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 180 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{r.name} <span style={{ fontWeight: 400, color: 'var(--muted)' }}>· {host}</span></div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {r.requested_by} · {formatDate(r.created_at)}{r.note ? ` · ${r.note}` : ''}
                </div>
              </div>
              <button className="primary-btn" onClick={() => onAdd(r)} style={{ flexShrink: 0 }}><Plus size={13} /> Add</button>
              <button className="secondary-btn" onClick={() => onDecline(r)} style={{ flexShrink: 0 }}><X size={13} /> Decline</button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Request a Link (11/08/2026): name, URL and why; the links admins are belled.
function LinkRequestModal({ onClose, onSent }) {
  const [form, setForm] = useState({ name: '', url: '', note: '' });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }));
  const submit = async () => {
    if (!form.name.trim() || !form.url.trim()) { setError('Name and URL are required.'); return; }
    setSending(true); setError('');
    try { await api.createLinkRequest(form); onSent(form.name.trim()); }
    catch (e) { setError(e?.message || 'Could not send this request.'); }
    finally { setSending(false); }
  };
  return (
    <Modal title="Request a Link" onClose={onClose} isDirty={!!(form.name || form.url || form.note)}
      footer={(close) => (
        <>
          <button className="secondary-btn" onClick={() => close()} disabled={sending}>Cancel</button>
          <button className="primary-btn" onClick={submit} disabled={sending}>{sending ? 'Sending...' : 'Send Request'}</button>
        </>
      )}>
      <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 0 }}>Ask for a company link to be added to Links. The people who manage Links get a notice and add or decline it.</p>
      <div className="form-group">
        <label>Name</label>
        <input className="form-input" value={form.name} onChange={set('name')} placeholder="e.g. Ramp" autoFocus />
      </div>
      <div className="form-group">
        <label>URL</label>
        <input className="form-input" value={form.url} onChange={set('url')} placeholder="https://" inputMode="url" />
      </div>
      <div className="form-group">
        <label>Why (optional)</label>
        <textarea className="form-input" rows={3} value={form.note} onChange={set('note')} placeholder="Who needs it and what for" />
      </div>
      {error && <p style={{ fontSize: 13, color: 'hsl(var(--color-red))', margin: 0 }}>{error}</p>}
    </Modal>
  );
}

// Import Bookmarks (11/08/2026): a browser's exported bookmarks HTML
// (Chrome, Edge, Firefox, Safari) parsed here; a checklist of the new
// http(s) links; one create per row, in order, stopping at the first error.
function ImportBookmarksModal({ existing, onClose, onImported }) {
  const [rows, setRows] = useState(null);         // null until a file is read
  const [picked, setPicked] = useState(new Set());
  const [progress, setProgress] = useState(null); // { done, total, error }
  const [fileName, setFileName] = useState('');
  const fileRef = useRef(null);
  const created = useRef([]);
  const readFile = (file) => {
    if (!file) return;
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = parseBookmarks(String(reader.result || ''), existing.map(l => l.url));
      setRows(parsed);
      setPicked(new Set(parsed.map((_, i) => i)));
    };
    reader.readAsText(file);
  };
  const toggle = (i) => setPicked(prev => { const n = new Set(prev); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  const run = async () => {
    const chosen = [...picked].sort((a, b) => a - b).map(i => rows[i]);
    setProgress({ done: 0, total: chosen.length, error: '' });
    for (let i = 0; i < chosen.length; i++) {
      const r = chosen[i];
      try {
        created.current.push(await api.createPersonalLink({ name: r.title, url: r.url, description: r.folder ? `From ${r.folder}` : '', icon: 'Link2', vault_cred_id: '', department: '', category: '' }));
        setProgress({ done: i + 1, total: chosen.length, error: '' });
      } catch (e) {
        setProgress({ done: i, total: chosen.length, error: `Stopped at "${r.title}" after ${i} link${i === 1 ? '' : 's'}: ${e?.message || 'could not add it'}.` });
        onImported(created.current);
        return;
      }
    }
    onImported(created.current);
  };
  const finished = progress && !progress.error && progress.done === progress.total;
  const importing = progress && !progress.error && !finished;
  return (
    <Modal title="Import Bookmarks" onClose={onClose} isDirty={!!rows && !progress}
      footer={(close) => (
        <>
          <button className="secondary-btn" onClick={() => close()} disabled={importing}>{progress ? 'Done' : 'Cancel'}</button>
          {rows && !progress && <button className="primary-btn" onClick={run} disabled={picked.size === 0}><Upload size={14} /> Import {picked.size || ''}</button>}
        </>
      )}>
      <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 0 }}>
        Export your bookmarks from Chrome, Edge, Firefox or Safari (an HTML file), then choose it here. Only web links come in; ones you already have are skipped.
      </p>
      {!rows && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <input ref={fileRef} type="file" accept=".html,.htm" style={{ display: 'none' }} onChange={e => readFile(e.target.files?.[0])} />
          <button type="button" className="secondary-btn" onClick={() => fileRef.current?.click()}><Upload size={14} /> Choose File</button>
          <span style={{ fontSize: 13, color: 'var(--muted)' }}>{fileName || 'No file chosen'}</span>
        </div>
      )}
      {rows && rows.length === 0 && <p style={{ fontSize: 13 }}>No new web links in that file.</p>}
      {rows && rows.length > 0 && !progress && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, fontSize: 13, color: 'var(--muted)' }}>
            <span>{picked.size} of {rows.length} selected</span>
            <button type="button" className="secondary-btn" style={{ padding: '3px 8px', fontSize: 12 }} onClick={() => setPicked(new Set(rows.map((_, i) => i)))}>Select All</button>
            <button type="button" className="secondary-btn" style={{ padding: '3px 8px', fontSize: 12 }} onClick={() => setPicked(new Set())}>Clear</button>
          </div>
          <div className="nx-fill" style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
            {rows.map((r, i) => (
              <label key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 8px', borderRadius: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={picked.has(i)} onChange={() => toggle(i)} />
                <LinkIcon url={r.url} size={24} iconSize={12} radius={6} fg="var(--muted)" bg="var(--mist)" gradient={false} />
                <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</span>
                {r.folder && <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}>{r.folder}</span>}
              </label>
            ))}
          </div>
        </>
      )}
      {progress && (
        <p style={{ fontSize: 13, color: progress.error ? 'hsl(var(--color-red))' : 'var(--ink)' }}>
          {progress.error || (finished ? `Imported ${progress.done} link${progress.done === 1 ? '' : 's'}.` : `Importing ${progress.done} of ${progress.total}...`)}
        </p>
      )}
    </Modal>
  );
}

function ManageTab({ active, onClick, children }) {
  return (
    <button onClick={onClick} style={{
      border: 'none', background: 'none', cursor: 'pointer', padding: '6px 12px', fontSize: 13, fontWeight: 700,
      color: active ? 'var(--wk-brand-ink)' : 'var(--muted)', borderBottom: active ? '2px solid var(--wk-brand)' : '2px solid transparent',
      display: 'flex', alignItems: 'center',
    }}>
      {children}
    </button>
  );
}

// Manage on a phone (Sep 23, "manage is not good on mobile - create a mobile
// friendly version for mobile only"). It IS ManageModal - the same state,
// handed over once the hooks have run - laid out as a full-height sheet:
// one column, 44px targets, a per-row action sheet in place of the hover
// icons, Move Up / Move Down in place of drag-to-reorder (a finger can't
// drag an HTML5 list row anyway), Import and Shorten Descriptions behind a
// "more" button so the search box keeps the width, the bulk bar stacked,
// and the two taxonomy lists one under the other. The desktop modal above
// is untouched.
function ManageMobileSheet({ m }) {
  const {
    q, setQ, tab, setTab, showImport, setShowImport, rows, grouped, attention, emptyDepartments, deptPick, setDeptPick,
    selectedIds, toggleSelected, clearSelection, bulkCategories, setBulkCategories, bulkDepartments, setBulkDepartments,
    bulkApplying, applyBulk, applyBulkDelete, refreshingId, doRefreshOne, refreshingAll, doRefreshAll, canReorder,
    onClose, onAdd, onAddForDept, onEdit, onDelete, canDelete, onReorder, onImported, companyName,
    taxonomy, onAddTaxonomy, onRenameTaxonomy, onDeleteTaxonomy, departmentNames, categoryNames,
    requests, onAddFromRequest, onDeclineRequest, byOpened, setByOpened,
  } = m;
  const [more, setMore] = useState(false);
  const [sheet, setSheet] = useState(null); // { link, cat } - the row whose actions are open
  const attentionCount = attention.length + emptyDepartments.length;

  // Move Up / Move Down inside a category group - the same bulk reorder
  // the desktop list's drag handle sends, with two ids swapped.
  const groupIds = (cat) => (grouped.find(([c]) => c === cat)?.[1] || []).map(l => l.id);
  const moveInGroup = (link, cat, dir) => {
    const ids = groupIds(cat);
    const i = ids.indexOf(link.id), j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    onReorder(ids);
  };
  const sub = (l) => {
    const depts = (l.departments && l.departments.length) ? l.departments.join(', ') : 'All departments';
    const cos = (l.companies && l.companies.length) ? ` · ${l.companies.map(companyName).join(', ')}` : '';
    const health = l.unreachable_since ? ` · Not reachable since ${formatDate(l.unreachable_since)}` : staleLink(l) ? ' · Not opened in 90 days' : '';
    return `${depts}${cos} · ${openedText(l)}${health}`;
  };

  const actionSheet = sheet && (() => {
    const { link: l, cat } = sheet;
    const ids = groupIds(cat);
    const at = ids.indexOf(l.id);
    const { fg, bg } = colorFor(primaryCategory(l));
    const close = () => setSheet(null);
    const run = (fn) => () => { close(); fn(); };
    let host = '';
    try { host = new URL(l.url).hostname.replace(/^www\./, ''); } catch { host = l.url; }
    return (
      <div className="modal-overlay" onClick={e => { e.stopPropagation(); close(); }} role="dialog" aria-label={`${l.name} actions`}>
        <div className="modal-content links-manage-actions" onClick={e => e.stopPropagation()}>
          <div className="links-manage-actions-head">
            <LinkIcon url={l.url} iconKey={l.icon} size={36} iconSize={18} radius={10} fg={fg} bg={bg} gradient={false} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.name}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{host}</div>
            </div>
          </div>
          <div style={{ padding: '6px 0' }}>
            <button type="button" className="links-manage-action" onClick={run(() => onEdit(l))}><Pencil size={17} /> Edit Link</button>
            {canReorder && ids.length > 1 && (
              <>
                <button type="button" className="links-manage-action" disabled={at <= 0} onClick={run(() => moveInGroup(l, cat, -1))}><ArrowUp size={17} /> Move Up in {cat}</button>
                <button type="button" className="links-manage-action" disabled={at < 0 || at >= ids.length - 1} onClick={run(() => moveInGroup(l, cat, 1))}><ArrowDown size={17} /> Move Down in {cat}</button>
              </>
            )}
            <button type="button" className="links-manage-action" disabled={refreshingId === l.id} onClick={run(() => doRefreshOne(l))}><RefreshCw size={17} /> Shorten Description</button>
            {canDelete && <button type="button" className="links-manage-action danger" onClick={run(() => onDelete(l))}><Trash2 size={17} /> Delete Link</button>}
          </div>
          <div style={{ padding: '4px 16px 12px' }}>
            <button type="button" className="secondary-btn" style={{ width: '100%', justifyContent: 'center', minHeight: 46 }} onClick={close}>Cancel</button>
          </div>
        </div>
      </div>
    );
  })();

  return (
    <div className="modal-overlay links-manage-overlay" onClick={onClose}>
      <div className="modal-content links-manage-sheet nx-popup" onClick={e => e.stopPropagation()} aria-label="Manage Links">
        <div className="links-manage-head">
          <h3>Manage Links</h3>
          <button className="close-btn" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>

        <div className="scroll-tabs links-manage-tabs">
          <ManageTab active={tab === 'all'} onClick={() => setTab('all')}>All Links</ManageTab>
          <ManageTab active={tab === 'attention'} onClick={() => setTab('attention')}>
            Needs Attention{attentionCount > 0 && (
              <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700, background: 'hsla(var(--color-orange),0.18)', color: 'hsl(var(--color-orange))', padding: '1px 6px', borderRadius: 10 }}>
                {attentionCount}
              </span>
            )}
          </ManageTab>
          <ManageTab active={tab === 'taxonomy'} onClick={() => setTab('taxonomy')}>Departments &amp; Categories</ManageTab>
        </div>

        {tab !== 'taxonomy' && (
          <div className="links-manage-toolbar">
            <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
              <Search size={15} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--muted)' }} />
              <input className="form-input" style={{ paddingLeft: 34 }} placeholder="Search links..." value={q} onChange={e => setQ(e.target.value)} />
            </div>
            <button className="primary-btn links-manage-iconbtn" onClick={onAdd} aria-label="Add Link" title="Add Link"><Plus size={20} /></button>
            <div style={{ position: 'relative' }}>
              <button className="secondary-btn links-manage-iconbtn" onClick={() => setMore(o => !o)} aria-label="More" aria-expanded={more}><MoreHorizontal size={20} /></button>
              {more && (
                <>
                  <div style={{ position: 'fixed', inset: 0, zIndex: 4 }} onClick={() => setMore(false)} />
                  <div className="links-manage-menu">
                    <ViewMenuItem icon={ArrowDown} label={byOpened ? 'Sort By Manage Order' : 'Sort By Opened'} onClick={() => { setMore(false); setByOpened(v => !v); }} />
                    <ViewMenuItem icon={Upload} label="Import Links" onClick={() => { setMore(false); setShowImport(true); }} />
                    <ViewMenuItem icon={RefreshCw} label={refreshingAll ? 'Shortening...' : 'Shorten All Descriptions'} onClick={() => { setMore(false); if (!refreshingAll) doRefreshAll(); }} />
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {tab === 'all' && requests.length > 0 && (
          <RequestedList requests={requests} onAdd={onAddFromRequest} onDecline={onDeclineRequest} style={{ margin: '12px 16px 0' }} />
        )}

        {tab === 'all' && selectedIds.size > 0 && (
          <div className="links-manage-bulk">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--wk-brand-ink)' }}>{selectedIds.size} selected</span>
              <button className="secondary-btn" onClick={clearSelection} disabled={bulkApplying} style={{ minHeight: 40 }}>Clear</button>
            </div>
            <CheckboxMultiSelect
              options={categoryNames} selected={bulkCategories} onChange={setBulkCategories}
              placeholder="Set categories..." allowCustom customPlaceholder="Add a new category..."
            />
            <CheckboxMultiSelect
              options={departmentNames} selected={bulkDepartments} onChange={setBulkDepartments}
              placeholder="Set departments..."
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="primary-btn" style={{ flex: 1, justifyContent: 'center', minHeight: 44 }} onClick={applyBulk}
                disabled={bulkApplying || (bulkCategories.length === 0 && bulkDepartments.length === 0)}>
                {bulkApplying ? 'Applying...' : 'Apply'}
              </button>
              {canDelete && (
                <button className="secondary-btn" style={{ flex: 1, justifyContent: 'center', minHeight: 44, color: 'hsl(var(--color-red))' }} onClick={applyBulkDelete} disabled={bulkApplying}>
                  <Trash2 size={14} /> {bulkApplying ? 'Removing...' : `Delete ${selectedIds.size}`}
                </button>
              )}
            </div>
          </div>
        )}

        <div className="links-manage-body">
          {tab === 'taxonomy' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 28 }}>
              <TaxonomyManager kind="department" label="Departments" items={taxonomy.departments} touch
                onAdd={onAddTaxonomy} onRename={onRenameTaxonomy} onDelete={onDeleteTaxonomy} />
              <TaxonomyManager kind="category" label="Categories" items={taxonomy.categories} touch
                onAdd={onAddTaxonomy} onRename={onRenameTaxonomy} onDelete={onDeleteTaxonomy} />
            </div>
          ) : tab === 'all' ? (
            rows.length === 0 ? (
              <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 13, padding: '30px 0' }}>No links match "{q}".</p>
            ) : (
              <>
                {!canReorder && (
                  <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 10 }}>Clear the search to move links up or down within a category.</p>
                )}
                {grouped.map(([cat, items]) => (
                  <div key={cat} className="links-manage-group">
                    <div className="links-manage-cat" style={{ color: colorFor(cat).fg }}>{cat}</div>
                    <div>
                      {items.map(l => {
                        const { fg, bg } = colorFor(primaryCategory(l));
                        return (
                          <div key={l.id} className="links-manage-row">
                            <label className="links-manage-check" aria-label={`Select ${l.name}`}>
                              <input type="checkbox" checked={selectedIds.has(l.id)} onChange={() => toggleSelected(l.id)} />
                            </label>
                            <button type="button" className="links-manage-rowmain" onClick={() => setSheet({ link: l, cat })} aria-haspopup="dialog">
                              <LinkIcon url={l.url} iconKey={l.icon} size={34} iconSize={17} radius={9} fg={fg} bg={bg} gradient={false} />
                              <span className="links-manage-rowtext">
                                <span className="links-manage-rowname">
                                  {l.name}{l.is_pinned && <Star size={11} style={{ color: 'hsl(var(--color-gold))', marginLeft: 5, verticalAlign: -1 }} fill="hsl(var(--color-gold))" />}
                                </span>
                                <span className="links-manage-rowsub">{sub(l)}</span>
                              </span>
                              {refreshingId === l.id
                                ? <RefreshCw size={16} className="spin" style={{ color: 'var(--muted)', flexShrink: 0 }} />
                                : <MoreHorizontal size={18} style={{ color: 'var(--muted)', flexShrink: 0 }} />}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </>
            )
          ) : (
            <div>
              {emptyDepartments.length > 0 && (
                <div style={{ marginBottom: 20, padding: 12, borderRadius: 12, background: 'hsla(var(--color-orange),0.08)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: 'hsl(var(--color-orange))', marginBottom: 10 }}>
                    <FolderOpen size={15} /> Departments with no links yet
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <select className="form-select" style={{ width: '100%', minHeight: 44 }} value={deptPick} onChange={e => setDeptPick(e.target.value)}>
                      {emptyDepartments.map(d => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <button className="secondary-btn" style={{ justifyContent: 'center', minHeight: 44 }} onClick={() => onAddForDept(deptPick)} disabled={!deptPick}>
                      <Plus size={14} /> Add Link for {deptPick || 'Department'}
                    </button>
                  </div>
                </div>
              )}
              {attention.length === 0 ? (
                <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 13, padding: '20px 0' }}>No placeholder or duplicate links - nicely done.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {attention.map(({ link: l, reason }) => {
                    const { fg, bg } = colorFor(primaryCategory(l));
                    return (
                      <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 12, border: '1px solid var(--line)' }}>
                        <LinkIcon url={l.url} iconKey={l.icon} size={34} iconSize={17} radius={9} fg={fg} bg={bg} gradient={false} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.name}</div>
                          <div style={{ fontSize: 12, color: 'hsl(var(--color-orange))', display: 'flex', alignItems: 'center', gap: 4 }}><AlertTriangle size={12} style={{ flexShrink: 0 }} /> {reason}</div>
                        </div>
                        <button className="secondary-btn" onClick={() => onEdit(l)} style={{ flexShrink: 0, minHeight: 40 }}><Pencil size={13} /> Fix</button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {actionSheet}
      {showImport && <ImportModal onClose={() => setShowImport(false)} onImported={onImported} departmentNames={departmentNames} categoryNames={categoryNames} />}
    </div>
  );
}

// Personal Links' own entry point into the same Departments & Categories
// picker Company Links' Manage modal has (Aug 14, "we should add manage
// section in personal links also... same department and category setting
// as in general links") - a standalone modal wrapping the same
// TaxonomyManager pair used inline as a tab in ManageModal, so Personal
// Links doesn't need the rest of Manage's link-CRUD/import/attention
// surface, just this one piece.
function TaxonomyModal({ taxonomy, onAdd, onRename, onDelete, onClose }) {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content nx-popup" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Departments &amp; Categories</h3>
          <button aria-label="Close" className="close-btn" onClick={onClose}><X size={16} /></button>
        </div>
        <div style={{ padding: '20px 24px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
            <TaxonomyManager kind="department" label="Departments" items={taxonomy.departments}
              onAdd={onAdd} onRename={onRename} onDelete={onDelete} />
            <TaxonomyManager kind="category" label="Categories" items={taxonomy.categories}
              onAdd={onAdd} onRename={onRename} onDelete={onDelete} />
          </div>
        </div>
        <div className="modal-footer">
          <button className="primary-btn" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

// Manage > Departments & Categories tab (Aug 14, "give the option to add,
// rename and remove any department and categories") - one instance for
// each kind. Renaming bulk-updates every link already using the old name
// server-side (see rename_taxonomy in external_links.py); deleting only
// removes it from this curated picker, existing links keep their string
// (same free-text philosophy Category already had).
function TaxonomyManager({ kind, label, items, onAdd, onRename, onDelete, touch }) {
  const btn = touch ? 36 : undefined;
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editDraft, setEditDraft] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');

  const submitAdd = async () => {
    const name = newName.trim();
    if (!name || adding) return;
    setAdding(true); setError('');
    try { await onAdd(kind, name); setNewName(''); }
    catch (e) { setError(e?.message || 'Could not add.'); }
    finally { setAdding(false); }
  };
  const startEdit = (item) => { setEditingId(item.id); setEditDraft(item.name); setError(''); };
  const commitEdit = async () => {
    const name = editDraft.trim();
    if (!name) { setEditingId(null); return; }
    setBusyId(editingId); setError('');
    try { await onRename(editingId, name); setEditingId(null); }
    catch (e) { setError(e?.message || 'Could not rename.'); }
    finally { setBusyId(null); }
  };
  const remove = async (item) => {
    if (!(await dialog.confirm(`Remove "${item.name}" from the ${label.toLowerCase()} list? Links already using it keep it - this only takes it out of the picker.`, { title: 'Remove From List', confirmText: 'Remove', danger: true }))) return;
    setBusyId(item.id); setError('');
    try { await onDelete(item.id); }
    catch (e) { setError(e?.message || 'Could not remove.'); }
    finally { setBusyId(null); }
  };

  return (
    <div>
      <h4 style={{ fontSize: 13, fontWeight: 700, margin: '0 0 10px' }}>{label}</h4>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        <input className="form-input" value={newName} onChange={e => setNewName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') submitAdd(); }}
          placeholder={`Add a ${kind}...`} maxLength={80} />
        <button className="secondary-btn" onClick={submitAdd} disabled={!newName.trim() || adding} aria-label={`Add ${kind}`} style={touch ? { minWidth: 44, justifyContent: 'center' } : undefined}><Plus size={touch ? 16 : 13} /></button>
      </div>
      {error && <p style={{ fontSize: 12, color: 'hsl(var(--color-red))', margin: '0 0 8px' }}>{error}</p>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {items.length === 0 ? (
          <p style={{ fontSize: 13, color: 'var(--muted)' }}>Nothing added yet.</p>
        ) : items.map(item => (
          <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 8px', borderRadius: 8, border: '1px solid var(--line)' }}>
            {editingId === item.id ? (
              <>
                <input className="form-input" autoFocus value={editDraft} onChange={e => setEditDraft(e.target.value)}
                  maxLength={80} style={{ flex: 1, padding: '5px 8px' }}
                  onKeyDown={e => { if (e.key === 'Enter') commitEdit(); if (e.key === 'Escape') setEditingId(null); }} />
                <IconBtn onClick={commitEdit} disabled={busyId === item.id} title="Save" size={btn}><Check size={touch ? 15 : 12} /></IconBtn>
                <IconBtn onClick={() => setEditingId(null)} title="Cancel" size={btn}><X size={touch ? 15 : 12} /></IconBtn>
              </>
            ) : (
              <>
                <span style={{ flex: 1, fontSize: 13, color: 'var(--ink)' }}>{item.name}</span>
                <IconBtn onClick={() => startEdit(item)} disabled={busyId === item.id} title="Rename" size={btn}><Pencil size={touch ? 15 : 12} /></IconBtn>
                <IconBtn onClick={() => remove(item)} disabled={busyId === item.id} title="Remove" danger size={btn}><Trash2 size={touch ? 15 : 12} /></IconBtn>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// Minimal CSV parser (no dependency) - handles quoted fields with embedded
// commas. Header row is optional and auto-detected off the first cell.
function parseCSVLine(line) {
  const cells = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQuotes = false; }
      else cur += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { cells.push(cur); cur = ''; }
    else cur += c;
  }
  cells.push(cur);
  return cells.map(c => c.trim());
}
// Department/category no longer come from typed CSV text (Aug 14, "select
// multiple department or category by selecting" instead of typing) - the
// sheet only carries name/url/company/description/pinned; department and
// category are picked per row in the preview table below via the same
// checkbox dropdown as Add/Edit, starting from nothing rather than parsed
// text. `company` is still typed as a name (e.g. "Greens India"), not the
// raw entity id - resolved server-side, same reasoning icon always had.
function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '');
  if (lines.length === 0) return [];
  const start = parseCSVLine(lines[0])[0]?.toLowerCase() === 'name' ? 1 : 0;
  return lines.slice(start).map(line => {
    const [name = '', url = '', company = '', description = '', pinned = ''] = parseCSVLine(line);
    return { name, url, company, description, is_pinned: /^(true|1|yes)$/i.test(pinned.trim()), categories: [], departments: [] };
  });
}

// Downloads the server-generated Excel template (Aug 14, "department and
// category column in excel but it should be multi selectable and in
// dropdown") rather than building one client-side - a real in-cell
// dropdown needs Data Validation written into the .xlsx itself (Department
// 1-3 / Category 1-3 columns, each sourced from the live taxonomy), which
// the browser has no way to construct; see GET /external-links/import-template.
async function downloadImportTemplate() {
  const { blob, filename } = await api.getExternalLinksImportTemplate();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'external-links-import-template.xlsx';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Reads the filled-in Excel template back - Department 1-3 / Category 1-3
// columns (each a single-select dropdown in the sheet) union into this
// row's categories/departments arrays, same as picking several in the
// preview table below would. CSV upload/paste still works too (name/url/
// company/description/pinned only - department/category are picked in the
// table, same as before), for anyone who'd rather type a plain list.
async function parseXLSX(file) {
  const XLSX = await import('xlsx');
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const data = XLSX.utils.sheet_to_json(ws, { defval: '' });
  return data.map(r => {
    const categories = [r['Category 1'], r['Category 2'], r['Category 3']].map(v => String(v || '').trim()).filter(Boolean);
    const departments = [r['Department 1'], r['Department 2'], r['Department 3']].map(v => String(v || '').trim()).filter(Boolean);
    const pinned = r['Pinned'];
    return {
      name: String(r['Name'] || '').trim(), url: String(r['URL'] || '').trim(), company: String(r['Company'] || '').trim(),
      description: String(r['Description'] || '').trim(),
      is_pinned: pinned === true || /^(true|1|yes)$/i.test(String(pinned || '').trim()),
      categories, departments,
    };
  });
}

function ImportModal({ onClose, onImported, departmentNames, categoryNames }) {
  const [text, setText] = useState('');
  const [rows, setRows] = useState([]);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState(null); // { createdCount, errors }
  const fileRef = useRef(null);

  // Re-parsing on every keystroke would stomp the department/category picks
  // an admin just made in the table below - only re-derive from text when
  // the row COUNT changes (a fresh paste/upload), and preserve whichever
  // picks already exist for rows that survive.
  useEffect(() => {
    const parsed = parseCSV(text);
    setRows(prev => parsed.map((r, i) => ({ ...r, categories: prev[i]?.categories || [], departments: prev[i]?.departments || [] })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  const validCount = rows.filter(r => r.name && r.url).length;

  const setRowField = (i, patch) => setRows(prev => prev.map((r, idx) => idx === i ? { ...r, ...patch } : r));

  const handleFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (/\.xlsx$/i.test(file.name)) {
      parseXLSX(file).then(setRows).catch(() => {});
    } else {
      const reader = new FileReader();
      reader.onload = () => setText(String(reader.result || ''));
      reader.readAsText(file);
    }
    e.target.value = '';
  };

  const doImport = async () => {
    if (validCount === 0) return;
    setImporting(true);
    try {
      const res = await api.importExternalLinks(rows);
      onImported(res.created || []);
      setResult({ createdCount: (res.created || []).length, errors: res.errors || [] });
    } catch (e) {
      setResult({ createdCount: 0, errors: [{ row: '-', name: '-', reason: e?.message || 'Import failed' }] });
    } finally {
      setImporting(false);
    }
  };

  // A pasted/uploaded batch not yet imported is lost on an accidental close.
  // doImport doesn't close the modal itself (it stays open to show the
  // result), so there's no clean single "save" action - Keep Editing/Discard
  // only.
  const dirty = !result && (rows.length > 0 || text.trim() !== '');
  const guard = useUnsavedGuard(dirty, onClose, undefined);

  return (
    <div className="modal-overlay" onClick={() => guard.requestClose()}>
      <div className="modal-content nx-popup" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h3>Batch Import Links</h3>
          <button data-nx-asks="" aria-label="Close" className="close-btn" onClick={guard.requestClose}><X size={16} /></button>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {!result ? (
            <>
              <p style={{ fontSize: 13, color: 'var(--muted)' }}>
                Export the Excel template for a Department 1-3 / Category 1-3 dropdown per row (each cell is a
                single-select picker sourced from your live taxonomy - fill more than one of the 3 columns to give
                a link several). Or paste/upload a plain CSV with just <code>name, url, company, description, pinned</code> and
                pick department(s)/category(ies) from the dropdowns in the table below instead. Only name/url are
                required; icon isn't part of either sheet, imported links default to "Imported" if no category is
                picked. Company is typed by name (e.g. "Greens India"); an unrecognized name is left as
                all-companies rather than failing the row.
              </p>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button className="secondary-btn" onClick={downloadImportTemplate}><Download size={14} /> Export Excel Template</button>
                <button className="secondary-btn" onClick={() => fileRef.current?.click()}><Upload size={14} /> Upload Excel or CSV</button>
                <input ref={fileRef} type="file" accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" style={{ display: 'none' }} onChange={handleFile} />
                {rows.length > 0 && <span style={{ fontSize: 13, color: 'var(--muted)' }}>{validCount} of {rows.length} row{rows.length === 1 ? '' : 's'} look valid</span>}
              </div>
              <textarea
                className="form-input" rows={7} value={text} onChange={e => setText(e.target.value)}
                placeholder={'name,url,company,description,pinned\nADP,https://adp.com,Greens,Payroll processing,false'}
                style={{ fontFamily: 'monospace', fontSize: 12 }}
              />
              {rows.length > 0 && (
                <div style={{ maxHeight: 280, overflowY: 'auto', border: '1px solid var(--line)', borderRadius: 8 }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                    <thead>
                      <tr>
                        {['Name', 'URL', 'Department', 'Category', 'Company', 'Description'].map(h => (
                          <th key={h} style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--line)', color: 'var(--muted)', fontWeight: 700, fontSize: 11, textTransform: 'uppercase' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, i) => {
                        const valid = r.name && r.url;
                        return (
                          <tr key={i} style={{ background: valid ? 'transparent' : 'hsla(var(--color-red),0.06)' }}>
                            <td style={{ padding: '5px 8px', borderBottom: '1px solid var(--line)' }}>{r.name || <em style={{ color: 'hsl(var(--color-red))' }}>missing</em>}</td>
                            <td style={{ padding: '5px 8px', borderBottom: '1px solid var(--line)', maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.url || <em style={{ color: 'hsl(var(--color-red))' }}>missing</em>}</td>
                            <td style={{ padding: '5px 8px', borderBottom: '1px solid var(--line)', minWidth: 150 }}>
                              <CheckboxMultiSelect
                                options={departmentNames} selected={r.departments} onChange={v => setRowField(i, { departments: v })}
                                placeholder="All Departments"
                              />
                            </td>
                            <td style={{ padding: '5px 8px', borderBottom: '1px solid var(--line)', minWidth: 150 }}>
                              <CheckboxMultiSelect
                                options={categoryNames} selected={r.categories} onChange={v => setRowField(i, { categories: v })}
                                placeholder="Imported" allowCustom customPlaceholder="Add a new category..."
                              />
                            </td>
                            <td style={{ padding: '5px 8px', borderBottom: '1px solid var(--line)' }}>{r.company || 'All'}</td>
                            <td style={{ padding: '5px 8px', borderBottom: '1px solid var(--line)', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.description}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          ) : (
            <div>
              <p style={{ fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-green))' }}>
                {result.createdCount} link{result.createdCount === 1 ? '' : 's'} imported.
              </p>
              {result.errors.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <p style={{ fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-red))' }}>{result.errors.length} row(s) skipped:</p>
                  <ul style={{ fontSize: 12, color: 'var(--muted)', paddingLeft: 18 }}>
                    {result.errors.map((e, i) => <li key={i}>Row {e.row} ({e.name}): {e.reason}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="modal-footer">
          {!result ? (
            <>
              <button className="secondary-btn" onClick={onClose} disabled={importing}>Cancel</button>
              <button className="primary-btn" onClick={doImport} disabled={importing || validCount === 0}>
                {importing ? 'Importing...' : `Import ${validCount} Link${validCount === 1 ? '' : 's'}`}
              </button>
            </>
          ) : (
            <button data-nx-keeps="" className="primary-btn" onClick={onClose}>Done</button>
          )}
        </div>
      </div>
      {guard.confirming && (
        <UnsavedChangesPrompt onKeepEditing={guard.keepEditing} onDiscard={onClose} onSave={undefined} />
      )}
    </div>
  );
}

