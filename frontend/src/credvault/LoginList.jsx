// Passwords - the one list (Neil, 11/18/2026; plan
// https://claude.ai/artifact/3vdxK7zcuFPeiKkVvKc1xu). A search box, one
// sentence, one row per login:
//   - Search is the filter: every word typed is looked for across the name,
//     username, site, department, location, company, type, tier, owner and
//     state (vaultModel.loginHaystack). "/" jumps to it, Enter opens the
//     first result. While you type, the departments, companies, owners,
//     locations, types and tiers that match are offered under the box with
//     their counts (Ankush, 12/08/2026: "filters are hard to find"); picking
//     one narrows the list to exactly that value and says so beside the
//     sentence, with Clear. Still no filter dropdown - it is the search.
//   - The sentence is the menu, on every width: its phrases are the old
//     collections; a click filters the list, a phrase at zero is not shown.
//     No rail of views or departments beside the list, no Personal button or
//     switch - Personal is the folded, locked section of this same list
//     (Neil, 11/18/2026, kept on 12/01/2026 over the 11/26 trial of both).
//   - One button a row: Open (copies the password, opens the site, says the
//     username) or Copy when there is no site. User, Password and Code show on
//     hover or keyboard focus; a touch screen has no hover, so it keeps them
//     all under the name (the 11/15/2026 phone pass). A click on the row opens
//     the login as a sheet.
//   - States are words on the row's own line ("rotation 12 days overdue").
//   - On a computer the row's facts line up as a register - Login, Username,
//     Company (only with more than one), Department, Owner, Status - under one
//     quiet heading row whose names sort the list (the same sorts as "...");
//     sorted by department it reads as one titled group per department. A
//     narrow window and a phone run the same facts together as the row's
//     second line (Pranshu, 11/25/2026). There User, Password and Code are
//     their icons alone, named on hover, so the Status column keeps its room.
//   - A box at the start of a row you may edit ticks it (Ankush, 12/08/2026:
//     "need a bulk edit option"): it shows on hover or focus on a computer and
//     through "..." > Select Several on a touch screen. With any ticked, a bar
//     at the bottom of the window says "3 selected" with Edit and Move to
//     Trash - fixed there, because the page does not let a line stick to its
//     top and the bar must be in reach wherever on the list the ticks are.
// The screen (CredentialVaultApp) owns the data and every gated call; this
// file lays the list out.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Search, X, Star, Copy, Check, KeyRound, ExternalLink, ChevronDown, ChevronRight, Send, ShieldCheck, Trash2, User, Lock, Pencil, Plus } from "lucide-react";
import { ACCESS_LABEL, FACET_LABEL, flagWords, healthFlags, listLogins, rotationDaysLeft, sentenceCounts, siteOf, suggestFacets, timeLeft, SORTS } from "./vaultModel";
import { Face, SiteIcon } from "./vaultCards";

export { SiteIcon };

function RowActions({ cred, done, onCopyUser, onCopyPassword, onOpenSite, onCopyCode }) {
  const hasUser = cred.username && cred.username !== "-";
  const site = siteOf(cred.url);
  const ok = (k) => done === `${cred.id}:${k}`;
  return (
    <span className="cv-l-acts">
      {hasUser && (
        <button type="button" className={`cv-l-btn is-x${ok("u") ? " is-done" : ""}`} title={`Copy username ${cred.username}`} aria-label={`Copy username for ${cred.name}`} onClick={() => onCopyUser(cred)}>
          {ok("u") ? <Check size={13} /> : <User size={13} />} <span className="cv-l-word">User</span>
        </button>
      )}
      {/* With a site, Password is one of the quiet extras and Open leads; with none, copying the password is the row's one button. */}
      {site && (
        <button type="button" className={`cv-l-btn is-x${ok("p") ? " is-done" : ""}`} title="Copy the password (logged)" aria-label={`Copy password for ${cred.name}`} onClick={() => onCopyPassword(cred)}>
          {ok("p") ? <Check size={13} /> : <KeyRound size={13} />} <span className="cv-l-word">Password</span>
        </button>
      )}
      {cred.hasTotp && (
        <button type="button" className={`cv-l-btn is-x${ok("t") ? " is-done" : ""}`} title="Copy the current authenticator code" aria-label={`Copy code for ${cred.name}`} onClick={() => onCopyCode(cred)}>
          {ok("t") ? <Check size={13} /> : <ShieldCheck size={13} />} <span className="cv-l-word">Code</span>
        </button>
      )}
      {site ? (
        <button type="button" className="cv-l-btn" title={`Copy the password and open ${site}`} aria-label={`Open ${cred.name}`} onClick={() => onOpenSite(cred)}>
          <ExternalLink size={13} /> Open
        </button>
      ) : (
        <button type="button" className={`cv-l-btn${ok("p") ? " is-done" : ""}`} title="Copy the password (logged)" aria-label={`Copy password for ${cred.name}`} onClick={() => onCopyPassword(cred)}>
          {ok("p") ? <Check size={13} /> : <Copy size={13} />} Copy
        </button>
      )}
    </span>
  );
}

