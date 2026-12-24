import { useState, useEffect, useCallback } from 'react';
import { isBypassing, confirmDiscard, hasDirtyDialog } from './dialogGuard';

// Shared "did this modal get closed with unsaved changes" guard for the many
// hand-rolled modals across Nexus that don't go through one of the module
// Modal wrappers (tasks/components.jsx, investor/lib/ui.jsx,
// asset/components/shared/Modal.jsx, marketing/shared/Modal.jsx - those
// already carry this behavior). An unintentional exit - overlay click,
// Escape, the X button - used to silently discard whatever was typed; with
// `dirty` true, those three now confirm first via UnsavedChangesPrompt
// instead. A form's own footer Cancel button is untouched by this - that's
// still an immediate, deliberate discard.
//
// Usage:
//   const guard = useUnsavedGuard(dirty, onClose, onSave);
//   <div className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) guard.requestClose(); }}>
//     ...
//     <button onClick={guard.requestClose} aria-label="Close" data-nx-asks=""><X/></button>
//   </div>
//   {guard.confirming && <UnsavedChangesPrompt onKeepEditing={guard.keepEditing} onDiscard={onClose} onSave={onSave ? guard.saveAndClose : undefined} saving={guard.saving} />}
//
// `open`: a page that calls this for a popup it is not always showing says
// whether it is up. A closed one must not listen: it answered Escape for
// whatever popup was open instead, and that one asked twice (12/23/2026).
export function useUnsavedGuard(dirty, onClose, onSave, open = true) {
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);

  const requestClose = useCallback(() => {
    // A Discard already confirmed by the app-wide guard (lib/dialogGuard.js)
    // replays the close with isBypassing() set - do not ask twice.
    if (isBypassing()) { onClose(); return; }
    if (dirty) { setConfirming(true); return; }
    // Something typed the form did not count as a change (lib/dialogEdits.js).
    if (hasDirtyDialog()) { confirmDiscard().then((ok) => { if (ok) onClose(); }); return; }
    onClose();
  }, [dirty, onClose]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') requestClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose, open]);

  const keepEditing = useCallback(() => setConfirming(false), []);

  const saveAndClose = useCallback(async () => {
    if (!onSave) { setConfirming(false); onClose(); return; }
    setSaving(true);
    try { await onSave(); } finally { setSaving(false); setConfirming(false); }
  }, [onSave, onClose]);

  return { confirming, saving, requestClose, keepEditing, saveAndClose };
}
