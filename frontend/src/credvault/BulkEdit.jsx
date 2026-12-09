// Passwords - Edit Several (Ankush, 12/08/2026: "I imported the IT passwords
// with one company each; now I need to put them under several, and there is no
// bulk edit"). Tick logins on the list, then Edit: one sheet whose every field
// starts as "Leave As It Is", so only what is set here changes and the rest
// stays as it is on each login. Company and Department use the add form's own
// picker (ScopePicker) and REPLACE each login's companies and departments; its
// people and Access Groups stay. The server sends each login through the
// single edit's own code (POST /credvault/credentials/bulk-update), so the
// activity, the own-department rule and the department head's code are the same.
import { useState } from "react";
import { Modal, PersonSelect } from "../tasks/components";
import { Field, TYPES, TIERS, typeLabel } from "./vaultShared";
import { ROTATION_CHOICES } from "./vaultModel";
import { ScopePicker, useAudienceOptions, sitesFor, splitDept } from "./CredentialForm";

const NO_SITE = "-";       // Location > Not Site Specific ("" is Leave As It Is)
const SHOWN = 4;           // names listed before "and 12 more"

/** What the sheet sends: only the fields that were set. */
export function bulkPatch(f, scopeOn, scope, cos, mode = "replace") {
  const patch = {};
  if (f.tier) patch.tier = f.tier;
  if (f.type) patch.type = f.type;
  if (f.siteId) patch.siteId = f.siteId === NO_SITE ? "" : f.siteId;
  if (f.rotationMax) patch.rotationMax = Number(f.rotationMax);
  if (f.owner) patch.owner = f.owner;
  if (f.backupOwner) patch.backupOwner = f.backupOwner;
  if (scopeOn) {
    patch.scope = scope.map(({ kind, value, level }) => ({ kind, value, level }));
    if (mode === "add") {
      // Added to what each login has: nobody loses it, and its home company and department stay.
      patch.scopeMode = "add";
    } else {
      // The home department and company are the first ones picked, as on the add form.
      const first = scope.find((a) => a.kind === "department");
      const [co, dept] = first ? splitDept(first.value) : ["", ""];
      patch.companyId = co || cos[0] || "";
      if (dept) patch.dept = dept;
    }
  }
  return patch;
}

