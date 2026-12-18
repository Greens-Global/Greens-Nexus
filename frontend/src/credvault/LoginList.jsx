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
//     sentence, with Clear. Department also stands on the first line as a
//     picker (Neil, 12/18/2026: "it's weird to hide it all in the ..."), and
//     Company beside it once the logins in sight are at two or more companies.
//     The list opens on the person's own department (CredentialVaultApp,
//     `defaultDept`); a search inside a pick says how many more are elsewhere.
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
//   - On a computer the row's facts line up as a register - Login (name over
//     username), Owner, Status - under one quiet heading row whose names sort
//     the list (the same sorts as "..."); sorted by department it reads as one
//     titled group per department. Company and Department are not columns
//     (Neil, 12/11/2026: they said the same thing on every row - the search
//     still finds by them and the login says them). Status says only what is
//     wrong; a healthy login is quiet. The list opens on the logins A to Z,
//     never folded by department. A narrow window and a phone run the same
//     facts together as the row's second line (Pranshu, 11/25/2026). There
//     User, Password and Code are their icons alone, named on hover.
//   - A box at the start of a row you may edit ticks it (Ankush, 12/08/2026:
//     "need a bulk edit option"): it shows on hover or focus on a computer and
//     through "..." > Select Several on a touch screen. With any ticked, a bar
//     at the bottom of the window says "3 selected" with Edit and Move to
//     Trash - fixed there, because the page does not let a line stick to its
//     top and the bar must be in reach wherever on the list the ticks are.
// The screen (CredentialVaultApp) owns the data and every gated call; this
// file lays the list out.
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { Search, X, Star, Copy, Check, KeyRound, ExternalLink, ChevronDown, ChevronRight, Send, ShieldCheck, Trash2, User, Lock, Pencil, Plus } from "lucide-react";
import { ACCESS_LABEL, FACET_LABEL, companyCounts, deptCounts, flagWords, healthFlags, listLogins, pickOf, picksOf, sentenceCounts, siteOf, suggestFacets, timeLeft, withPick, SORTS } from "./vaultModel";
import { Face, SiteIcon } from "./vaultCards";
import { SearchSelect } from "../tasks/components";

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

/** The row's facts, a cell each: the register's columns on a computer, one
 *  running second line on a narrow window. `narrow` = said on that line too. */
function Cells({ cred, now, nameOf, myEmail = "", locked = false }) {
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
  // Nothing wrong with it: Status says nothing (Neil, 12/11/2026 - "rotates in 87 days" on every row hid the ones that need a hand).
  const cells = [
    { key: "user", narrow: true, title: user, body: locked ? (cred.access === "view" ? user : "") : user || siteOf(cred.url) || "" },
    // The owner is its own column on a computer; a narrow row names the owner only where you have to ask them.
    { key: "owner", narrow: locked, title: owner, body: !owner ? "" : <><Face email={cred.owner} name={owner} />{locked && <span className="cv-narrow">owned by </span>}<span className="cv-c-words">{mine && !locked ? "You" : owner}</span></> },
    { key: "state", narrow: state.length > 0, title: state.map((p) => p.text).join(" - "),
      body: state.length ? state.map((p, i) => [i > 0 && <span key={`sep${i}`} aria-hidden="true"> - </span>,
        <span key={p.key} className={p.tone ? `tone-${p.tone}` : undefined} title={p.hint}>{p.text}</span>]) : "" },
  ];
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
const COLUMNS = [["name", "Login"], ["owner", "Owner"], ["health", "Status"]];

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
function Head({ sort, onSort, check }) {
  return (
    <div className="cv-head" data-head="">
      {check}
      <span className="cv-head-cols">
        {COLUMNS.map(([key, label]) => (
          <button key={label} type="button" className="cv-head-btn" aria-pressed={sort === key} title={`Sort by ${label.toLowerCase()}`} onClick={() => onSort(sort === key ? "name" : key)}>{label}{sort === key && <ChevronDown size={12} aria-hidden="true" />}</button>))}
      </span>
      <span className="cv-head-acts" />
    </div>
  );
}

function Row({ cred, depts, active, favorite, now, nameOf, myEmail, done, onOpen, selectable, checked, onCheck, ...actions }) {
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
          <Cells cred={cred} now={now} nameOf={nameOf} myEmail={myEmail} />
        </span>
      </button>
      {!cred.deletedAt && <RowActions cred={cred} done={done} {...actions} />}
    </div>
  );
}

const plural = (n, one, many) => (n === 1 ? one : many);

