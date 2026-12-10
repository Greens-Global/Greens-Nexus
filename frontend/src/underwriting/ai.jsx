// Underwriting's AI helpers on screen. They are DORMANT until Nexus AI is on
// (`me.ai`, from GET /underwriting/me - backend/underwriting_ai.py): until
// then each one is a single quiet line that says so, never a dead button.
// When it is on, each returns a DRAFT - a person reads it and keeps what they
// want; nothing is written into a deal by itself, and what is kept goes
// through the model's own update, so Undo brings back what was there.
//
// The model never does the math: `dealFacts` hands it the figures the engine
// already worked out, in words.
import { useState } from 'react';
import { Sparkles } from 'lucide-react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { FS } from '../lib/typeScale';
import { uid } from './engine/defaults';
import { dealFacts } from './facts';
import { BODY, ERR, H3, HINT, problemOf } from './lib';

/** The dormant line. `children` names what would be done ("Drafting the thesis with AI"). */
export function AiOff({ children, style }) {
  return (
    <div style={{ ...HINT, display: 'flex', gap: 6, alignItems: 'center', ...style }} data-testid="uw-ai-off"
      title="This turns on when Nexus AI is connected. Until then nothing is sent anywhere.">
      <Sparkles size={13} aria-hidden="true" />
      <span>{children} is not connected yet. It turns on with Nexus AI.</span>
    </div>
  );
}

/** The button when AI is on, the dormant line when it is not. Nothing at all for someone who cannot edit. */
export function AiAction({ me, label, off, onRun, busy = false }) {
  if (!me?.canEdit) return null;
  if (!me.ai) return <AiOff>{off}</AiOff>;
  return (
    <button type="button" className="secondary-btn" onClick={onRun} disabled={busy} data-testid="uw-ai-run">
      <Sparkles size={15} aria-hidden="true" />{busy ? 'Working...' : label}
    </button>
  );
}

/** Draft Thesis and Questions: runs once it opens, shows the draft, keeps only what is picked. */
export function MemoSheet({ deal, model, result, update, toastOk, onClose }) {
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [keep, setKeep] = useState({});
  const run = async () => {
    setBusy(true); setErr('');
    try {
      const out = await api.uwAiMemo(dealFacts({ deal, model, result }));
      setDraft(out);
      setKeep(Object.fromEntries((out.questions || []).map((_, i) => [`q${i}`, true])));
    } catch (e) { setErr(problemOf(e, 'The draft could not be written.')); } finally { setBusy(false); }
  };
  const keepThesis = (mode) => {
    update((m) => { m.thesis = mode === 'add' && m.thesis.trim() ? `${m.thesis.trim()}\n\n${draft.thesis}` : draft.thesis; });
    toastOk?.('Thesis updated. Undo brings back what was there.');
  };
  const rows = draft ? [...(draft.questions || []).map((t, i) => ({ key: `q${i}`, text: t })), ...(draft.risks || []).map((t, i) => ({ key: `r${i}`, text: t, risk: true }))] : [];
  const picked = rows.filter((r) => keep[r.key]);
  const addPicked = () => {
    update((m) => { for (const r of picked) m.checklist.push({ id: uid('q'), text: r.risk ? `Risk to check: ${r.text}` : r.text, done: false }); });
    toastOk?.(`${picked.length} added to Open Questions.`);
    setKeep({});
  };
  const check = (r) => (
    <label key={r.key} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', borderTop: '1px solid var(--line)', padding: '8px 0', cursor: 'pointer', ...BODY }}>
      <input type="checkbox" checked={!!keep[r.key]} onChange={(e) => setKeep((k) => ({ ...k, [r.key]: e.target.checked }))} style={{ marginTop: 3 }} />
      <span>{r.text}</span>
    </label>
  );
  return (
    <Modal title="Draft With AI" onClose={onClose} saveText={null} footer={(close) => <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>}>
      {!draft ? (
        <div style={{ maxWidth: 640 }}>
          <div style={{ ...BODY, lineHeight: 1.6 }}>
            AI writes a first draft of the thesis, the risks the figures point at and the questions to ask - from this deal's own numbers, which Nexus has already worked out. It does no math and changes nothing: you read the draft and keep what you want.
          </div>
          <div style={{ ...HINT, margin: '8px 0 14px' }}>The deal's figures, rules, market study and your thesis so far are sent to the AI model to write it.</div>
          <button type="button" className="primary-btn" onClick={run} disabled={busy}><Sparkles size={15} aria-hidden="true" />{busy ? 'Writing the Draft...' : 'Write the Draft'}</button>
          {err && <div style={{ ...ERR, marginTop: 12 }} role="alert">{err}</div>}
        </div>
      ) : (
        <div className="nx-fill" style={{ maxWidth: 760 }}>
          <div style={HINT}>Written by AI from this deal's figures. Read it against the numbers before you keep any of it.</div>
          <h3 style={H3}>Thesis</h3>
          <p style={{ ...BODY, fontSize: FS.read, lineHeight: 1.65, margin: '0 0 10px', whiteSpace: 'pre-wrap' }}>{draft.thesis || 'No thesis came back.'}</p>
          {draft.thesis && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="secondary-btn" onClick={() => keepThesis('replace')}>{model.thesis.trim() ? 'Replace My Thesis With This' : 'Use as the Thesis'}</button>
              {model.thesis.trim() && <button type="button" className="secondary-btn" onClick={() => keepThesis('add')}>Add Below Mine</button>}
            </div>
          )}
          {(draft.questions || []).length > 0 && <><h3 style={H3}>Questions to Ask</h3>{rows.filter((r) => !r.risk).map(check)}</>}
          {(draft.risks || []).length > 0 && <><h3 style={H3}>Risks the Figures Point At</h3>{rows.filter((r) => r.risk).map(check)}</>}
          {rows.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <button type="button" className="secondary-btn" disabled={!picked.length} onClick={addPicked}>Add the Ticked Ones to Open Questions</button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
