// Credential Vault - the modals (Oct 14 2026 rebuild): add / edit a company
// credential, CSV import, share with someone, request access. Built on the
// Tasks module's Modal (phone sheet, focus, unsaved-changes prompt) and its
// PersonSelect (the curated Nexus People list).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Upload, Download, CheckCircle2, AlertCircle, Share2, Send, Users, Building2, X, Eye, EyeOff, Check, RefreshCw, ChevronDown, ChevronRight } from "lucide-react";
import { api, saveBlob } from "../api";
import { Modal, PersonSelect, PersonMultiSelect, DateField, ChipMultiSelect } from "../tasks/components";
import { Field, PasswordField, TYPES, TIERS, typeLabel } from "./vaultShared";
import { DURATIONS, ROTATION_CHOICES, audienceKey, siteOf, localDay } from "./vaultModel";
import { formatDate, formatTime } from "../lib/datetime";
import { LoadingState } from "../components/AsyncState";
import { useIsMobile } from "../lib/useIsMobile";
import { FIELDS, guessMap, applyMap, validateRows, findDuplicates, toPayload } from "./importModel";

const EMPTY = { name: "", dept: "", type: "Password", tier: "Standard", username: "", secret: "", url: "", note: "", owner: "", backupOwner: "", rotationMax: 90, expiresAt: "", totpSecret: "", clearTotp: false, siteId: "" };
// The department's own audience row. With several companies the key carries the
// company ("co-1:Operations"), the same key the picker's chips use - a plain
// "Operations" beside it listed the department twice (11/13/2026).
const deptAudience = (dept, companyId = "") => (dept ? [{ kind: "department", value: companyId ? `${companyId}:${dept}` : dept, level: "open", label: `Everyone in ${dept}` }] : []);
export const splitDept = (v) => { const s = String(v || ""); const i = s.indexOf(":"); return i < 0 ? ["", s] : [s.slice(0, i), s.slice(i + 1)]; };
const deptName = (a) => splitDept(a.value)[1];
const DAY = 86400000;
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
// Work sites of the companies picked (or every site when none is picked yet).
export const sitesFor = (sites, companyIds) => {
  const ids = (Array.isArray(companyIds) ? companyIds : [companyIds]).filter(Boolean);
  return sites.filter((x) => !ids.length || !x.companyIds?.length || x.companyIds.some((c) => ids.includes(c)));
};

// One load of the form's companies, departments and Access Groups, shared by
// every picker on screen. A failed load says so with Retry (11/13/2026: during
// a dev deploy the form read "No departments set up" when the call had failed).
let optsPromise = null;
let optsAt = 0;
const OPTS_TTL_MS = 60000;   // one load per form, shared by its pickers; a new company shows on the next open
export function useAudienceOptions() {
  const [state, setState] = useState({ opts: { companies: [], departments: [], groups: [] }, loaded: false, error: false });
  const load = useCallback((fresh = false) => {
    if (fresh || !optsPromise || Date.now() - optsAt > OPTS_TTL_MS) { optsPromise = api.cvAudienceOptions(); optsAt = Date.now(); }
    setState((s) => ({ ...s, error: false }));
    optsPromise
      .then((o) => setState({ opts: { companies: o?.companies || [], departments: o?.departments || [], groups: o?.groups || [], me: o?.me || null }, loaded: true, error: false }))
      .catch(() => { optsPromise = null; setState((s) => ({ ...s, loaded: true, error: true })); });
  }, []);
  useEffect(() => { load(); }, [load]);
  return { ...state, retry: () => load(true) };
}

/** Tests only: forget the shared load. */
export function resetAudienceOptions() { optsPromise = null; optsAt = 0; }

function LoadFailed({ onRetry }) {
  return (
    <span className="cv-hint" role="alert" style={{ color: "var(--cv-bad)", display: "inline-flex", alignItems: "center", gap: 8 }}>
      Could not load the companies and departments.
      <button type="button" className="cv-link" onClick={onRetry}><RefreshCw size={12} /> Retry</button>
    </span>
  );
}

const Chip = ({ on, children, onClick, title, disabled = false }) => (
  <button type="button" className={`cv-pick${on ? " is-on" : ""}`} aria-pressed={on} onClick={onClick} title={title} disabled={disabled}>{on && <Check size={11} />}{children}</button>
);

