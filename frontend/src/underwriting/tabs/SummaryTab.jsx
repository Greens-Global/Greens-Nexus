// Summary: the read of the deal first - a few plain sentences and the hold
// year by year - then what we are paying, when, what the seller says it earns
// beside what we think it earns, and why we like it.
import { Suspense, lazy, useMemo, useState } from 'react';
import { CalendarClock, CircleHelp, FileText, History, Lightbulb, ListPlus, MapPin, Tag } from 'lucide-react';
import { DEAL_KINDS, stateTax, uid } from '../engine/defaults';
import { DataTable, EditTable, Field, Fields, Lines, Notes, Num, Pick, Section } from '../ui';
import { CashChart, PhaseTimeline } from '../charts';
import { dealRead } from '../read';
import { AiAction, MemoSheet } from '../ai';
import DealPlaces from '../DealPlaces';
import DealRaise from '../DealRaise';
import KeyDates from '../KeyDates';
import { H2, HINT, MONTH_NAMES, TONE, US_STATES, activityWords, money, pct, problemOf, when } from '../lib';

function DealFacts({ deal, canEdit, patchDeal, update, toastOk, toastErr }) {
  const [f, setF] = useState(deal);     // remounted (key) whenever the saved deal changes
  const commit = async (key, value) => {
    const v = typeof value === 'string' ? value.trim() : value;
    if (v === (deal[key] ?? '')) return;
    if (key === 'name' && !v) { setF((x) => ({ ...x, name: deal.name })); return; }
    try {
      await patchDeal({ [key]: v });
      if (key === 'state') {
        const t = stateTax(v);
        update((m) => { m.general.state = v; m.tax.ratePct = t.ratePct; m.tax.growthPct = t.growthPct; m.tax.assessedPctOfPrice = t.assessedPctOfPrice; });
        toastOk?.(`Property tax rule set to the ${v || 'general'} starting point. Check it on Expenses.`);
      }
    } catch (e) { toastErr?.(problemOf(e)); setF(deal); }
  };
  const text = (key, label, span, hint) => (
    <Field label={label} span={span} hint={hint}>
      {(id) => <input id={id} className="form-input" value={f[key] || ''} disabled={!canEdit} onChange={(e) => setF((x) => ({ ...x, [key]: e.target.value }))}
        onBlur={(e) => commit(key, e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />}
    </Field>
  );
  return (
    <Fields min={200}>
      {text('name', 'Deal Name', 2)}
      <Field label="Kind of Deal">{(id) => <Pick id={id} field value={f.kind} disabled={!canEdit} options={DEAL_KINDS} onChange={(v) => { setF((x) => ({ ...x, kind: v })); commit('kind', v); }} />}</Field>
      {text('address', 'Address', 2)}
      {text('city', 'City')}
      <Field label="State">
        {(id) => <Pick id={id} field value={f.state || ''} disabled={!canEdit} options={[{ key: '', label: 'Not set' }, ...US_STATES.map((s) => ({ key: s, label: s }))]}
          onChange={(v) => { setF((x) => ({ ...x, state: v })); commit('state', v); }} />}
      </Field>
      {text('source', 'Where It Came From', 2)}
    </Fields>
  );
}

// One Record Reference: the notes, tasks and tickets that link to this deal with [[ - only the
// ones this person may open, nothing at all when none do. Loaded apart: it shares the Notes
// editor's link code, which a deal that nobody linked never needs.
const MentionedIn = lazy(() => import('../../components/MentionedIn'));
// Make Tasks carries the Tasks store with it; a deal nobody turns into tasks never loads it.
const QuestionTasks = lazy(() => import('../QuestionTasks'));

/** The deal in a few sentences, the figures in weight. Written by rules from the results on the right. */
function Read({ deal, model, result }) {
  const lines = useMemo(() => dealRead({ deal, model, result }), [deal, model, result]);
  if (!lines.length) return null;
  return (
    <p className="uw-read" data-testid="uw-read">
      {lines.map((s, i) => (
        <span key={i}>{s.map((part, j) => (typeof part === 'string' ? part : <b key={j}>{part.b}</b>))}{' '}</span>
      ))}
    </p>
  );
}

export default function SummaryTab({ deal, model, result, update, canEdit, patchDeal, activity, me, toastOk, toastErr, scenarios, flush }) {
  const [memo, setMemo] = useState(false);
  // The questions still open that no task was made for yet (Make Tasks never makes one twice).
  const toTask = useMemo(() => model.checklist.filter((r) => !r.done && !r.task && r.text.trim()), [model.checklist]);
  const [tasking, setTasking] = useState(null);       // null | the rows being turned into tasks
  const tasksMade = () => {
    const ids = new Set((tasking || []).map((r) => r.id));
    update((m) => { m.checklist.forEach((r) => { if (ids.has(r.id)) r.task = true; }); });
    toastOk?.(`${ids.size === 1 ? 'The task is' : `${ids.size} tasks are`} in Tasks. The questions stay here until you have the answers.`);
    setTasking(null);
  };
  const P = model.purchase; const G = model.general; const IP = model.inPlace;
  const k = result.metrics;
  const setP = (key) => (v) => update((m) => { m.purchase[key] = v; });
  const setG = (key) => (v) => update((m) => { m.general[key] = v; });
  const setIP = (key) => (v) => update((m) => { m.inPlace[key] = v; });
  const startMonth = G.startDate ? Number(G.startDate.slice(5, 7)) : 0;
  const startYear = G.startDate ? Number(G.startDate.slice(0, 4)) : new Date().getFullYear();
  const setStart = (mo, yr) => update((m) => { m.general.startDate = mo ? `${String(yr).padStart(4, '0')}-${String(mo).padStart(2, '0')}-01` : ''; });

  const t12 = IP.t12Revenue || IP.t12Expenses ? IP.t12Revenue - IP.t12Expenses : null;
  const cap = (noi) => (P.price > 0 && noi !== null ? pct(noi / P.price, 2) : '-');
  const gap = (noi) => (noi === null || !k.noi_y1 ? '' : `${noi > k.noi_y1 ? '+' : ''}${money(noi - k.noi_y1)}`);
  const y1 = result.years[0];

  return (
    <div>
      <Read deal={deal} model={model} result={result} />
      <DealPlaces deal={deal} />
      <DealRaise deal={deal} scenarioId={(scenarios || []).find((x) => x.isOpen)?.id || ''} prepare={flush} toastOk={toastOk} />
      {result.holdYears?.length > 0 && k.noi_y1 !== 0 && (
        <div style={{ margin: '18px 0 4px' }}>
          <CashChart result={result} height={190} />
          <PhaseTimeline result={result} model={model} />
        </div>
      )}

      <Section icon={Tag} title="Purchase" hint="What it costs to own it on day one. Construction is on Build; the loan is on Capital.">
        <Fields>
          <Field label="Purchase Price" hint={k.price_per_sf ? `${money(k.price_per_sf, { cents: true })} a sq ft${k.price_per_unit ? ` - ${money(k.price_per_unit)} a unit` : ''}` : 'You can type "8.4m".'}>
            {(id) => <Num id={id} kind="money" value={P.price} onChange={setP('price')} />}
          </Field>
          <Field label="Closing Costs" hint={`${money(P.price * P.closingPct / 100)} at this price`}>{(id) => <Num id={id} kind="pct" value={P.closingPct} onChange={setP('closingPct')} />}</Field>
          <Field label="Other Closing Costs">{(id) => <Num id={id} kind="money" value={P.closingFixed} onChange={setP('closingFixed')} />}</Field>
          <Field label="Due Diligence">{(id) => <Num id={id} kind="money" value={P.dueDiligence} onChange={setP('dueDiligence')} />}</Field>
          <Field label="Acquisition Fee" hint="Paid to the sponsor at closing.">{(id) => <Num id={id} kind="pct" value={P.acquisitionFeePct} onChange={setP('acquisitionFeePct')} />}</Field>
          <Field label="Day-One Repairs and Capital">{(id) => <Num id={id} kind="money" value={P.initialCapex} onChange={setP('initialCapex')} />}</Field>
          <Field label="Working Capital" hint="Set aside at closing, returned at the sale.">{(id) => <Num id={id} kind="money" value={P.workingCapital} onChange={setP('workingCapital')} />}</Field>
        </Fields>
        <EditTable rows={P.otherCosts} onChange={(rows) => update((m) => { m.purchase.otherCosts = rows; })}
          columns={[{ key: 'label', label: 'Other Cost at Closing', type: 'text', placeholder: 'Survey, legal, transfer tax...' }, { key: 'amount', label: 'Amount', type: 'money', width: 170 }]}
          makeRow={() => ({ id: uid('o'), label: '', amount: 0 })} addLabel="Add a Closing Cost" />
        <Lines rows={[['Paid at Closing, Before the Loan', money(result.acq.acqUses + P.workingCapital)]]} />
      </Section>

      <Section icon={CalendarClock} title="Timing">
        <Fields>
          <Field label="Closing Month" hint="Optional. With it, months read as dates.">
            {(id) => <Pick id={id} field value={String(startMonth)} options={[{ key: '0', label: 'Not set' }, ...MONTH_NAMES.map((n, i) => ({ key: String(i + 1), label: n }))]} onChange={(v) => setStart(Number(v), startYear)} />}
          </Field>
          <Field label="Closing Year">{(id) => <Num id={id} kind="int" value={startMonth ? startYear : null} allowNull disabled={!startMonth} min={2000} max={2100} onChange={(v) => v && v >= 2000 && setStart(startMonth, Math.round(v))} />}</Field>
          <Field label="Hold" hint="Sold at the end of the last year.">{(id) => <Num id={id} kind="years" value={G.holdYears} min={1} max={30} onChange={(v) => setG('holdYears')(Math.round(v) || 1)} />}</Field>
          <Field label="Construction Cost Inflation" hint="A year, on anything built later. Land is left alone.">{(id) => <Num id={id} kind="pct" value={G.costInflationPct} onChange={setG('costInflationPct')} />}</Field>
          <Field label="Discount Rate" hint="For net present value.">{(id) => <Num id={id} kind="pct" value={G.discountRatePct} onChange={setG('discountRatePct')} />}</Field>
        </Fields>
      </Section>

      <KeyDates key={deal.id} deal={deal} canEdit={canEdit} patchDeal={patchDeal} toastErr={toastErr} />

      <Section icon={FileText} title="As Presented" hint={deal.propertyAssetId || deal.facilityId
        ? 'What the seller or broker says it earns - or, for a place of ours, the trailing twelve months our own books show. It is only compared with our numbers - it never feeds them.'
        : 'What the seller or broker says it earns. It is only compared with our numbers - it never feeds them.'}>
        <Fields>
          <Field label="Broker's NOI">{(id) => <Num id={id} kind="money" value={IP.brokerNoi} onChange={setIP('brokerNoi')} />}</Field>
          <Field label="Trailing 12-Month Revenue">{(id) => <Num id={id} kind="money" value={IP.t12Revenue} onChange={setIP('t12Revenue')} />}</Field>
          <Field label="Trailing 12-Month Expenses">{(id) => <Num id={id} kind="money" value={IP.t12Expenses} onChange={setIP('t12Expenses')} />}</Field>
          <Field label="Physical Occupancy" hint="Used for unit types with no occupied count of their own.">{(id) => <Num id={id} kind="pct" value={IP.physicalOccPct} allowNull onChange={setIP('physicalOccPct')} />}</Field>
          <Field label="Economic Occupancy">{(id) => <Num id={id} kind="pct" value={IP.economicOccPct} allowNull onChange={setIP('economicOccPct')} />}</Field>
          <Field label="Year Built">{(id) => <input id={id} className="form-input" value={IP.yearBuilt} onChange={(e) => setIP('yearBuilt')(e.target.value)} />}</Field>
          <Field label="Land">{(id) => <Num id={id} kind="num" value={IP.acres} onChange={setIP('acres')} placeholder="Acres" />}</Field>
        </Fields>
        <DataTable head={['Net Operating Income', 'A Year', 'Cap Rate at This Price', 'Against Our Year 1']} rows={[
          IP.brokerNoi ? ['Broker', money(IP.brokerNoi), cap(IP.brokerNoi), gap(IP.brokerNoi)] : null,
          t12 !== null ? ['Trailing 12 Months', money(t12), cap(t12), gap(t12)] : null,
          { cells: ['Ours, Year 1', money(k.noi_y1), cap(k.noi_y1), ''], total: true },
          ['Ours, Stabilized', money(k.stabilized_noi), cap(k.stabilized_noi), gap(k.stabilized_noi)],
        ]} />
        <div style={HINT}>
          Our Year 1 has the property tax at the purchase price{model.tax.method === 'reassess' ? '' : ' (set by hand on Expenses)'}, a management fee whether or not the owner pays one, and the
          expense lines on Expenses. {y1 && y1.egi > 0 ? `Expenses come to ${pct(y1.opex / y1.egi, 0)} of income.` : ''}
          {IP.brokerNoi && k.noi_y1 && IP.brokerNoi > k.noi_y1 * 1.03 ? <span style={{ color: TONE.bad }}> The broker's figure is {pct(IP.brokerNoi / k.noi_y1 - 1, 0)} above ours.</span> : null}
        </div>
      </Section>

      <Section icon={Lightbulb} title="Thesis" hint="Why this deal, in a few sentences. It leads the package."
        actions={<AiAction me={me} label="Draft With AI" off="Drafting the thesis and the questions with AI" onRun={() => setMemo(true)} />}>
        <div style={{ marginTop: 8 }}><Notes value={model.thesis} onChange={(v) => update((m) => { m.thesis = v; })} ariaLabel="Thesis" placeholder="What is the opportunity, what has to go right, and what would make us walk away?" /></div>
      </Section>

      <Section icon={CircleHelp} title="Open Questions" hint="What we still need from the broker or have to check ourselves."
        actions={canEdit && toTask.length > 0 ? (
          <button type="button" className="secondary-btn" onClick={() => setTasking(toTask)} data-testid="uw-make-tasks">
            <ListPlus size={14} aria-hidden="true" />Make {toTask.length === 1 ? 'a Task' : `${toTask.length} Tasks`}
          </button>
        ) : null}>
        <EditTable rows={model.checklist} onChange={(rows) => update((m) => { m.checklist = rows; })}
          columns={[{ key: 'done', label: 'Have It', type: 'check', width: 70 }, { key: 'text', label: 'What We Need', type: 'text' },
            model.checklist.some((r) => r.task) && { key: 'task', label: 'In Tasks', type: 'calc', align: 'left', width: 110, render: (r) => (r.task ? 'Task Made' : '') }]}
          makeRow={() => ({ id: uid('q'), text: '', done: false, task: false })} addLabel="Add a Question" empty="Nothing open." />
      </Section>

      <Section icon={MapPin} title="Deal Details" hint="The name, the place and where it came from. The state sets the property tax starting point.">
        <DealFacts key={`${deal.id}:${deal.rev}`} deal={deal} canEdit={canEdit} patchDeal={patchDeal} update={update} toastOk={toastOk} toastErr={toastErr} />
      </Section>

      {tasking && (
        <Suspense fallback={null}>
          <QuestionTasks lines={tasking.map((r) => `${r.text.trim()} - ${deal.name}`)} onDone={tasksMade} onClose={() => setTasking(null)} />
        </Suspense>
      )}
      {memo && <MemoSheet deal={deal} model={model} result={result} update={update} toastOk={toastOk} onClose={() => setMemo(false)} />}

      <Suspense fallback={null}>
        <MentionedIn refKey={`deal:${deal.id}`}
          frame={(title, body) => (<section aria-label="Mentioned In" data-testid="uw-mentions"><h2 style={H2}>{title}</h2>{body}</section>)} />
      </Suspense>

      {activity?.length > 0 && (
        <Section icon={History} title="Activity">
          <div style={{ marginTop: 6 }}>
            {activity.slice(0, 12).map((a) => (
              <div key={a.id} style={{ borderTop: '1px solid var(--line)', padding: '7px 0', ...HINT, fontSize: 'var(--fs-body)' }}>
                <span style={{ color: 'var(--ink)', fontWeight: 600 }}>{a.byName}</span> {activityWords(a)} <span>- {when(a.at)}</span>
              </div>
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}