/** The sentence: each phrase filters the list; the one in force is pressed. */
function Sentence({ counts, view, onView, everyone, waiting, onWaiting, personal }) {
  // Each phrase is its number and its words; the number carries the weight (and the color, when it is a problem).
  // Four ways in (Neil, 12/11/2026): all, what needs attention, what was deleted, and Personal Vault.
  // Yours, Shared With You and No Backup Owner still land from their old addresses (LIST_VIEWS).
  const phrases = [
    ["all", counts.open, "you can open", ""],
    counts.attention > 0 && ["attention", counts.attention, `${plural(counts.attention, "needs", "need")} attention`, "tone-bad"],
    counts.trash > 0 && ["trash", counts.trash, "deleted", ""],
    // An old address still lands on its list, and the sentence says so while it is on, so it can be cleared.
    view === "mine" && ["mine", counts.mine, "yours", ""],
    view === "shared" && ["shared", counts.shared, "shared with you", ""],
    view === "nobackup" && ["nobackup", counts.nobackup, `${plural(counts.nobackup, "has", "have")} no backup owner`, ""],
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
  // The heading's box ticks what is in sight; a login in Favorites and in All counts once.
  const editable = [...new Map(g.sections.flatMap((s) => s.rows).filter((c) => c.canEdit && !c.deletedAt).map((c) => [c.id, c])).values()];
  const selectable = !personal && view !== "trash" && (selecting || rows.some((c) => c.canEdit && !c.deletedAt));
  const selectMode = selecting || checked.size > 0;
  const allChecked = editable.length > 0 && editable.every((c) => checked.has(c.id));
  const hiddenTicks = checked.size - editable.filter((c) => checked.has(c.id)).length;
  const picks = picksOf(facet);
  const deptChoices = useMemo(() => (personal || view === "trash" ? [] : deptCounts(rows)), [rows, personal, view]);
  const companyChoices = useMemo(() => (personal || view === "trash" ? [] : companyCounts(rows)), [rows, personal, view]);
  const suggestions = useMemo(() => (personal || view === "trash" ? [] : suggestFacets(rows, query, nameOf)
    .filter((f) => !picksOf(facet).some((p) => p.kind === f.kind && p.value === f.value))), [rows, query, nameOf, facet, personal, view]);
  // A search inside a picked department still says what it finds elsewhere, so
  // opening on your own department never hides a login you went looking for.
  const outside = useMemo(() => {
    if (personal || view === "trash" || !query.trim() || !facet) return 0;
    const all = listLogins(rows, { view, query, favorites, recents, sort, myEmail, nameOf });
    return Math.max(0, all.sections.reduce((n, sec) => n + sec.rows.length, 0) - shown);
  }, [rows, view, query, favorites, recents, sort, myEmail, nameOf, facet, personal, shown]);
  const suggesting = focused && suggestions.length > 0;
  const rowProps = (c) => ({ cred: c, depts, active: selectedId === c.id, favorite: favorites.has(c.id), now, nameOf, myEmail, done, onOpen,
    selectable, checked: checked.has(c.id), onCheck, onCopyUser, onCopyPassword, onOpenSite, onCopyCode });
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

  function pickFacet(f) { onFacet(withPick(facet, f.kind, f)); onQuery(""); box.current?.focus(); }
  const picker = (kind, choices, all, plural_) => (
    <SearchSelect value={pickOf(facet, kind)?.value || ""} placeholder={all} searchPlaceholder={`Search ${plural_}...`} menuMinWidth={240}
      options={[{ id: "", label: all }, ...choices.map((d) => ({ id: d.value, label: d.value, count: d.count }))]}
      renderOption={(o) => (
        <span style={{ flex: 1, minWidth: 0, display: "flex", gap: 8, justifyContent: "space-between" }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.label}</span>
          {o.id && <span className="cv-dept-n">{o.count}</span>}
        </span>
      )}
      onPick={(id) => onFacet(withPick(facet, kind, id ? { value: id } : null))}
      buttonStyle={{ width: "100%" }} />
  );
  function onSearchKey(e) {
    if (suggesting && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setAt((i) => (e.key === "ArrowDown" ? (i + 1) % suggestions.length : (i <= 0 ? suggestions.length : i) - 1));
    } else if (e.key === "Enter") {
      if (suggesting && suggestions[at]) { e.preventDefault(); pickFacet(suggestions[at]); }
      else if (first) { e.preventDefault(); onOpen(first.id); }
    } else if (e.key === "Escape" && query) { e.stopPropagation(); onQuery(""); }
  }
  const check = selectable && (
    <span className="cv-l-check">
      {editable.length > 0 && <input type="checkbox" className="cv-check" aria-label={allChecked ? "Clear the selection" : "Select every login shown"} checked={allChecked}
        onChange={() => onCheckAll(editable.map((c) => c.id), !allChecked)} />}
    </span>
  );

  return (
    <div className={`cv-one${selectMode ? " is-selecting" : ""}`} data-login-list="">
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
      {/* Department, in sight (Neil, 12/18/2026: "it's weird to hide it all in the ..."):
          the same pick as a department offered under the search box. Company
          beside it only when the logins in sight are at two or more companies. */}
      {deptChoices.length > 1 && <div className="cv-dept-pick" data-dept-pick="">{picker("dept", deptChoices, "All Departments", "departments")}</div>}
      {companyChoices.length > 1 && <div className="cv-dept-pick" data-company-pick="">{picker("company", companyChoices, "All Companies", "companies")}</div>}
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
          <span className="cv-sum-note" data-facet="">{picks.map((p, i) => <Fragment key={p.kind}>{i > 0 && ", "}{FACET_LABEL[p.kind]}: <strong>{p.label}</strong></Fragment>)} - {shown} {plural(shown, "login", "logins")} - <button type="button" className="cv-sum-btn" onClick={() => onFacet(null)}>Clear</button></span>
        )}
        {outside > 0 && (
          <span className="cv-sum-note" data-outside="">{outside} more in {picks.every((p) => p.kind === "dept") ? plural(outside, "another department", "other departments") : "the rest of the list"} - <button type="button" className="cv-sum-btn" onClick={() => onFacet(null)}>Show All</button></span>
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

      {(shown > 0 || (g.locked.length > 0 && view === "all")) && <Head sort={sort} onSort={onSort} check={check} />}

      {g.sections.map((s) => (
        <section key={s.key} data-section={s.key}>
          {s.title && (
            // A department's heading narrows the list to it - the same as picking it under the search box.
            <h3 className="cv-sec">
              {s.dept ? <button type="button" className="cv-sec-btn" title={`Show only ${s.dept}`} onClick={() => onFacet(withPick(facet, "dept", { value: s.dept }))}>{s.title}</button> : s.title}
              {s.key.startsWith("dept:") && <span className="cv-sec-n">{s.rows.length}</span>}
            </h3>
          )}
          {s.rows.map((c) => <Row key={c.id} {...rowProps(c)} />)}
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
                <Cells cred={c} now={now} nameOf={nameOf} locked />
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