export default function BulkEditModal({ creds, people = [], sites = [], onClose, onSave }) {
  const optsState = useAudienceOptions();
  const n = creds.length;
  const [cos, setCos] = useState([]);
  // Add (the start: it never takes a login away from anyone) or Replace.
  const [mode, setMode] = useState("add");
  const [rows, setRows] = useState([]);
  const [f, setF] = useState({ tier: "", type: "", siteId: "", rotationMax: "", owner: "", backupOwner: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const scope = rows.filter((a) => a.kind === "company" || a.kind === "department");
  const scopeOn = cos.length > 0;          // a company picked = these logins are being moved
  const errors = !scopeOn ? {} : !cos.length ? { cos: "Pick at least one company." } : !scope.length ? { depts: "Pick at least one department, or All." } : {};
  const dirty = scopeOn || Object.values(f).some(Boolean);
  const names = creds.slice(0, SHOWN).map((c) => c.name).join(", ") + (n > SHOWN ? ` and ${n - SHOWN} more` : "");

  async function save() {
    if (Object.keys(errors).length) { setShowErrors(true); setError("Fix the fields marked in red."); return; }
    setBusy(true); setError("");
    try { await onSave(bulkPatch(f, scopeOn, scope, cos, mode)); }
    catch (e) { setError(e?.detail?.message || e?.message || "Could not update."); setBusy(false); }
  }

  return (
    <Modal title={`Edit ${n} Login${n === 1 ? "" : "s"}`} onClose={onClose} isDirty={dirty} onSave={dirty ? save : undefined} width="clamp(480px, 52vw, 720px)"
      footer={<>
        {error && <span style={{ color: "var(--cv-bad)", fontSize: 13, marginRight: "auto" }} role="status">{error}</span>}
        <button type="button" className="cv-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="cv-btn-dark" onClick={save} disabled={busy || !dirty}>{busy ? "Updating…" : `Update ${n} Login${n === 1 ? "" : "s"}`}</button>
      </>}>
      <div className="cv-root" style={{ gap: 0, animation: "none" }} data-bulk-edit="">
        <div className="cv-form-stack">
          <p className="cv-hint">{names}. Only what you set here changes - everything else stays as it is on each login.</p>
          {/* Company and Department stand first, in sight (Pranshu, 12/09/2026: the "Change" button hid them). */}
          <div className="cv-form-grid" data-bulk-scope="">
            <ScopePicker show="scope" blank="Leave As It Is" value={rows} onChange={setRows} cos={cos} onCos={setCos} errors={showErrors ? errors : {}} optsState={optsState} />
          </div>
          {scopeOn && (<>
            {/* Ankush, 12/08/2026: imported under one company each, now needed under several - so adding is the start. */}
            <div className="cv-segment cv-bulk-mode" role="group" aria-label="What to do with these companies and departments">
              <button type="button" className={`cv-btn${mode === "add" ? " is-on" : ""}`} aria-pressed={mode === "add"} onClick={() => setMode("add")}>Add to What Each Login Has</button>
              <button type="button" className={`cv-btn${mode === "replace" ? " is-on" : ""}`} aria-pressed={mode === "replace"} onClick={() => setMode("replace")}>Replace What Each Login Has</button>
            </div>
            <p className="cv-hint">
              {mode === "add"
                ? "Each login keeps the companies and departments it has and gets these as well. Nobody loses access."
                : "These take the place of the companies and departments on each login, and it moves to the first one picked."}
              {" "}Its people and Access Groups stay either way. <button type="button" className="cv-link" onClick={() => { setRows([]); setCos([]); setShowErrors(false); setError(""); }}>Leave Them as They Are</button>
            </p>
          </>)}
          <div className="cv-form-grid">
            <Field label="Tier">
              <select value={f.tier} onChange={(e) => set("tier", e.target.value)} className="cv-ipt" aria-label="Tier">
                <option value="">Leave As It Is</option>{TIERS.map((t) => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Type">
              <select value={f.type} onChange={(e) => set("type", e.target.value)} className="cv-ipt" aria-label="Type">
                <option value="">Leave As It Is</option>{TYPES.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
              </select>
            </Field>
          </div>
          <div className="cv-form-grid">
            <Field label="Location">
              <select value={f.siteId} onChange={(e) => set("siteId", e.target.value)} className="cv-ipt" aria-label="Location">
                <option value="">Leave As It Is</option>
                <option value={NO_SITE}>Not Site Specific</option>
                {sitesFor(sites, cos).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </Field>
            <Field label="Rotate Every">
              <select value={f.rotationMax} onChange={(e) => set("rotationMax", e.target.value)} className="cv-ipt" aria-label="Rotate every">
                <option value="">Leave As It Is</option>{ROTATION_CHOICES.map((d) => <option key={d} value={d}>{d} Days</option>)}
              </select>
            </Field>
          </div>
          <div className="cv-form-grid">
            <Field label="Owner">
              <PersonSelect value={f.owner} onChange={(v) => set("owner", v || "")} people={people.filter((p) => p.email !== f.backupOwner)} placeholder="Leave As It Is" />
            </Field>
            <Field label="Backup Owner">
              <PersonSelect value={f.backupOwner} onChange={(v) => set("backupOwner", v || "")} people={people.filter((p) => p.email !== f.owner)} placeholder="Leave As It Is" />
            </Field>
          </div>
          <p className="cv-hint">Each login&apos;s own activity shows what changed. Where a single edit would ask for the department head&apos;s code, this asks once for all of them.</p>
        </div>
      </div>
    </Modal>
  );
}