// Company, Department and Access Groups (Pranshu, 11/13/2026): dropdowns.
// Company (several, or All) first; Department (several, or All) opens once a
// company is picked and lists only its departments; Access Groups is optional
// - none picked = everyone in those departments, a group picked keeps it to
// that group's members (only_group rows, vault_access.py). These picks ARE
// who may open the login. `cos` (the companies picked) is the caller's, since
// a company can be picked before any department.
const ALL = "*";
// `show`: "scope" = Company and Department, "groups" = Access Groups, "all" = both
// (the add form puts the groups under More Options).
// Whose department (Ankush, 12/08/2026; routers/credvault._dept_reach): an
// administrator files a login under any department; everyone else only under
// their own and the ones they head (`opts.me.depts`) - other departments are
// not offered. What a login already has stays listed, so an edit keeps it.
// `blank` (Edit Several): the words an untouched picker shows ("Leave As It Is").
// With it neither field is required, and Department stands in its place - saying
// it waits for a company - before one is picked, so both are in sight at once.
export function ScopePicker({ value, onChange, cos, onCos, homeCo = "", errors = {}, optsState, show = "all", blank = "" }) {
  const { opts, error, retry, loaded } = optsState;
  const multi = opts.companies.length > 1;
  const any = opts.me?.anyDept !== false;
  const mine = opts.me?.depts || [];
  const mayFile = (d) => any || mine.some((m) => m.name === d.name && (!m.companyId || !d.companyId || m.companyId === d.companyId));
  const keyOf = audienceKey;
  const has = (a) => value.some((x) => keyOf(x) === keyOf(a));
  const coName = (id) => opts.companies.find((c) => c.id === id)?.name || "";
  const coAud = (id) => ({ kind: "company", value: id, level: "open", label: `Everyone at ${coName(id)}` });
  const dKey = (d) => (multi && d.companyId ? `${d.companyId}:${d.name}` : d.name);
  const deptAud = (d) => ({ kind: "department", value: dKey(d), level: "open", label: `Everyone in ${d.name}${multi && d.companyId ? ` at ${coName(d.companyId)}` : ""}` });
  // A plain "Operations" row (older logins) is the department of the login's own company.
  const coOfRow = (a) => (a.kind === "company" ? a.value : (splitDept(a.value)[0] || homeCo));
  const scopeRow = (a) => a.kind === "company" || a.kind === "department";
  const everyone = value.some((a) => a.kind === "company" && !a.value);
  const deptOn = (d) => has(deptAud(d)) || (multi && d.companyId === homeCo && has({ kind: "department", value: d.name }));
  const companies = opts.companies.filter((c) => any || cos.includes(c.id) || mine.some((m) => !m.companyId || m.companyId === c.id));
  const allIds = companies.map((c) => c.id);
  // All Companies is an administrator's choice only: for anyone else every company
  // they may use picked one by one stays one by one (12/18/2026 - their department
  // at several companies showed an empty box, the All the list does not offer).
  const allCos = any && allIds.length > 1 && allIds.every((id) => cos.includes(id));
  const depts = opts.departments.filter((d) => (!multi || cos.includes(d.companyId)) && (mayFile(d) || deptOn(d)));
  const allDepts = cos.length > 0 && (everyone || cos.every((id) => has(coAud(id))));

  function pickCompanies(next) {
    let ids = next;
    if (next.includes(ALL) && !allCos) ids = allIds;                 // All picked
    else if (allCos && !next.includes(ALL)) ids = [];                 // All removed
    else ids = next.filter((x) => x !== ALL);
    onCos(ids);
    const kept = value.filter((a) => !(scopeRow(a) && a.value && !ids.includes(coOfRow(a))));
    const add = allDepts && !everyone ? ids.filter((id) => !kept.some((a) => a.kind === "company" && a.value === id)).map(coAud) : [];
    onChange([...kept, ...add]);
  }
  function pickDepartments(next) {
    const inScope = (a) => scopeRow(a) && (!a.value || cos.includes(coOfRow(a)) || !multi);
    if (next.includes(ALL) && !allDepts) { onChange([...value.filter((a) => !inScope(a)), ...cos.map(coAud)]); return; }
    if (allDepts && !next.includes(ALL)) { onChange(value.filter((a) => !inScope(a))); return; }
    const rows = depts.filter((d) => next.includes(dKey(d))).map(deptAud);
    onChange([...value.filter((a) => !inScope(a)), ...rows]);
  }
  // Access Groups: those with people in the departments picked (all of them
  // with All departments or none picked), plus any already chosen.
  const pickedDepts = new Set(value.filter((a) => a.kind === "department").map((a) => deptName(a).toLowerCase()));
  const onlyIds = value.filter((a) => a.kind === "only_group").map((a) => a.value);
  const groupOpts = opts.groups.filter((g) => allDepts || !pickedDepts.size || onlyIds.includes(g.id)
    || (g.departments || []).some((d) => pickedDepts.has(d.toLowerCase())));
  function pickGroups(ids) {
    const rows = ids.map((id) => ({ kind: "only_group", value: id, level: "open", label: `Only ${opts.groups.find((g) => g.id === id)?.name || "an Access Group"}` }));
    onChange([...value.filter((a) => a.kind !== "only_group"), ...rows]);
  }
  if (error) return show === "groups" ? null : <LoadFailed onRetry={retry} />;
  const scope = show !== "groups";
  const groups = show !== "scope";
  return (
    <>
      {scope && (
      <Field label="Company" required={!blank} as="div" error={errors.cos}>
        <div className={`cv-pick-box${errors.cos ? " is-error" : ""}`} data-scope="companies">
          {!loaded ? <LoadingState compact label="Loading companies" style={{ padding: "4px 0", minHeight: 0 }} /> : companies.length === 0
            ? <span className="cv-hint">{any ? "No companies set up under Settings > Companies." : "Your profile has no department yet - ask an administrator to set it in People, then add the login."}</span>
            : <ChipMultiSelect value={allCos ? [ALL] : cos} onChange={pickCompanies} placeholder={blank || "Pick a company"} placeholderInk={!!blank} searchPlaceholder="Search companies…"
                options={[...(any && allIds.length > 1 ? [{ id: ALL, label: "All Companies" }] : []), ...companies.map((c) => ({ id: c.id, label: c.name }))]} />}
        </div>
      </Field>
      )}
      {scope && blank && cos.length === 0 && loaded && companies.length > 0 && (
        <Field label="Department" as="div">
          <div className="cv-pick-box" data-scope="departments-waiting"><span className="cv-ipt cv-ipt-off">{blank} - pick a company first</span></div>
        </Field>
      )}
      {cos.length > 0 && (<>
        {scope && (
        <Field label="Department" required={!blank} as="div" error={errors.depts}>
          <div className={`cv-pick-box${errors.depts ? " is-error" : ""}`} data-scope="departments">
            {depts.length === 0
              ? <span className="cv-hint">{any ? <>No departments set up for {cos.length === 1 ? coName(cos[0]) : "these companies"} under Settings &gt; Companies.</> : `Your department is not at ${cos.length === 1 ? coName(cos[0]) : "these companies"}.`}</span>
              : <ChipMultiSelect value={allDepts ? [ALL] : depts.filter(deptOn).map(dKey)} onChange={pickDepartments} placeholder="Pick a department" searchPlaceholder="Search departments…"
                  options={[...(any || allDepts ? [{ id: ALL, label: "All Departments" }] : []), ...depts.map((d) => ({ id: dKey(d), label: `${d.name}${multi && cos.length > 1 && d.companyId ? ` · ${coName(d.companyId)}` : ""}` }))]} />}
            {!any && <span className="cv-hint" style={{ display: "block", marginTop: 4 }} data-own-dept="">You file a login under your own department. An administrator can file it under another one.</span>}
          </div>
        </Field>
        )}
        {groups && opts.groups.length > 0 && (
          <Field label="Access Groups" as="div">
            <div data-scope="groups">
              <ChipMultiSelect value={onlyIds} onChange={pickGroups} options={groupOpts.map((g) => ({ id: g.id, label: g.name }))}
                placeholder="All (optional)" placeholderInk searchPlaceholder="Search Access Groups…" emptyText="No Access Group has people in these departments." />
              <span className="cv-hint" style={{ display: "block", marginTop: 4 }}>
                {onlyIds.length ? "Only members of these groups, in the departments above, can open it." : "None picked = everyone in the departments above. Pick groups to keep it to their members."}
              </span>
            </div>
          </Field>
        )}
      </>)}
    </>
  );
}

