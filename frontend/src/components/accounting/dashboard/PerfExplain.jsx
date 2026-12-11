import { useEffect, useState } from 'react';
import { useExplain } from './CashExplain';

// The explanation panel (CashExplain.jsx) for the headline cards and the
// Performance widgets, mounted on the first click only: useExplain reads the
// loans, holdings and Cash Plan, which a row of eight cards should not each work
// out before anyone asks how a figure is made.

/** [open(build), panel] - the same as useExplain's, the reading done on the first open. */
export function useLazyExplain() {
  const [req, setReq] = useState(null);
  const open = (build) => setReq((r) => ({ build, n: (r?.n || 0) + 1 }));
  return [open, req ? <ExplainHost key={req.n} build={req.build} /> : null];
}

function ExplainHost({ build }) {
  const [explain, panel] = useExplain();
  // Once per open (a new open is a new host): `explain` is a new function every render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { explain(build); }, [build]);
  return panel;
}
