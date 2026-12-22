// People > a person's profile > Performance (Neil, Oct 29 2026): their
// numbers this quarter, their current goals and their reviews - past ones
// with the signed copies - on the same page the employee sees. Only for
// whoever may read them (the person's reporting chain and HR); anyone else
// gets one plain line, not an error. Its own tab since Neil, 12/10/2026.
import { useEffect, useState } from 'react';
import { api } from '../api';
import PersonPerformance from './PersonPerformance';
import { FeedbackCard } from './Feedback';
import { PlanCard } from './Plans';
import { HD } from './lib';
import { LoadingState } from '../components/AsyncState';

export default function PersonPerformanceSection({ email, name, toastOk, toastErr }) {
  const [ctx, setCtx] = useState(null);
  const [reviews, setReviews] = useState(null);
  const [allowed, setAllowed] = useState(null);
  // Everyone the viewer leads - the whole line, and all staff for a principal
  // (Neil, 12/22/2026). The server's list, never worked out here.
  const [people, setPeople] = useState([]);
  useEffect(() => {
    let live = true;
    if (!email) return undefined;
    Promise.all([api.perfMe(), api.perfReviews(email)])
      // On your own profile: your own reviews only - never the team list.
      .then(([c, r]) => {
        if (!live) return;
        const own = (c?.email || '') === (email || '').toLowerCase();
        setCtx(c); setReviews((own ? r?.mine : r?.team) || []); setAllowed(true);
        if (!own && c?.hasTeam) Promise.resolve(api.perfPeople()).then(list => { if (live) setPeople(Array.isArray(list) ? list : []); }).catch(() => {});
      })
      .catch(() => { if (live) setAllowed(false); });
    return () => { live = false; };
  }, [email]);
  if (allowed === null) return <LoadingState label="Loading performance" compact />;
  if (!allowed || !ctx) return <div style={{ fontSize: 13, color: 'var(--muted)', padding: '12px 0' }}>Their performance is open to their reporting line and HR.</div>;
  const who = (email || '').toLowerCase();
  const lead = [...(ctx.reports || []), ...people].some(r => r.email === who);
  return (
    <div className="pr-perf" style={{ display: 'grid', gap: 10 }} data-testid="profile-performance">
      <span style={{ ...HD, fontSize: 15 }}>Performance</span>
      <PersonPerformance ctx={ctx} email={email} name={name} reviews={reviews} canAdd={lead || ctx.isHr} people={people}
        toastOk={toastOk} toastErr={toastErr} extra={(ctx.email || '') === (email || '').toLowerCase() ? null : (
          <>
            <PlanCard email={email} name={name} canStart={lead || ctx.isHr} toastOk={toastOk} toastErr={toastErr} />
            <FeedbackCard ctx={ctx} email={email} name={name} toastOk={toastOk} toastErr={toastErr} />
          </>
        )} />
    </div>
  );
}
