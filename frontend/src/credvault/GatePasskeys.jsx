// Passwords > "..." > Your Passkeys (Neil, 12/11/2026, change 3 of
// https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s): the passkeys that confirm
// it is you in place of the texted code - one row each, the device's name, the
// site, when it was added and last used, and Remove. Add This Device asks for
// a code first (the server will not add one without it). The 11/17 look:
// hairlines between rows, a state in words, no boxes.
import { useEffect, useState } from "react";
import { FingerprintPattern } from "lucide-react";
import { api } from "../api";
import { formatDate } from "../lib/datetime";
import { Modal, ModalHeader } from "./vaultShared";
import { addGatePasskey, cancelled, deviceCanVerify, deviceLabel, forThisSite, markOffered } from "./gatePasskey";

export default function GatePasskeys({ onClose, gated, flash }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [canAdd, setCanAdd] = useState(false);

  const load = () => api.cvPasskeys().then((r) => setList(r?.passkeys || [])).catch((e) => setError(e?.message || "Could not load your passkeys."));
  useEffect(() => { load(); deviceCanVerify().then(setCanAdd); }, []);

  const here = forThisSite(list);
  async function add() {
    setError(""); markOffered();                   // asked here, never offered again after the code
    await gated(async () => {
      setBusy(true);
      try { await addGatePasskey(deviceLabel()); flash?.("Passkey added. Next time, use it in place of the code."); await load(); }
      catch (e) { if (!cancelled(e)) setError(e?.message || "Could not add the passkey."); }
      setBusy(false);
    });
  }
  async function remove(p) {
    setError("");
    try { await api.cvPasskeyRemove(p.id); flash?.(`${p.label} removed.`); await load(); }
    catch (e) { setError(e?.message || "Could not remove it."); }
  }

  return (
    <Modal onClose={onClose} label="Your Passkeys">
      <ModalHeader icon={<FingerprintPattern size={17} />} title="Your Passkeys"
        subtitle="Confirm it's you with a fingerprint, face or device PIN instead of a texted code." />
      {list === null && !error && <p className="cv-hint">Loading…</p>}
      {list && !list.length && <p className="cv-hint">None yet. Add this device and the code step becomes a touch.</p>}
      {list && list.length > 0 && (
        <ul className="cv-pk-list">
          {list.map((p) => (
            <li key={p.id} className="cv-pk-row" data-passkey={p.id}>
              <div>
                <strong>{p.label}</strong>
                <div className="cv-hint">
                  Added {formatDate(p.createdAt)}{p.lastUsedAt ? ` - last used ${formatDate(p.lastUsedAt)}` : " - not used yet"}
                  {here.some((h) => h.id === p.id) ? "" : ` - for ${p.site}`}
                </div>
              </div>
              <button type="button" className="cv-btn" onClick={() => remove(p)} aria-label={`Remove ${p.label}`}>Remove</button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="cv-hint tone-bad" role="alert">{error}</p>}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
        {canAdd && <button type="button" className="cv-btn-dark" onClick={add} disabled={busy}>{busy ? "Waiting…" : "Add This Device"}</button>}
        <button type="button" className="cv-btn" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