const companiesOn = (c) => (c.companyNames?.length ? c.companyNames : c.companyName ? [c.companyName] : []);

/** The row's facts, a cell each: the register's columns on a computer, one
 *  running second line on a narrow window. `narrow` = said on that line too. */
function Cells({ cred, now, nameOf, myEmail = "", locked = false, showCo = false }) {
  const user = cred.username && cred.username !== "-" ? cred.username : "";
  const owner = cred.owner ? nameOf(cred.owner) : "";
  const mine = !!myEmail && (cred.owner || "").toLowerCase() === myEmail.toLowerCase();
  const state = [];
  if (locked) { if (ACCESS_LABEL[cred.access]) state.push({ key: "a", text: ACCESS_LABEL[cred.access] }); }
  else if (cred.deletedAt) state.push({ key: "x", text: "in the trash", tone: "bad" });
  else {
    if (cred.access === "shared" && cred.grantUntil) state.push({ key: "g", text: `shared with you, ${timeLeft(cred.grantUntil - now)} left` });
    if (cred.access === "person") state.push({ key: "p", text: `shared with you by ${owner}` });
    if (cred.canReveal) healthFlags(cred).slice(0, 2).forEach((f) => state.push({ key: f.key, text: flagWords(f, cred), tone: f.tone, hint: f.hint || f.label }));
  }
  // Nothing wrong with it: the register's Status column says when it next rotates, quietly (computers only).
  const left = rotationDaysLeft(cred);
  const calm = !locked && !cred.deletedAt && cred.canReveal && !state.length && left > 0 ? `rotates in ${left} day${left === 1 ? "" : "s"}` : "";
  const dept = [cred.dept, !locked && cred.siteName].filter(Boolean).join(" - ");
  const cos = companiesOn(cred);
  const cells = [
    { key: "user", narrow: true, title: user, body: locked ? (cred.access === "view" ? user : "") : user || siteOf(cred.url) || "" },
    // One company by name; several as the first and how many more (all of them on hover).
    showCo && { key: "co", narrow: false, title: cos.join(", "), body: cos.length > 1 ? <>{cos[0]} <span className="cv-more-n">+{cos.length - 1}</span></> : cos[0] || "" },
    { key: "dept", narrow: true, title: dept, body: dept },
    // The owner is its own column on a computer; a narrow row names the owner only where you have to ask them.
    { key: "owner", narrow: locked, title: owner, body: !owner ? "" : <><Face email={cred.owner} name={owner} />{locked && <span className="cv-narrow">owned by </span>}<span className="cv-c-words">{mine && !locked ? "You" : owner}</span></> },
    { key: "state", narrow: state.length > 0, title: state.map((p) => p.text).join(" - ") || calm,
      body: state.length ? state.map((p, i) => [i > 0 && <span key={`sep${i}`} aria-hidden="true"> - </span>,
        <span key={p.key} className={p.tone ? `tone-${p.tone}` : undefined} title={p.hint}>{p.text}</span>]) : calm ? <span className="cv-calm">{calm}</span> : "" },
  ].filter(Boolean);
  const firstSaid = cells.find((c) => c.narrow && c.body);
  return (
    <span className="cv-l-sub cv-l-cells">
      {cells.map((c) => [
        c.narrow && c.body && c !== firstSaid && <span key={`${c.key}-sep`} className="cv-sep" aria-hidden="true"> - </span>,
        <span key={c.key} className={`cv-c cv-c-${c.key}${c.narrow ? "" : " cv-wide"}`} title={c.title || undefined}>{c.body}</span>,
      ])}
    </span>
  );
}

