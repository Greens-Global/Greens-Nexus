// Underwriting > + New > Demo Deal (Neil, 12/10/2026): one filled-in example
// of each kind of deal to explore and change. The demos themselves are
// engine/demos.js; this sheet only saves one through the ordinary routes -
// the deal (marked `demo`, so the server shows it to the person who added it
// alone), its market study, its key dates and a Downside scenario.
import { useState } from 'react';
import { Modal } from '../tasks/components';
import LoadingButton from '../ui/LoadingButton';
import { api } from '../api';
import { FS } from '../lib/typeScale';
import { DEAL_KINDS } from './engine/defaults';
import { analyze, headline } from './engine/analyze';
import { DEMOS, buildDemo } from './engine/demos';
import { todayIso } from './dealDates';
import { KindMark } from './marks';
import { BODY, ERR, HINT, problemOf } from './lib';

const results = (model, market) => {
  try { return headline(analyze(model, { market })); } catch { return {}; }
};

/**
 * Save one demo. The deal is made first; the study, the dates and the second
 * scenario follow, and a piece that does not save is named rather than lost.
 */
export async function addDemo(kind, today = todayIso()) {
  const b = buildDemo(kind, today);
  const out = await api.uwCreateDeal({ ...b.deal, scenarioName: 'Base Case', model: b.model, results: results(b.model, b.market) });
  const id = out.deal.id;
  const missed = [];
  await api.uwSaveMarket(id, { rev: 0, market: b.market }).catch(() => missed.push('the market study'));
  await api.uwPatchDeal(id, { rev: out.deal.rev, dates: b.dates }).catch(() => missed.push('the key dates'));
  await api.uwAddScenario(id, {
    name: 'Downside', note: 'Street rents 7% lower, a slower lease-up and a half point more on the exit cap rate.',
    model: b.downside, results: results(b.downside, b.market),
  }).catch(() => missed.push('the Downside scenario'));
  return { deal: out.deal, missed };
}

const missedWords = (name, missed) => `${name} was added without ${missed.join(' and ')}.`;

export default function DemoSheet({ added = [], onClose, onAdded, onOpen, toastErr }) {
  // The demos this person already has on the list, by kind: those offer Open instead of a second copy.
  const [have, setHave] = useState(() => Object.fromEntries(added.map((d) => [d.kind, d.id])));
  const [err, setErr] = useState('');
  const [all, setAll] = useState(false);

  const one = (kind) => async () => {
    setErr('');
    try {
      const { deal, missed } = await addDemo(kind);
      if (missed.length) toastErr?.(missedWords(deal.name, missed));
      onAdded?.();
      // Open takes the button's place once its check has been seen.
      return () => setHave((h) => ({ ...h, [kind]: deal.id }));
    } catch (e) {
      setErr(problemOf(e, 'Could not add the demo.'));
      throw e;
    }
  };
  const left = DEMOS.filter((d) => !have[d.kind]);
  const addAll = async () => {
    setErr(''); setAll(true);
    try {
      for (const d of left) {
        const { deal, missed } = await addDemo(d.kind);
        setHave((h) => ({ ...h, [d.kind]: deal.id }));
        if (missed.length) toastErr?.(missedWords(deal.name, missed));
      }
      onAdded?.();
      return () => onClose();
    } catch (e) {
      onAdded?.();
      setErr(problemOf(e, 'Could not add every demo.'));
      throw e;
    } finally { setAll(false); }
  };

  const footer = (close) => (
    <>
      <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>
      {(left.length > 0 || all) && (
        <LoadingButton onClick={addAll} busyLabel="Adding…" doneLabel="Added" data-testid="uw-demo-all">
          {left.length === DEMOS.length ? 'Add All Five' : 'Add the Rest'}
        </LoadingButton>
      )}
    </>
  );
  return (
    <Modal title="Demo Deals" onClose={onClose} footer={footer}>
      <div className="nx-cascade">
        <div style={{ ...BODY, fontSize: FS.read, marginBottom: 4 }}>
          A filled-in example of each kind of deal - a working model, a market study, key dates and a Downside scenario - to explore and change.
        </div>
        <div style={{ ...HINT, marginBottom: 10 }}>
          Every name and figure is made up. Only you see the demos you add; each is marked Demo on the list, and Remove Demo Deals under ... moves them all to the Trash.
        </div>
        {err && <div style={{ ...ERR, marginBottom: 8 }}>{err}</div>}
        {DEMOS.map((x) => {
          const kind = DEAL_KINDS.find((k) => k.key === x.kind);
          return (
            <div key={x.kind} className="uw-demo-row" data-testid="uw-demo-row">
              <KindMark kind={x.kind} size={44} />
              <div style={{ minWidth: 0 }}>
                <div style={{ ...BODY, fontWeight: 700 }}>{kind.label}</div>
                <div style={{ ...BODY, marginTop: 4 }}>{x.name} <span style={{ color: 'var(--muted)' }}>- {x.city}, {x.state}</span></div>
                <div style={{ ...HINT, marginTop: 2, maxWidth: 560 }}>{x.line}</div>
              </div>
              {have[x.kind] ? (
                <button type="button" className="secondary-btn" onClick={() => { onClose(); onOpen?.(have[x.kind]); }}>Open</button>
              ) : (
                <LoadingButton className="secondary-btn" onClick={one(x.kind)} disabled={all} busyLabel="Adding…" doneLabel="Added">Add Demo</LoadingButton>
              )}
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
