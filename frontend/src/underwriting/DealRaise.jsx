// The raise, on an Underwriting deal's Summary (Neil, 12/10/2026). Once the
// deal is Under Contract, someone who may change Investor Relations is offered
// Start the Raise; once it has started, anyone who reads Investor Relations
// sees how it is going in one line and opens it. Someone without Investor
// Relations hears nothing - not even whether a raise has started.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { openRecord } from '../lib/recordKinds';
import StartRaiseSheet from './StartRaiseSheet';
import { BODY, money, plural } from './lib';

export default function DealRaise({ deal, scenarioId, prepare, toastOk }) {
  const [state, setState] = useState(null);
  const [starting, setStarting] = useState(false);
  // A quiet extra: any failure draws nothing and never takes the Summary down.
  const read = useCallback(() => Promise.resolve().then(() => api.irRaiseForDeal(deal.id)).then(setState).catch(() => setState(null)), [deal.id]);
  useEffect(() => { read(); }, [read, deal.status]);

  if (!state?.irView || deal.deletedAt) return null;
  const f = state.fund;
  const open = () => openRecord(`investment:${f.id}`, { title: f.name });
  return (
    <>
      {f ? (
        <p style={{ ...BODY, margin: '10px 0 0' }} data-testid="uw-raise-line">
          Raising in Investor Relations: <b>{money(f.totalCommitted)}</b> committed of {money(f.targetRaise)}
          {f.investorCount ? `, from ${plural(f.investorCount, 'investor')}` : ''}.{' '}
          <button type="button" className="uw-link" onClick={open}>Open {f.name}</button>
        </p>
      ) : state.canStart ? (
        <p style={{ ...BODY, margin: '10px 0 0' }} data-testid="uw-raise-line">
          Under contract.{' '}
          <button type="button" className="uw-link" onClick={() => setStarting(true)} data-testid="uw-raise-open">Start the Raise in Investor Relations</button>
        </p>
      ) : null}
      {starting && (
        <StartRaiseSheet deal={deal} scenarioId={scenarioId} prepare={prepare} onClose={() => setStarting(false)}
          onStarted={(out) => {
            setStarting(false);
            toastOk?.(`${out.name} is raising in Investor Relations`);
            read();
          }} />
      )}
    </>
  );
}