/** The register's heading row (computers only): a name sorts by its column. */
const COLUMNS = [["name", "Login"], ["co", "Company"], ["dept", "Department"], ["owner", "Owner"], ["health", "Status"]];

/** The login's name, with its tier after it when it is guarded more closely than most. */
const TIER_HINT = { Critical: "Critical: only named people open it", High: "High: closely guarded" };
function Name({ cred, favorite = false }) {
  return (
    <span className="cv-l-name">
      <span>{cred.name}</span>
      {favorite && <Star size={11} className="cv-prow-star" fill="currentColor" aria-label="Favorite" />}
      {TIER_HINT[cred.tier] && <span className={`cv-l-tier is-${cred.tier.toLowerCase()}`} title={TIER_HINT[cred.tier]}><ShieldCheck size={12} aria-hidden="true" />{cred.tier}</span>}
    </span>
  );
}
function Head({ sort, onSort, showCo, check }) {
  return (
    <div className="cv-head" data-head="">
      {check}
      <span className="cv-head-cols">
        {COLUMNS.filter(([key]) => key !== "co" || showCo).map(([key, label]) => (key && key !== "co"
          ? <button key={label} type="button" className="cv-head-btn" aria-pressed={sort === key} title={`Sort by ${label.toLowerCase()}`} onClick={() => onSort(sort === key ? "name" : key)}>{label}{sort === key && <ChevronDown size={12} aria-hidden="true" />}</button>
          : <span key={label}>{label}</span>))}
      </span>
      <span className="cv-head-acts" />
    </div>
  );
}

function Row({ cred, depts, active, favorite, now, nameOf, myEmail, done, onOpen, selectable, checked, onCheck, showCo, ...actions }) {
  return (
    <div className={`cv-l${active ? " is-active" : ""}${checked ? " is-checked" : ""}`} data-login={cred.id}>
      {selectable && (
        <span className="cv-l-check">
          {cred.canEdit && !cred.deletedAt && <input type="checkbox" className="cv-check" aria-label={`Select ${cred.name}`} checked={checked} onChange={() => onCheck(cred.id)} />}
        </span>
      )}
      <button type="button" className="cv-l-open" onClick={() => onOpen(cred.id)} aria-current={active ? "true" : undefined} aria-label={`${cred.name} details`}>
        <SiteIcon cred={cred} depts={depts} />
        <span className="cv-l-main">
          <Name cred={cred} favorite={favorite} />
          <Cells cred={cred} now={now} nameOf={nameOf} myEmail={myEmail} showCo={showCo} />
        </span>
      </button>
      {!cred.deletedAt && <RowActions cred={cred} done={done} {...actions} />}
    </div>
  );
}

const plural = (n, one, many) => (n === 1 ? one : many);

// Which departments the person left open, in this browser.
const OPEN_KEY = "nexus:vault-open-depts";
function readOpenDepts() { try { return JSON.parse(localStorage.getItem(OPEN_KEY) || "{}") || {}; } catch { return {}; } }
function writeOpenDepts(map) { try { localStorage.setItem(OPEN_KEY, JSON.stringify(map)); } catch { /* private mode: it lasts this visit */ } }

/** A department's line in a long list (12/09/2026): its name, how many logins
 *  it holds and how many need attention, in words; folded, the first few
 *  sites' icons say what is inside. A click opens or folds it. */