// Who may open the credential (Oct 29 2026, vault_access.py): rows of
// company / department / Access Group / person, each openable or view-only.
// `scopeAbove` (the credential form, 11/13/2026): companies and departments
// are picked at the top of the form, so this adds only Access Groups and
// people - and lists every row with its level either way.
export function AudiencePicker({ value, onChange, people, tier, nameOf = (e) => e, companyId = "", scopeAbove = false, optsState }) {
  const own = useAudienceOptions();
  const { opts, error, retry } = optsState || own;
  const [person, setPerson] = useState("");
  const [allGroups, setAllGroups] = useState(false);
  const keyOf = audienceKey;
  const has = (a) => value.some((x) => keyOf(x) === keyOf(a));
  const toggle = (a) => onChange(has(a) ? value.filter((x) => keyOf(x) !== keyOf(a)) : [...value, { level: "open", ...a }]);
  const companyName = (id) => opts.companies.find((c) => c.id === id)?.name || "";
  const pickedCompanies = value.filter((a) => a.kind === "company" && a.value).map((a) => a.value);
  const everyCompany = value.some((a) => a.kind === "company" && !a.value);
  // Departments offered: those of the companies picked above, else of the
  // credential's own company, else every company's. One company in Nexus =
  // plain names; several = "IT · Greens Nexus", stored as "companyId:IT".
  const scopeIds = pickedCompanies.length ? pickedCompanies : companyId ? [companyId] : opts.companies.map((c) => c.id);
  const multi = opts.companies.length > 1;
  const deptRows = opts.departments.filter((d) => !multi || scopeIds.includes(d.companyId));
  const deptAud = (d) => ({ kind: "department", value: multi && d.companyId ? `${d.companyId}:${d.name}` : d.name, label: `Everyone in ${d.name}${multi && d.companyId ? ` at ${companyName(d.companyId)}` : ""}` });
  // A plain "Operations" row (older logins) is the same department as its own company's chip.
  const plainOf = (d) => ({ kind: "department", value: d.name });
  const isOwnPlain = (d, x) => multi && d.companyId === companyId && keyOf(x) === keyOf(plainOf(d));
  const deptOn = (d) => has(deptAud(d)) || value.some((x) => isOwnPlain(d, x));
  const toggleDept = (d) => (deptOn(d)
    ? onChange(value.filter((x) => keyOf(x) !== keyOf(deptAud(d)) && !isOwnPlain(d, x)))
    : toggle(deptAud(d)));
  // Access Groups follow the departments picked (11/13/2026): only the groups
  // whose people work there, plus any already chosen; Show All lists the rest.
  const pickedDepts = new Set(value.filter((a) => a.kind === "department").map((a) => deptName(a).toLowerCase()));
  const groupHas = (g) => has({ kind: "group", value: g.id });
  const shownGroups = allGroups || !pickedDepts.size ? opts.groups
    : opts.groups.filter((g) => groupHas(g) || (g.departments || []).some((d) => pickedDepts.has(d.toLowerCase())));
  return (
    <div className="cv-audience" data-audience-picker="">
      {error && <LoadFailed onRetry={retry} />}
      {!scopeAbove && (<>
        <div className="cv-pick-group">
          <span className="cv-pick-label">Companies</span>
          <div className="cv-pick-row">
            <Chip on={everyCompany} onClick={() => toggle({ kind: "company", value: "", label: "Everyone, every company" })}>All Companies</Chip>
            {opts.companies.map((c) => <Chip key={c.id} on={pickedCompanies.includes(c.id)} onClick={() => toggle({ kind: "company", value: c.id, label: `Everyone at ${c.name}` })}>{c.name}</Chip>)}
          </div>
        </div>
        <div className="cv-pick-group">
          <span className="cv-pick-label">Departments{multi && pickedCompanies.length ? ` at ${pickedCompanies.map(companyName).join(", ")}` : ""}</span>
          <div className="cv-pick-row">
            {!error && deptRows.length === 0 && <span className="cv-hint">No departments set up under Settings &gt; Companies.</span>}
            {deptRows.map((d) => <Chip key={`${d.companyId}:${d.name}`} on={deptOn(d)} onClick={() => toggleDept(d)}>{d.name}{multi && pickedCompanies.length !== 1 && d.companyId ? <span className="cv-pick-sub"> · {companyName(d.companyId)}</span> : null}</Chip>)}
          </div>
        </div>
      </>)}
      {!scopeAbove && opts.groups.length > 0 && (
        <div className="cv-pick-group" data-groups-shown={shownGroups.length}>
          <span className="cv-pick-label">Access Groups{pickedDepts.size && !allGroups ? " in These Departments" : ""}</span>
          <div className="cv-pick-row">
            {shownGroups.length === 0 && <span className="cv-hint">No Access Group has people in the departments picked.</span>}
            {shownGroups.map((g) => <Chip key={g.id} on={groupHas(g)} onClick={() => toggle({ kind: "group", value: g.id, label: g.name })}>{g.name}</Chip>)}
            {pickedDepts.size > 0 && shownGroups.length < opts.groups.length && !allGroups && (
              <button type="button" className="cv-link" onClick={() => setAllGroups(true)}>Show All Groups ({opts.groups.length})</button>
            )}
            {allGroups && pickedDepts.size > 0 && <button type="button" className="cv-link" onClick={() => setAllGroups(false)}>Only These Departments</button>}
          </div>
        </div>
      )}
      <div className="cv-pick-group">
        <span className="cv-pick-label">People</span>
        <PersonSelect value={person} onChange={(v) => { setPerson(""); if (v && !has({ kind: "person", value: v })) onChange([...value, { kind: "person", value: v, level: "open", label: v }]); }} people={people} placeholder="Add a person" />
      </div>
      {value.length === 0 ? <p className="cv-hint">Only the owners, the department head and admins. Pick who else may open it above.</p> : (
        <div className="cv-audience-rows">
          {value.map((a) => (
            <div className="cv-person" key={keyOf(a)} data-audience={keyOf(a)}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                {a.kind === "person" ? <Users size={13} /> : <Building2 size={13} />}
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.kind === "person" ? nameOf(a.value) : a.label}</span>
                {tier === "Critical" && a.kind !== "person" && <span className="cv-chip cv-chip-xs tone-warn" title="Critical: only named people open it">Ignored for Critical</span>}
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <button type="button" className={`cv-chip cv-chip-xs${a.level === "view" ? "" : " tone-ok"}`} style={{ cursor: "pointer", border: "none" }}
                  title={a.level === "view" ? "Sees the login, never the password - click to let them open it" : "Can open the password - click to make it view only"}
                  aria-label={`${a.level === "view" ? "View only" : "Can open"}: ${a.label || a.value}`}
                  onClick={() => onChange(value.map((x) => (keyOf(x) === keyOf(a) ? { ...x, level: x.level === "view" ? "open" : "view" } : x)))}>
                  {a.level === "view" ? <><EyeOff size={11} /> View Only</> : <><Eye size={11} /> Can Open</>}
                </button>
                <button type="button" className="cv-iconbtn is-danger" aria-label={`Remove ${a.label || a.value}`} onClick={() => onChange(value.filter((x) => keyOf(x) !== keyOf(a)))}><X size={13} /></button>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// The companies a login's rows point at - where the Company chips start.
function companiesOf(audiences, homeCo, allIds) {
  if (audiences.some((a) => a.kind === "company" && !a.value)) return allIds;
  const ids = audiences.flatMap((a) => (a.kind === "company" ? [a.value] : a.kind === "department" ? [splitDept(a.value)[0] || homeCo] : []));
  return [...new Set(ids.filter(Boolean))];
}

// What is wrong with the form, field by field (11/13/2026: say what to fix, in red).
export function formErrors(form, { editing, cos, scopeRows }) {
  const e = {};
  if (!form.name.trim()) e.name = "Give the login a name.";
  if (!cos.length) e.cos = "Pick at least one company.";
  else if (!scopeRows.length) e.depts = "Pick at least one department, or All.";
  if (!editing && !form.secret) e.secret = "Enter or generate a password.";
  if (form.url.trim() && !/^https?:\/\/\S+$/i.test(form.url.trim())) e.url = "The link must start with http:// or https:// - for example https://portal.example.com";
  return e;
}

export function CredentialForm({ cred, people, myEmail, nameOf, onClose, onSave, companies = [], sites = [], myCompanyId = "" }) {
  const editing = !!cred;
  const optsState = useAudienceOptions();
  const allIds = useMemo(() => optsState.opts.companies.map((c) => c.id), [optsState.opts.companies]);
  const homeCo = cred?.companyId || myCompanyId || "";
  const [form, setForm] = useState(() => editing
    ? { ...EMPTY, name: cred.name, dept: cred.dept || "", type: cred.type, tier: cred.tier, username: cred.username === "-" ? "" : cred.username, url: cred.url || "", note: cred.note || "", owner: cred.owner || "", backupOwner: cred.backupOwner || "", rotationMax: cred.rotationMax || 90, expiresAt: cred.expiresAt || "", siteId: cred.siteId || "",
      // A credential from before audiences (no rows) is still opened by its own
      // department unless Critical - show that, so saving writes it out as a row.
      audiences: cred.audiences?.length ? cred.audiences : (cred.tier === "Critical" ? [] : deptAudience(cred.dept || "", companies.length > 1 ? homeCo : "")) }
    : { ...EMPTY, owner: myEmail, audiences: [] });
  // The companies picked. A new login starts on the person's own company (or
  // the only one); its departments are theirs to pick.
  const [cos, setCos] = useState(() => (editing ? companiesOf(form.audiences, homeCo, companies.map((c) => c.id)) : (homeCo ? [homeCo] : companies.length === 1 ? [companies[0].id] : [])));
  // A new login starts on the person's own company and department (11/13/2026),
  // else on the only company there is; set once, when the options arrive.
  // What "unchanged" means for Save your changes?: the form as it opened,
  // including the department filled in below - a blank Add Login closed
  // untouched must not ask.
  const [initial, setInitial] = useState(form);
  const started = useRef(editing);
  useEffect(() => {
    if (started.current || !optsState.loaded) return;
    started.current = true;
    const me = optsState.opts.me || {};
    const co = me.companyId || (allIds.length === 1 ? allIds[0] : "");
    if (!co) return;
    setCos([co]);
    if (me.dept && me.companyId === co) {
      const multi = allIds.length > 1;
      const fill = (f) => (f.audiences.length ? f : { ...f, audiences: deptAudience(me.dept, multi ? co : "") });
      setForm(fill);
      setInitial(fill);
    }
  }, [optsState.loaded, optsState.opts.me, allIds]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [more, setMore] = useState(editing);              // More Options: open on an edit, folded on a new login
  const [serverErrors, setServerErrors] = useState({});   // a weak / leaked password or a department that is not theirs, from the server
  const set = (k, v) => { setForm((f) => ({ ...f, [k]: v })); if (serverErrors[k]) setServerErrors((e) => ({ ...e, [k]: "" })); };
  const setAudiences = (v) => set("audiences", v);
  const scopeRows = form.audiences.filter((a) => a.kind === "department" || a.kind === "company");
  const errors = formErrors(form, { editing, cos, scopeRows });
  const shown = { ...(showErrors ? errors : {}), ...Object.fromEntries(Object.entries(serverErrors).filter(([, v]) => v)) };
  const siteChoices = sitesFor(sites, cos);
  // Expires On follows Rotate Every (11/13/2026) until a date is picked by hand.
  const fromLastChange = editing && !form.secret && !!cred.rotatedAt;
  const rotatedFrom = fromLastChange ? new Date(cred.rotatedAt) : new Date();
  const autoExpiry = isoDay(new Date(rotatedFrom.getTime() + form.rotationMax * DAY));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  async function save() {
    if (Object.keys(errors).length) {
      setShowErrors(true); setError("Fix the fields marked in red.");
      requestAnimationFrame(() => document.querySelector("[data-field-error]")?.scrollIntoView?.({ block: "center", behavior: "smooth" }));
      return;
    }
    setSaving(true); setError("");
    // The login's home department and company: the first ones picked (heads, grouping, the list).
    const firstDept = form.audiences.find((a) => a.kind === "department");
    const companyId = (firstDept && splitDept(firstDept.value)[0]) || cos[0] || homeCo;
    const dept = firstDept ? deptName(firstDept) : form.dept;
    try {
      await onSave({ ...form, dept, companyId, url: form.url.trim(), expiresAt: form.expiresAt === autoExpiry ? "" : form.expiresAt,
        customExpiry: form.rotationMax !== 90, audiences: form.audiences.map(({ kind, value, level }) => ({ kind, value, level })) });
    } catch (e) {
      if (e?.detail?.field) {
        setServerErrors({ [e.detail.field]: e.detail.message });
        requestAnimationFrame(() => document.querySelector("[data-field-error]")?.scrollIntoView?.({ block: "center", behavior: "smooth" }));
      }
      setError(e?.detail?.field ? "Fix the fields marked in red." : e?.message || "Could not save."); setSaving(false); return;
    }
    setSaving(false);
  }

  return (
    <Modal title={editing ? "Edit Login" : "Add Login"} onClose={onClose} isDirty={dirty} onSave={save}
      width="clamp(480px, 56vw, 760px)"
      footer={<>
        {error && <span style={{ color: "var(--cv-bad)", fontSize: 13, marginRight: "auto" }} role="status">{error}</span>}
        <button type="button" className="cv-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="cv-btn-dark" onClick={save} disabled={saving}>{saving ? "Saving…" : editing ? "Save Changes" : "Save Login"}</button>
      </>}>
      <div className="cv-root" style={{ gap: 0, animation: "none" }}>
        <div className="cv-form-stack">
          {/* What a login needs, in the order you have it in hand (Ankush, 12/08/2026:
              "adding a password is not clear"): what it is, the username and
              password, where it signs in, whose it is. Everything else has a
              sensible start and waits under More Options. */}
          <div className="cv-form-grid">
          <Field label="Name" required error={shown.name}><input value={form.name} onChange={(e) => set("name", e.target.value)} className={`cv-ipt${shown.name ? " cv-ipt-error" : ""}`} aria-invalid={shown.name ? true : undefined} placeholder="e.g. Stripe Dashboard" autoFocus /></Field>
          <Field label="Username"><input value={form.username} onChange={(e) => set("username", e.target.value)} className="cv-ipt" placeholder="account@…" autoComplete="off" /></Field>
          </div>
          <PasswordField value={form.secret} onChange={(v) => set("secret", v)} required={!editing} error={shown.secret}
            label={editing ? "New Password" : "Password"} placeholder={editing ? "Unchanged if left blank" : "Enter or generate a password"} />
          {editing && form.secret && <p className="cv-hint">Saving a new password counts as a rotation. The current one is kept as the previous password until the next rotation.</p>}
          <Field label="Link" error={shown.url}><input value={form.url} onChange={(e) => set("url", e.target.value)} className={`cv-ipt${shown.url ? " cv-ipt-error" : ""}`} aria-invalid={shown.url ? true : undefined} placeholder="https://…" /></Field>
          <div className="cv-form-grid">
          <ScopePicker show="scope" value={form.audiences} onChange={setAudiences} cos={cos} onCos={(next) => { setCos(next); if (!sitesFor(sites, next).some((x) => x.id === form.siteId)) set("siteId", ""); }}
            homeCo={homeCo} errors={shown} optsState={optsState} />
          </div>
          <button type="button" className="cv-more-opts" aria-expanded={more} onClick={() => setMore((v) => !v)} data-more-options="">
            {more ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />} More Options
            {!more && <span className="cv-more-sum">{typeLabel(form.type)} - {form.tier} - rotates every {form.rotationMax} days - {form.owner && form.owner !== myEmail ? `${nameOf(form.owner)} owns it` : "you own it"}</span>}
          </button>
          {more && (<>
          <ScopePicker show="groups" value={form.audiences} onChange={setAudiences} cos={cos} onCos={setCos} homeCo={homeCo} optsState={optsState} />
          <div className="cv-form-grid">
            <Field label="Type"><select value={form.type} onChange={(e) => set("type", e.target.value)} className="cv-ipt">{TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}</select></Field>
            <Field label="Tier">
              <select value={form.tier} onChange={(e) => set("tier", e.target.value)} className="cv-ipt">{TIERS.map((t) => <option key={t}>{t}</option>)}</select>
            </Field>
          </div>
          {(siteChoices.length > 0 || form.siteId) && (
            <Field label="Location">
              <select value={form.siteId} onChange={(e) => set("siteId", e.target.value)} className="cv-ipt" aria-label="Location">
                <option value="">Not Site Specific</option>
                {siteChoices.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </Field>
          )}
          <Field label={cred?.hasTotp && !form.clearTotp ? "Authenticator Key (set)" : "Authenticator Key"}>
            {cred?.hasTotp && !form.clearTotp ? (
              <div className="cv-form-grid" style={{ alignItems: "center" }}>
                <input value={form.totpSecret} onChange={(e) => set("totpSecret", e.target.value)} className="cv-ipt" placeholder="Unchanged if left blank" {...KEY_BOX} />
                <button type="button" className="cv-btn" onClick={() => set("clearTotp", true)}>Remove Authenticator</button>
              </div>
            ) : (
              <input value={form.totpSecret} onChange={(e) => { set("totpSecret", e.target.value); set("clearTotp", false); }} className="cv-ipt" placeholder="The text under the site's QR code, or the otpauth:// link" {...KEY_BOX} />
            )}
            <p className="cv-hint" style={{ marginTop: 4 }}>For logins with two-step sign-in: whoever can open this login gets the current 6-digit code too, so nobody waits on one person's phone.</p>
          </Field>
          <Field label="Notes"><textarea value={form.note} onChange={(e) => set("note", e.target.value)} className="cv-ipt" placeholder="Recovery hints, who to call, what this login is for. Shown only to people who can open the password." /></Field>
          <div className="cv-form-grid">
            <Field label="Rotate Every" as="div">
              <div className="cv-segment">
                {ROTATION_CHOICES.map((d) => <button key={d} type="button" className={`cv-btn${form.rotationMax === d ? " is-on" : ""}`} onClick={() => set("rotationMax", d)}>{d}d</button>)}
              </div>
            </Field>
            <Field label="Expires On" as="div">
              <div data-expires={form.expiresAt || autoExpiry}>
                <DateField value={form.expiresAt || autoExpiry} onChange={(v) => set("expiresAt", v || "")} placeholder="MM/DD/YYYY" title="Follows Rotate Every - pick a date to set your own" />
              </div>
              <span className="cv-hint" style={{ display: "block", marginTop: 4 }}>
                {form.expiresAt && form.expiresAt !== autoExpiry
                  ? <>Your own date. <button type="button" className="cv-link" onClick={() => set("expiresAt", "")}>Follow Rotate Every</button></>
                  : `${form.rotationMax} days from ${fromLastChange ? "the last change" : "today"}.`}
              </span>
            </Field>
          </div>
          <div className="cv-form-grid">
            <Field label="Owner">
              <PersonSelect value={form.owner} onChange={(v) => set("owner", v || myEmail)} people={people} placeholder="Choose the owner" />
            </Field>
            <Field label="Backup Owner">
              <PersonSelect value={form.backupOwner} onChange={(v) => set("backupOwner", v || "")} people={people.filter((p) => p.email !== form.owner)} placeholder="Nobody" />
            </Field>
          </div>
          <Field label="Who Can Access" as="div">
            <AudiencePicker value={form.audiences} onChange={setAudiences} people={people} tier={form.tier} nameOf={nameOf} companyId={cos[0] || homeCo} scopeAbove optsState={optsState} />
          </Field>
          <p className="cv-hint">
            {form.tier === "Critical"
              ? "Critical: only the owners, the department head, admins and the people named above open it. Everyone else asks, and the owner (or the head, or an admin) approves timed access."
              : "Everyone else with Passwords can see that this login exists and ask for timed access. The department's head and backup head manage it along with the owners."}
          </p>
          </>)}
        </div>
      </div>
    </Modal>
  );
}

// ── Import (Oct 29 2026): the Excel sheet people actually have ─────────────
// Four steps: pick the file (.xlsx, .xls or .csv), match its columns to our
// fields (guessed from the headers, corrected on screen), review - what is
// missing, what the vault already holds, the department to fall back to, a
// backup owner and who can open them - then the result, with a nudge to
// retire the spreadsheet. Passwords stay in the browser until Import.
const STEP_TITLES = ["Choose the File", "Match the Columns", "Review", "Done"];

export function ImportWizard({ depts, sites = [], departments = [], people, myEmail, existing = [], nameOf = (e) => e, onClose, onImport }) {
  const touch = useIsMobile("(hover: none) and (pointer: coarse)");
  const [step, setStep] = useState(0);
  const [file, setFile] = useState(null);
  const [sheet, setSheet] = useState(null);            // { headers: [], rows: [[]] , sheets: [names], name }
  const [map, setMap] = useState({});
  const [defaultDept, setDefaultDept] = useState(depts[0] || "");
  const [backupOwner, setBackupOwner] = useState("");
  // Who opens them (11/13/2026: the sheet said Operations and nothing else
  // could be picked until after the import): each login's own department,
  // plus anyone picked here - departments, companies, groups, people.
  const [ownDept, setOwnDept] = useState(true);
  const [extra, setExtra] = useState([]);
  const [siteId, setSiteId] = useState("");
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState("");
  const [skipDups, setSkipDups] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const fileRef = useRef(null);
  useEffect(() => { api.cvAudienceOptions().then((o) => { setCompanies(o?.companies || []); setCompanyId((o?.companies || [])[0]?.id || ""); }).catch(() => {}); }, []);

  async function readFile(f) {
    setError("");
    try {
      const XLSX = await import("xlsx");
      const wb = XLSX.read(await f.arrayBuffer(), { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const grid = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", blankrows: false });
      if (!grid.length) { setError("The sheet is empty."); return; }
      const headers = grid[0].map((h) => String(h ?? "").trim());
      setSheet({ headers, rows: grid.slice(1), name: wb.SheetNames[0], sheets: wb.SheetNames.length });
      setMap(guessMap(headers));
      setFile(f);
      setStep(1);
    } catch { setError("Could not read that file. Save it as .xlsx or .csv and try again."); }
  }
  const mapped = useMemo(() => (sheet ? applyMap(sheet.rows, map) : []), [sheet, map]);
  const reviewed = useMemo(() => findDuplicates(validateRows(mapped, { defaultDept, companies, departments }), existing), [mapped, defaultDept, companies, departments, existing]);
  const [templateBusy, setTemplateBusy] = useState(false);
  async function downloadTemplate() {
    setTemplateBusy(true); setError("");
    try { const { blob, filename } = await api.cvImportTemplate(); saveBlob(blob, filename || "passwords-import-template.xlsx"); }
    catch (e) { setError(e?.message || "Could not download the template."); }
    setTemplateBusy(false);
  }
  const ready = reviewed.filter((r) => r.ok && !(skipDups && r.duplicateOf));
  const dups = reviewed.filter((r) => r.duplicateOf);
  const bad = reviewed.filter((r) => !r.ok);
  const mapOk = map.name != null && map.secret != null;

  async function run() {
    setBusy(true); setError("");
    try {
      const res = await onImport(ready.map((r) => toPayload(r, { backupOwner, ownDept, audiences: extra, companyId, siteId })));
      setResult({ imported: res?.imported || 0, skipped: res?.skipped || 0, sent: ready.length, bad: bad.length, dups: skipDups ? dups.length : 0, refused: res?.refused || [] });
      setStep(3);
    } catch (e) { setError(e?.message || "Import failed."); }
    setBusy(false);
  }
  const Steps = (
    <div className="cv-steps" aria-label="Steps">
      {STEP_TITLES.map((t, i) => [i > 0 && <span key={`s${i}`} className="cv-step-sep" aria-hidden="true">-</span>,
        <span key={t} className={`cv-step${i === step ? " is-on" : i < step ? " is-done" : ""}`} aria-current={i === step ? "step" : undefined}>{i < step && <CheckCircle2 size={13} aria-hidden="true" />}{i + 1}. {t}</span>])}
    </div>
  );
  return (
    <Modal title="Import Logins From a Spreadsheet" onClose={onClose} isDirty={step > 0 && step < 3} width="clamp(560px, 64vw, 920px)"
      footer={<>
        {error && <span style={{ color: "var(--cv-bad)", fontSize: 13, marginRight: "auto" }}>{error}</span>}
        {step === 3 ? <button data-nx-keeps="" type="button" className="cv-btn-dark" onClick={onClose}>Done</button> : (<>
          <button type="button" className="cv-btn" onClick={onClose}>Cancel</button>
          {step > 0 && <button type="button" className="cv-btn" onClick={() => setStep(step - 1)}>Back</button>}
          {step === 1 && <button type="button" className="cv-btn-dark" onClick={() => setStep(2)} disabled={!mapOk}>Review {mapped.length} Row{mapped.length === 1 ? "" : "s"}</button>}
          {step === 2 && <button type="button" className="cv-btn-dark" onClick={run} disabled={busy || !ready.length}>{busy ? "Importing…" : `Import ${ready.length} Login${ready.length === 1 ? "" : "s"}`}</button>}
        </>)}
      </>}>
      <div className="cv-root cv-form-stack" style={{ animation: "none" }}>
        {Steps}
        {step === 0 && (
          <div className="cv-drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) readFile(f); }}>
            <Upload size={26} style={{ opacity: .5 }} />
            {/* A touch screen has nothing to drop from (11/15/2026 phone pass). */}
            <strong>{touch ? "Choose your password spreadsheet" : "Drop your password spreadsheet here"}</strong>
            <span className="cv-hint">Best: the template - its Company column lists your companies and Department only that company&apos;s departments. Any other Excel (.xlsx, .xls) or CSV works too; you match its columns on the next step. The first sheet is read; passwords stay in your browser until you click Import.</span>
            <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
              <button type="button" className="cv-btn" onClick={downloadTemplate} disabled={templateBusy}><Download size={14} /> {templateBusy ? "Preparing…" : "Download the Template"}</button>
              <button type="button" className="cv-btn-dark" onClick={() => fileRef.current?.click()}><Upload size={14} /> Choose File</button>
            </span>
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" onChange={(e) => { const f = e.target.files?.[0]; if (f) readFile(f); e.target.value = ""; }} style={{ display: "none" }} />
          </div>
        )}
        {step === 1 && sheet && (<>
          <p className="cv-hint"><b>{file?.name}</b> · sheet "{sheet.name}"{sheet.sheets > 1 ? ` (first of ${sheet.sheets})` : ""} · {sheet.rows.length} row{sheet.rows.length === 1 ? "" : "s"}. Say which column holds what; Name and Password are needed.</p>
          <div className="cv-map">
            {FIELDS.map((f) => (
              <label key={f.key} className="cv-map-row">
                <span className="cv-map-label">{f.label}{f.required && <span style={{ color: "var(--cv-bad)" }}> *</span>}</span>
                <select className="cv-ipt" value={map[f.key] ?? ""} onChange={(e) => setMap((m) => { const n = { ...m }; if (e.target.value === "") delete n[f.key]; else n[f.key] = Number(e.target.value); return n; })} aria-label={`Column for ${f.label}`}>
                  <option value="">{f.required ? "- choose a column -" : "- not in the sheet -"}</option>
                  {sheet.headers.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                </select>
                <span className="cv-map-sample">{map[f.key] != null ? String(sheet.rows[0]?.[map[f.key]] ?? "") : ""}</span>
              </label>
            ))}
          </div>
        </>)}
        {step === 2 && (<>
          <div className="cv-form-grid">
            <Field label="Department When the Sheet Has None">
              <select value={defaultDept} onChange={(e) => setDefaultDept(e.target.value)} className="cv-ipt">
                <option value="">- none -</option>{depts.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </Field>
            <Field label="Backup Owner for Every Login">
              <PersonSelect value={backupOwner} onChange={(v) => setBackupOwner(v || "")} people={people.filter((p) => p.email !== myEmail)} placeholder="Nobody" />
            </Field>
          </div>
          <div className="cv-form-grid">
            {companies.length > 1 && (
              <Field label="Company">
                <select value={companyId} onChange={(e) => { setCompanyId(e.target.value); if (!sitesFor(sites, e.target.value).some((x) => x.id === siteId)) setSiteId(""); }} className="cv-ipt" aria-label="Company">{companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
              </Field>
            )}
            {sitesFor(sites, companyId).length > 0 && (
              <Field label="Location for Every Login">
                <select value={siteId} onChange={(e) => setSiteId(e.target.value)} className="cv-ipt" aria-label="Location for every login">
                  <option value="">Not Site Specific</option>
                  {sitesFor(sites, companyId).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </Field>
            )}
          </div>
          <Field label="Who Can Open Them">
            <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, fontSize: 13 }}>
              <input type="checkbox" checked={ownDept} onChange={(e) => setOwnDept(e.target.checked)} /> Everyone in each login's own department
            </label>
            <AudiencePicker value={extra} onChange={setExtra} people={people} nameOf={nameOf} companyId={companyId} />
          </Field>
          <p className="cv-hint">You own every imported login.{!ownDept && !extra.length ? " Nobody else is picked, so only you, the department heads and admins open them." : ""} Change the owner, audience or tier on any of them afterwards.</p>
          <div className="cv-import-summary">
            <span className="cv-chip tone-ok"><CheckCircle2 size={12} /> {ready.length} ready</span>
            {dups.length > 0 && (
              <label className="cv-chip tone-warn" style={{ cursor: "pointer", gap: 6 }}>
                <input type="checkbox" checked={skipDups} onChange={(e) => setSkipDups(e.target.checked)} style={{ margin: 0 }} /> skip {dups.length} already in Passwords
              </label>
            )}
            {bad.length > 0 && <span className="cv-chip tone-bad"><AlertCircle size={12} /> {bad.length} will be left out</span>}
          </div>
          <div className="cv-list" style={{ maxHeight: 300, overflowY: "auto" }}>
            {reviewed.map((r) => (
              <div key={r.line} className="cv-row" style={{ gridTemplateColumns: "22px minmax(0,1fr) auto", borderTop: "none", borderBottom: "1px solid var(--line)" }} data-import-row={r.line}>
                {r.ok && !(skipDups && r.duplicateOf) ? <CheckCircle2 size={15} style={{ color: "var(--cv-ok)" }} /> : <AlertCircle size={15} style={{ color: r.ok ? "var(--cv-warn)" : "var(--cv-bad)" }} />}
                <div className="cv-row-main">
                  <div className="cv-name"><span>{r.name || <i style={{ color: "var(--text-muted)" }}>no name</i>}</span>{r.tier !== "Standard" && <span className="cv-chip cv-chip-xs">{r.tier}</span>}</div>
                  <div className="cv-sub">{[r.dept, r.username, siteOf(r.url)].filter(Boolean).join(" · ") || "-"}</div>
                </div>
                <span className="cv-hint" style={{ textAlign: "right" }}>
                  {r.problems.join(", ")}{r.duplicateOf ? `${r.problems.length ? " · " : ""}already in Passwords as ${r.duplicateOf.name}` : ""}
                </span>
              </div>
            ))}
          </div>
        </>)}
        {step === 3 && result && (
          <div className="cv-empty" style={{ padding: "28px 20px" }}>
            <CheckCircle2 size={34} style={{ color: "var(--cv-ok)", display: "block", margin: "0 auto 10px" }} />
            <strong>{result.imported} login{result.imported === 1 ? "" : "s"} imported</strong>
            {result.skipped + result.dups > 0 ? `${result.skipped + result.dups} already in Passwords were skipped. ` : ""}{result.bad > 0 ? `${result.bad} row${result.bad === 1 ? "" : "s"} had no name, password or department and were left out. ` : ""}
            {result.refused.length > 0 && (
              <div className="cv-callout tone-warn" style={{ marginTop: 12, textAlign: "left" }} data-import-refused="">
                <span><b>{result.refused.length} left out:</b> {result.refused.map((r) => `${r.name} (${r.reason})`).join("; ")}.</span>
              </div>
            )}
            <p className="cv-hint" style={{ marginTop: 12 }}>They are on the list now, owned by you{backupOwner ? ` with ${nameOf(backupOwner)} as backup` : ""}. The spreadsheet can go: delete it, and tell the team Passwords is the place from now on.</p>
          </div>
        )}
      </div>
    </Modal>
  );
}

// How long (Oct 29 2026): the presets, or a custom end date and hour -
// shares often run "from now until the project ends".
export function DurationPicker({ value, onChange }) {
  const [mode, setMode] = useState(value?.custom ? "custom" : "preset");
  const [day, setDay] = useState(value?.day || "");
  const [hour, setHour] = useState(value?.hour ?? 17);
  const pick = (x) => { setMode("preset"); onChange({ key: x.key, ms: x.ms, label: x.label }); };
  function custom(d = day, h = hour) {
    setDay(d); setHour(h); setMode("custom");
    const end = localDay(d);
    if (!end) { onChange(null); return; }
    const at = end + h * 3600000;
    const ms = at - Date.now();
    onChange(ms > 60000 ? { key: "custom", custom: true, day: d, hour: h, ms, label: `Until ${formatDate(new Date(at))} ${formatTime(new Date(at))}` } : null);
  }
  return (
    <div>
      <div className="cv-segment">
        {DURATIONS.map((x) => <button key={x.key} type="button" className={`cv-btn${mode === "preset" && value?.key === x.key ? " is-on" : ""}`} onClick={() => pick(x)}>{x.label}</button>)}
        <button type="button" className={`cv-btn${mode === "custom" ? " is-on" : ""}`} onClick={() => custom()}>Until a Date</button>
      </div>
      {mode === "custom" && (
        <div className="cv-form-grid" style={{ marginTop: 8 }}>
          <DateField value={day} onChange={(v) => custom(v || "", hour)} placeholder="MM/DD/YYYY" noPast title="Last day of access" />
          <select className="cv-ipt" value={hour} onChange={(e) => custom(day, Number(e.target.value))} aria-label="Ends at">
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{h === 0 ? "12:00 AM" : h < 12 ? `${h}:00 AM` : h === 12 ? "12:00 PM" : `${h - 12}:00 PM`}</option>)}
          </select>
        </div>
      )}
      {mode === "custom" && !value && day && <p className="cv-hint" style={{ marginTop: 6 }}>Pick a day and hour in the future.</p>}
    </div>
  );
}

// Share (Oct 29 2026; reworked 11/13/2026): Company and Department (both
// optional, several or All - All departments = everyone at those companies),
// people in Nexus, and people OUTSIDE Nexus by email (vault_external.py: an
// email link + a one-time code, 7 days at most), all for the same time.
const SEVEN_DAYS = 7 * 86400000;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export function ShareModal({ cred, people, nameOf, onClose, onSubmit }) {
  const optsState = useAudienceOptions();
  const { opts } = optsState;
  const [emails, setEmails] = useState([]);
  const [cos, setCos] = useState([]);
  const [deptKeys, setDeptKeys] = useState([]);           // "companyId:Name" (several companies) or "Name", or ALL
  const [outside, setOutside] = useState([{ email: "", phone: "" }]);
  const [dur, setDur] = useState({ key: "4h", ms: 14400000, label: "4 Hours" });
  const [busy, setBusy] = useState(false);
  const multi = opts.companies.length > 1;
  const allIds = opts.companies.map((c) => c.id);
  const allCos = allIds.length > 1 && allIds.every((id) => cos.includes(id));
  const coName = (id) => opts.companies.find((c) => c.id === id)?.name || "";
  const depts = opts.departments.filter((d) => !multi || cos.includes(d.companyId));
  const dKey = (d) => (multi && d.companyId ? `${d.companyId}:${d.name}` : d.name);
  const allDepts = deptKeys.includes(ALL);
  const out = outside.map((x) => ({ email: x.email.trim().toLowerCase(), phone: x.phone.trim() })).filter((x) => x.email);
  const badOut = out.filter((x) => !EMAIL_RE.test(x.email));
  const tooLong = out.length > 0 && dur && dur.ms > SEVEN_DAYS;
  const picked = emails.length + (allDepts ? cos.length : deptKeys.length) + out.length;
  const ready = picked > 0 && dur && !badOut.length && !tooLong;
  function pickCompanies(next) {
    const ids = next.includes(ALL) && !allCos ? allIds : allCos && !next.includes(ALL) ? [] : next.filter((x) => x !== ALL);
    setCos(ids);
    setDeptKeys((k) => k.filter((x) => x === ALL || !multi || ids.includes(x.split(":")[0])));
  }
  function pickDepartments(next) {
    setDeptKeys(next.includes(ALL) && !allDepts ? [ALL] : allDepts && next.includes(ALL) ? next.filter((x) => x !== ALL) : next);
  }
  async function go() {
    if (!ready) return;
    setBusy(true);
    try {
      await onSubmit({ recipients: emails, departments: allDepts ? [] : deptKeys, companies: allDepts ? cos : [],
        externals: out, durationMs: dur.ms, durationLabel: dur.label });
    } finally { setBusy(false); }
  }
  return (
    <Modal title="Share Access" onClose={onClose} isDirty={picked > 0} onSave={ready ? go : undefined} width="clamp(480px, 52vw, 700px)"
      footer={<>
        <button type="button" className="cv-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="cv-btn-dark" onClick={go} disabled={!ready || busy}><Share2 size={14} /> {busy ? "Sharing…" : "Share"}</button>
      </>}>
      <div className="cv-root" style={{ gap: 14, animation: "none" }}>
        <p className="cv-hint" style={{ marginTop: -4 }}>{cred.name} · {cred.dept}</p>
        {optsState.error ? <LoadFailed onRetry={optsState.retry} /> : (<>
          <div className="cv-form-grid">
            <Field label="Company (Optional)" as="div">
              <div data-share="companies">
                <ChipMultiSelect value={allCos ? [ALL] : cos} onChange={pickCompanies} placeholder="Pick companies" searchPlaceholder="Search companies…"
                  options={[...(allIds.length > 1 ? [{ id: ALL, label: "All Companies" }] : []), ...opts.companies.map((c) => ({ id: c.id, label: c.name }))]} />
              </div>
            </Field>
            <Field label="Department (Optional)" as="div">
              <div data-share="departments">
                {cos.length === 0 && multi
                  ? <span className="cv-hint">Pick a company first.</span>
                  : <ChipMultiSelect value={deptKeys} onChange={pickDepartments} placeholder="Pick departments" searchPlaceholder="Search departments…"
                      options={[{ id: ALL, label: "All Departments" }, ...depts.map((d) => ({ id: dKey(d), label: `${d.name}${multi && cos.length > 1 ? ` · ${coName(d.companyId)}` : ""}` }))]} />}
              </div>
            </Field>
          </div>
        </>)}
        <Field label="People"><PersonMultiSelect value={emails} onChange={(v) => setEmails(v || [])} people={people} placeholder="Add people" /></Field>
        <Field label="People Outside Nexus (Optional)" as="div">
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }} data-share="outside">
            {outside.map((x, i) => (
              <div key={i} className="cv-outside-row">
                <input className={`cv-ipt${x.email.trim() && !EMAIL_RE.test(x.email.trim()) ? " cv-ipt-error" : ""}`} type="email" placeholder="name@company.com"
                  aria-label={`Outside email ${i + 1}`} value={x.email} autoComplete="off"
                  onChange={(e) => setOutside((o) => o.map((y, j) => (j === i ? { ...y, email: e.target.value } : y)))} />
                <input className="cv-ipt" type="tel" placeholder="Mobile for a text code (optional)" aria-label={`Outside mobile ${i + 1}`} value={x.phone} autoComplete="off"
                  onChange={(e) => setOutside((o) => o.map((y, j) => (j === i ? { ...y, phone: e.target.value } : y)))} />
                <button type="button" className="cv-iconbtn is-danger" aria-label={`Remove outside person ${i + 1}`}
                  onClick={() => setOutside((o) => (o.length === 1 ? [{ email: "", phone: "" }] : o.filter((_, j) => j !== i)))}><X size={13} /></button>
              </div>
            ))}
            <button type="button" className="cv-link" style={{ alignSelf: "flex-start" }} onClick={() => setOutside((o) => [...o, { email: "", phone: "" }])}>+ Add Another</button>
            {badOut.length > 0 && <span className="cv-field-error">{badOut.map((x) => x.email).join(", ")} - not an email address.</span>}
          </div>
        </Field>
        <Field label="For"><DurationPicker value={dur} onChange={setDur} /></Field>
        {tooLong && <span className="cv-field-error">A share with someone outside Nexus lasts 7 days at most - pick a shorter time.</span>}
        <div className="cv-callout">
          <span>People in Nexus see it on their own list {dur ? (dur.custom ? dur.label.toLowerCase() : `for ${dur.label.toLowerCase()}`) : ""}, then it leaves their list; they need the Passwords grant, and each gets a bell.
            {out.length > 0 && <> People outside Nexus get an email link; they see the username, link and password only after a one-time code we send them, and only until it ends. When it ends, you and the department head are asked to change the password.</>}
            {cred.tier === "Critical" && out.length > 0 && <> This is a Critical login: sharing it outside needs a Super Administrator&apos;s code.</>}
          </span>
        </div>
      </div>
    </Modal>
  );
}

// The authenticator key is drawn as dots like a password (12/01/2026): it
// makes every code the login will ever need, so it is worth more than one.
const KEY_BOX = { autoComplete: "off", spellCheck: false, "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "", style: { WebkitTextSecurity: "disc" } };

export function RequestModal({ cred, nameOf, onClose, onSubmit }) {
  const [d, setD] = useState({ key: "4h", ms: 14400000, label: "4 Hours" });
  const [busy, setBusy] = useState(false);
  async function go() { if (!d) return; setBusy(true); try { await onSubmit(d.ms, d.label); } finally { setBusy(false); } }
  return (
    <Modal title="Request Access" onClose={onClose} width="clamp(420px, 40vw, 560px)"
      footer={<>
        <button type="button" className="cv-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="cv-btn-dark" onClick={go} disabled={busy || !d}><Send size={14} /> {busy ? "Sending…" : "Send Request"}</button>
      </>}>
      <div className="cv-root" style={{ gap: 14, animation: "none" }}>
        <p className="cv-hint" style={{ marginTop: -4 }}>{cred.name} · {cred.dept} · owned by {nameOf(cred.owner)}</p>
        <Field label="For"><DurationPicker value={d} onChange={setD} /></Field>
        <div className="cv-callout"><span>{nameOf(cred.owner)} or an admin approves this. You get a bell notification when they decide, and the password shows here {d ? `for ${d.custom ? "as long as you asked" : d.label.toLowerCase()} from then` : "once they do"}.</span></div>
      </div>
    </Modal>
  );
}
