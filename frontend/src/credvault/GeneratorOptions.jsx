// Passwords - what PasswordField (vaultShared.jsx) draws under the box
// (12/01/2026): the strength of what is typed, live, as one quiet line of
// colored words, and - once Generate is pressed - the generator's options.
// Changing an option makes a new password at once. Words and plain
// controls only: no meter, no boxes (Neil, 11/17/2026).
import { FS } from "../lib/typeScale";
import { LENGTH, SEPARATORS, WORD_COUNT, passwordStrength } from "./generator";

const STRENGTH = { strong: ["ok", "Strong"], fair: ["warn", "Fair"], weak: ["bad", "Weak"] };

/** "Strength: Strong" - the server's own rule (generator.passwordStrength). */
export function StrengthLine({ value }) {
  if (!value) return null;
  const s = passwordStrength(value);
  const [tone, word] = STRENGTH[s];
  return (
    <p className="cv-hint" style={{ marginTop: 4 }} aria-live="polite" data-strength={s}>
      Strength: <span className={`tone-${tone}`} style={{ fontWeight: 600 }}>{word}</span>
      {s !== "strong" && " - 12 or more characters mixing capitals, numbers and symbols reads Strong."}
    </p>
  );
}

const row = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 18px", marginTop: 8, fontSize: FS.label, color: "var(--text-secondary)" };
const inline = { display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" };
const KINDS = [["password", "Password"], ["passphrase", "Passphrase"]];
const SETS = [["letters", "Letters"], ["numbers", "Numbers"], ["symbols", "Symbols"]];

/** Password or Passphrase, its length, and what goes in it. */
export function GeneratorOptions({ value: o, onChange }) {
  const set = (k, v) => onChange({ ...o, [k]: v });
  const phrase = o.kind === "passphrase";
  const range = phrase ? WORD_COUNT : LENGTH;
  const n = phrase ? o.words : o.length;
  const on = SETS.filter(([k]) => o[k]).length;
  return (
    <div role="group" aria-label="Generator Options" style={row} data-generator={o.kind}>
      <div className="cv-segment" style={{ gridTemplateColumns: "auto auto" }}>
        {KINDS.map(([k, label]) => (
          <button key={k} type="button" className={`cv-btn${o.kind === k ? " is-on" : ""}`} aria-pressed={o.kind === k}
            style={{ padding: "5px 12px" }} onClick={() => set("kind", k)}>{label}</button>
        ))}
      </div>
      <label style={{ ...inline, flex: "1 1 180px" }}>
        <span style={{ minWidth: 70 }}>{phrase ? "Words" : "Length"} <b style={{ color: "var(--text-primary)" }}>{n}</b></span>
        <input type="range" min={range.min} max={range.max} value={n} style={{ flex: 1, accentColor: "var(--wk-brand)" }}
          aria-label={phrase ? "Number of Words" : "Length"} onChange={(e) => set(phrase ? "words" : "length", Number(e.target.value))} />
      </label>
      {phrase ? (
        <label style={inline}>
          Separator
          <select className="cv-ipt" style={{ width: "auto", padding: "4px 24px 4px 8px" }} value={o.separator} onChange={(e) => set("separator", e.target.value)}>
            {SEPARATORS.map(([s, label]) => <option key={label} value={s}>{label}</option>)}
          </select>
        </label>
      ) : SETS.map(([k, label]) => (
        // The last kind switched on stays on: a password needs something in it.
        <label key={k} style={inline}>
          <input type="checkbox" className="cv-check" checked={!!o[k]} disabled={o[k] && on === 1} onChange={(e) => set(k, e.target.checked)} />
          {label}
        </label>
      ))}
    </div>
  );
}
