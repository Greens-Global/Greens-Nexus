// The property's stage, offered (Neil, 12/04/2026, plan
// https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round Two item 5:
// "Offered"). A project job's start and its close-out are when a property's
// Development Stage usually moves; the job says so in one quiet line on its
// Overview, to a job manager who may edit Asset Management (the server
// decides - no line otherwise). Move It goes through Asset Management's own
// save as that person, with an Activity Log line its Undo works on; Not Now
// is kept on the job for this move only. Nothing moves by itself.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { dialog } from '../../ui/dialog';

const btn = {
  background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
  fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)',
};

export function stageWords(offer) {
  if (!offer) return '';
  const where = offer.stage ? `is in ${offer.stage}` : 'has no stage';
  return `${offer.propertyName || 'The property'} ${where} in Asset Management.`;
}

export default function StageOffer({ jobId, closedOut = false }) {
  const [offer, setOffer] = useState(null);
  const [busy, setBusy] = useState(false);
  const [moved, setMoved] = useState('');
  useEffect(() => {
    let live = true;
    setMoved('');
    api.getJobPropertyStage(jobId).then((r) => { if (live) setOffer(r?.offer || null); }).catch(() => { if (live) setOffer(null); });
    return () => { live = false; };
  }, [jobId, closedOut]);

  const decide = async (action) => {
    setBusy(true);
    try {
      const r = await api.decideJobPropertyStage(jobId, { action, suggest: offer.suggest, stage: offer.stage || '' });
      if (action === 'move') setMoved(`${offer.propertyName || 'The property'} is now in ${r?.stage || offer.suggest}.`);
      setOffer(null);
    } catch (e) {
      dialog.alert(e?.message || 'Could not change the stage.');
      api.getJobPropertyStage(jobId).then((r) => setOffer(r?.offer || null)).catch(() => {});
    } finally { setBusy(false); }
  };

  if (moved) return <div data-stage-offer="" role="status" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{moved}</div>;
  if (!offer) return null;
  return (
    <div data-stage-offer="" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 14px', fontSize: 13, color: 'var(--text-secondary)' }}>
      <span>{stageWords(offer)}</span>
      <button type="button" style={btn} disabled={busy} onClick={() => decide('move')}>Move It to {offer.suggest}</button>
      <button type="button" style={{ ...btn, color: 'var(--text-secondary)', fontWeight: 500 }} disabled={busy} onClick={() => decide('decline')}>Not Now</button>
    </div>
  );
}