const ICONS_SHOWN = 6;
function GroupLine({ s, open, onToggle, onOpen, depts, check = null }) {
  return (
    <div className={`cv-group-row${open ? " is-open" : ""}${check ? " has-check" : ""}`}>
      {check}
      <h3 className="cv-group-h">
        <button type="button" className="cv-group" aria-expanded={open} onClick={onToggle} data-group={s.dept}>
          {open ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
          <span className="cv-group-name">{s.title}</span>
          <span className="cv-group-n">{s.rows.length} {plural(s.rows.length, "login", "logins")}</span>
          {s.attention > 0 && <span className="cv-group-n tone-bad">{s.attention} {plural(s.attention, "needs", "need")} attention</span>}
        </button>
      </h3>
      {/* Each icon is its login: a click opens that login's details without unfolding the department. */}
      {!open && (
        <span className="cv-group-icons">
          {s.rows.slice(0, ICONS_SHOWN).map((c) => (
            <button key={c.id} type="button" className="cv-group-icon" title={c.name} aria-label={`${c.name} details`} onClick={() => onOpen(c.id)}>
              <SiteIcon cred={c} depts={depts} size={26} />
            </button>
          ))}
          {s.rows.length > ICONS_SHOWN && <button type="button" className="cv-group-more" title={`Show all ${s.rows.length}`} aria-label={`Show all ${s.rows.length} in ${s.title}`} onClick={onToggle}>+{s.rows.length - ICONS_SHOWN}</button>}
        </span>
      )}
    </div>
  );
}

/** The sentence: each phrase filters the list; the one in force is pressed. */
function Sentence({ counts, view, onView, everyone, waiting, onWaiting, personal }) {
  // Each phrase is its number and its words; the number carries the weight (and the color, when it is a problem).
  const phrases = [
    ["all", counts.open, "you can open", ""],
    counts.mine > 0 && ["mine", counts.mine, "yours", ""],
    counts.shared > 0 && ["shared", counts.shared, "shared with you", ""],
    counts.attention > 0 && ["attention", counts.attention, `${plural(counts.attention, "needs", "need")} attention`, "tone-bad"],
    counts.nobackup > 0 && ["nobackup", counts.nobackup, `${plural(counts.nobackup, "has", "have")} no backup owner`, "tone-warn"],
  ].filter(Boolean);
  if (everyone) phrases[0][2] = plural(counts.open, "login", "logins");
  return (
    <span className="cv-sum-phrases" data-sentence="">
      {phrases.map(([key, n, words, tone], i) => (
        <span key={key}>
          {i > 0 && <span className="cv-sum-sep" aria-hidden="true"> - </span>}
          <button type="button" className={`cv-sum-btn cv-sum-phrase ${tone}`} aria-pressed={view === key} onClick={() => onView(view === key ? "all" : key)}><b>{n}</b> {words}</button>
        </span>
      ))}
      {waiting > 0 && (
        <span>
          <span aria-hidden="true"> - </span>
          <button type="button" className="cv-sum-btn" onClick={onWaiting} title="People asking for a login you own">{waiting} {plural(waiting, "request", "requests")} waiting</button>
        </span>
      )}
      {/* Personal Vault is a phrase of the sentence (Pranshu, 12/03/2026: "we can't actually see where is personal"). */}
      {personal && (
        <button type="button" className="cv-vault-btn" data-personal-phrase="" aria-pressed={view === "personal"} onClick={() => onView(view === "personal" ? "all" : "personal")}
          title="Your own passwords - private to you, encrypted in this browser">
          <Lock size={13} aria-hidden="true" /> Personal Vault
        </button>
      )}
    </span>
  );
}

export default function LoginList({
  rows, depts, favorites, recents, query, onQuery, view, onView, sort, onSort, selectedId, now, nameOf, myEmail, done, clipLeft,
  verified = "", everyone = false, waiting = 0, onWaiting, autoFocus = true, facet = null, onFacet = () => {},
  selecting = false, checked = new Set(), onCheck, onCheckAll = () => {}, onEditChecked, onTrashChecked, onDoneSelecting, onNew = null,
  onOpen, onCopyUser, onCopyPassword, onOpenSite, onCopyCode, onRequest, actions = null, children,
}) {
  const [showLocked, setShowLocked] = useState(false);
  const [focused, setFocused] = useState(false);
  const [at, setAt] = useState(-1);                        // the suggestion the arrow keys are on
  const box = useRef(null);
  const listId = useId();
  const counts = sentenceCounts(rows, myEmail);
  const personal = view === "personal";
  const g = personal ? { sections: [], locked: [] } : listLogins(rows, { view, query, favorites, recents, sort, myEmail, nameOf, facet });
  const shown = g.sections.reduce((n, s) => n + s.rows.length, 0);
  const first = g.sections[0]?.rows[0] || g.locked[0] || null;
  const searching = !!query.trim();
  const narrowed = searching || !!facet;
  const lockedOpen = showLocked || narrowed;
  const sortName = SORTS.find(([k]) => k === sort)?.[1] || "";
  // More than one company in sight: the register says which (a one-company office never sees the column).
  const showCo = useMemo(() => new Set(rows.flatMap(companiesOn)).size > 1, [rows]);
  // A long list is one folded line per department (vaultModel FOLD_FROM). A department starts open when it is
  // the person's own; after that it is as they left it (kept in this browser).
  const [openDepts, setOpenDepts] = useState(readOpenDepts);
  const folding = (s) => !!g.folds && s.dept !== undefined;
  const isOpen = (s) => !folding(s) || (openDepts[s.dept] ?? s.rows.some((c) => c.homeDept));
  const toggleDept = (s) => setOpenDepts((m) => { const next = { ...m, [s.dept]: !isOpen(s) }; writeOpenDepts(next); return next; });
  // The register's heading stands over the first rows in sight (a folded list may start with closed departments).
  const headAt = g.folds ? g.sections.find((s) => isOpen(s) && s.rows.length)?.key : undefined;
  // Only what is in sight is ticked by the heading's box; a login in Favorites and in its department counts once.
  const editable = [...new Map(g.sections.filter(isOpen).flatMap((s) => s.rows).filter((c) => c.canEdit && !c.deletedAt).map((c) => [c.id, c])).values()];
  const selectable = !personal && view !== "trash" && (selecting || rows.some((c) => c.canEdit && !c.deletedAt));
  const selectMode = selecting || checked.size > 0;
  const allChecked = editable.length > 0 && editable.every((c) => checked.has(c.id));
  const hiddenTicks = checked.size - editable.filter((c) => checked.has(c.id)).length;
  const suggestions = useMemo(() => (personal || view === "trash" ? [] : suggestFacets(rows, query, nameOf)
    .filter((f) => !(facet && f.kind === facet.kind && f.value === facet.value))), [rows, query, nameOf, facet, personal, view]);
  const suggesting = focused && suggestions.length > 0;
  const rowProps = (c) => ({ cred: c, depts, active: selectedId === c.id, favorite: favorites.has(c.id), now, nameOf, myEmail, done, onOpen,
    selectable, checked: checked.has(c.id), onCheck, showCo, onCopyUser, onCopyPassword, onOpenSite, onCopyCode });
  useEffect(() => { setAt(-1); }, [query]);

  // "/" from anywhere on the page puts the cursor in the search box, the
  // same key Links uses - unless something typed-into already has it.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector(".cv-drawer, .cv-modal-overlay, .modal-overlay")) return;
      e.preventDefault(); box.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function pickFacet(f) { onFacet({ kind: f.kind, value: f.value, label: f.label }); onQuery(""); box.current?.focus(); }
  function onSearchKey(e) {
    if (suggesting && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setAt((i) => (e.key === "ArrowDown" ? (i + 1) % suggestions.length : (i <= 0 ? suggestions.length : i) - 1));
    } else if (e.key === "Enter") {
      if (suggesting && suggestions[at]) { e.preventDefault(); pickFacet(suggestions[at]); }
      else if (first) { e.preventDefault(); onOpen(first.id); }
    } else if (e.key === "Escape" && query) { e.stopPropagation(); onQuery(""); }
  }
  // A department's own box ticks every login in it you may edit - open or folded - so forty can be picked in one go.
  const deptCheck = (s) => {
    if (!selectable) return null;
    const mine = s.rows.filter((c) => c.canEdit && !c.deletedAt);
    const all = mine.length > 0 && mine.every((c) => checked.has(c.id));
    return (
      <span className="cv-l-check">
        {mine.length > 0 && <input type="checkbox" className="cv-check" aria-label={all ? `Clear the selection in ${s.title}` : `Select all ${mine.length} in ${s.title}`} checked={all}
          onChange={() => onCheckAll(mine.map((c) => c.id), !all)} />}
      </span>
    );
  };
  const check = selectable && (
    <span className="cv-l-check">
      {editable.length > 0 && <input type="checkbox" className="cv-check" aria-label={allChecked ? "Clear the selection" : "Select every login shown"} checked={allChecked}
        onChange={() => onCheckAll(editable.map((c) => c.id), !allChecked)} />}
    </span>
  );

  return (
    <div className={`cv-one${showCo ? " has-co" : ""}${selectMode ? " is-selecting" : ""}${g.folds ? " is-folding" : ""}`} data-login-list="">
      {/* One first row: the search, then "+ New" and "..." at its end - not a row of their own above it. */}
      <div className="cv-top">
      <div className="cv-search-wrap">
        <label className="cv-search">
          <Search size={16} aria-hidden="true" />
          {/* The long hint says the box filters too; a phone has room for two words (autoFocus is off there). */}
          <input ref={box} placeholder={autoFocus ? "Search, or type a department, company or owner to filter" : "Search or filter"} aria-label="Search logins" value={query} onChange={(e) => onQuery(e.target.value)} autoFocus={autoFocus}
            role="combobox" aria-expanded={suggesting} aria-controls={listId} aria-autocomplete="list" aria-activedescendant={suggesting && at >= 0 ? `${listId}-${at}` : undefined}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onKeyDown={onSearchKey} />
          {query
            ? <button type="button" className="cv-search-clear" aria-label="Clear search" onClick={() => { onQuery(""); box.current?.focus(); }}><X size={15} /></button>
            : <kbd aria-hidden="true">/</kbd>}
        </label>
        {/* What the words typed can narrow to. A press, not a click, so the box keeps the cursor. */}
        <ul className="cv-suggest" id={listId} role="listbox" aria-label="Filter by" hidden={!suggesting}>
          {suggestions.map((f, i) => (
            <li key={`${f.kind}:${f.value}`} id={`${listId}-${i}`} role="option" aria-selected={i === at} className={i === at ? "is-on" : undefined}
              onMouseDown={(e) => { e.preventDefault(); pickFacet(f); }} onMouseEnter={() => setAt(i)}>
              <span className="cv-suggest-kind">{FACET_LABEL[f.kind]}</span>
              <span className="cv-suggest-value">{f.label}</span>
              <span className="cv-suggest-n">{f.count} {plural(f.count, "login", "logins")}</span>
            </li>
          ))}
        </ul>
      </div>
      {actions && <div className="cv-top-actions">{actions}</div>}
      </div>

      <div className="cv-sum">
        {view === "trash" ? (
          <span className="cv-sum-phrases" data-sentence="">
            <strong>Trash</strong> - {counts.trash} {plural(counts.trash, "login", "logins")}
            <span aria-hidden="true"> - </span>
            <button type="button" className="cv-sum-btn" onClick={() => onView("all")}>Back to All</button>
          </span>
        ) : (
          <Sentence counts={counts} view={view} onView={onView} everyone={everyone} waiting={waiting} onWaiting={onWaiting} personal={!!children} />
        )}
        {facet && !personal && view !== "trash" && (
          <span className="cv-sum-note" data-facet="">{FACET_LABEL[facet.kind]}: <strong>{facet.label}</strong> - {shown} {plural(shown, "login", "logins")} - <button type="button" className="cv-sum-btn" onClick={() => onFacet(null)}>Clear</button></span>
        )}
        {sort !== "name" && view !== "trash" && (
          <span className="cv-sum-note">sorted by {sortName.toLowerCase()} - <button type="button" className="cv-sum-btn" onClick={() => onSort("name")}>Clear</button></span>
        )}
        <span className="cv-sum-side">
          {clipLeft > 0 && <span title="The clipboard is wiped when this reaches zero">Clipboard clears in {clipLeft}s</span>}
          {verified && <span title="Reveals and approvals inside this window do not ask for another code">{verified}</span>}
        </span>
      </div>

      {shown === 0 && !personal && !(view === "all" && g.locked.length) && (
        <div className="cv-none">
          <strong>{view === "trash" ? "The trash is empty" : narrowed ? "No logins match" : view === "shared" ? "Nothing shared with you right now"
            : view === "attention" ? "All clear" : view === "nobackup" ? "Every login has a backup owner" : view === "mine" ? "You do not own a login yet" : "Nothing you can open yet"}</strong>
          <span>{narrowed ? "Try another name, username, site, owner, department or location."
            : view === "attention" ? "Nothing you can open is weak, reused, overdue or expiring."
              : view === "all" ? "When a login is shared with you or your department, it shows up here." : ""}</span>
          {onNew && view === "all" && !narrowed && <button type="button" className="primary-btn cv-none-btn" onClick={onNew}><Plus size={15} aria-hidden="true" /> New Login</button>}
        </div>
      )}

      {!g.folds && (shown > 0 || (g.locked.length > 0 && view === "all")) && <Head sort={sort} onSort={onSort} showCo={showCo} check={check} />}

      {g.sections.map((s) => (
        <section key={s.key} data-section={s.key}>
          {folding(s) ? <GroupLine s={s} open={isOpen(s)} onToggle={() => toggleDept(s)} onOpen={onOpen} depts={depts} check={deptCheck(s)} /> : s.title && (
            // A department's heading narrows the list to it - the same as picking it under the search box.
            <h3 className="cv-sec">
              {s.dept ? <button type="button" className="cv-sec-btn" title={`Show only ${s.dept}`} onClick={() => onFacet({ kind: "dept", value: s.dept, label: s.dept })}>{s.title}</button> : s.title}
              {s.key.startsWith("dept:") && <span className="cv-sec-n">{s.rows.length}</span>}
            </h3>
          )}
          {s.key === headAt && <Head sort={sort} onSort={onSort} showCo={showCo} check={check} />}
          {isOpen(s) && s.rows.map((c) => <Row key={c.id} {...rowProps(c)} />)}
        </section>
      ))}

      {/* Personal - its own section of the same list (PersonalVault), under its phrase. */}
      <div hidden={!personal || selectMode}>{children}</div>

      {g.locked.length > 0 && view === "all" && !selectMode && (<>
        <button type="button" className="cv-fold" onClick={() => setShowLocked((v) => !v)} aria-expanded={lockedOpen}>
          {lockedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span><strong>{g.locked.length} more</strong> {plural(g.locked.length, "exists", "exist")} that you cannot open - Not shared with you</span>
          {!lockedOpen && <span className="cv-fold-hint">Ask the owner for timed access</span>}
        </button>
        {lockedOpen && g.locked.map((c) => (
          <div className={`cv-l is-locked${selectedId === c.id ? " is-active" : ""}`} key={c.id} data-login={c.id}>
            {selectable && <span className="cv-l-check" />}
            <button type="button" className="cv-l-open" onClick={() => onOpen(c.id)} aria-label={`${c.name} details`}>
              <SiteIcon cred={c} depts={depts} />
              <span className="cv-l-main">
                <Name cred={c} />
                <Cells cred={c} now={now} nameOf={nameOf} locked showCo={showCo} />
              </span>
            </button>
            <span className="cv-l-acts">
              <button type="button" className="cv-l-btn" onClick={() => onRequest(c)} aria-label={`Request access to ${c.name}`}><Send size={13} /> Request Access</button>
            </span>
          </div>
        ))}
      </>)}

      {/* What can be done with the ticked logins: fixed to the bottom of the window, so it is in reach however far down the list they were ticked. */}
      {selectMode && (
        <div className="cv-bulk" data-selecting="" role="toolbar" aria-label="Selected logins">
          {/* Ticks outlast a search, so many can be gathered - and the bar says when some are no longer in view. */}
          <strong>{checked.size} selected{hiddenTicks > 0 ? ` - ${hiddenTicks} not in view` : ""}</strong>
          {onEditChecked && <button type="button" className="cv-btn cv-btn-sm" disabled={!checked.size} onClick={onEditChecked}><Pencil size={13} /> Edit</button>}
          <button type="button" className="cv-btn cv-btn-sm cv-btn-danger" disabled={!checked.size} onClick={onTrashChecked}><Trash2 size={13} /> Move to Trash</button>
          <button type="button" className="cv-sum-btn" onClick={onDoneSelecting}>Done</button>
        </div>
      )}
    </div>
  );
}
