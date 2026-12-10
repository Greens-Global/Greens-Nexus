// Underwriting > Deals: one sentence of where the pipeline stands, the
// stages as words, and a row per deal - what it is, what it costs, what it
// returns and what the rules say, each in the row's own line (the 11/17 look:
// hairlines, no tiles, no pills). "+ New" starts a deal from a starter or a
// playbook. The figures are the base scenario's, kept at its last save.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Briefcase, FlaskConical, Inbox, RotateCcw, Search, Trash2, Warehouse } from 'lucide-react';
import { dialog } from '../ui/dialog';
import { api } from '../api';
import { ModuleActions } from '../components/ModuleTabs';
import NewButton from '../components/NewButton';
import { LoadingState } from '../components/AsyncState';
import { Modal } from '../tasks/components';
import HoldButton from '../ui/HoldButton';
import { FS } from '../lib/typeScale';
import { DEAL_KINDS, DEAL_STATUSES, statusLabel } from './engine/defaults';
import NewDealSheet from './NewDealSheet';
import InboxSheet from './intake/InboxSheet';
import OwnFacilitySheet from './intake/OwnFacilitySheet';
import { MenuButton } from './ui';
import { KindMark, StageLadder, VerdictIcon } from './marks';
import DemoSheet from './DemoSheet';
import { dateWords, datedRows, isLate, nextDate } from './dealDates';
import { BODY, ERR, HINT, NUMS, count, day, money, mult, pct, plural, problemOf, verdictTone, verdictWords } from './lib';

const kindLabel = (k) => DEAL_KINDS.find((x) => x.key === k)?.label || 'Acquisition';
const OPEN = DEAL_STATUSES.filter((s) => s.open).map((s) => s.key);

const QUEUES = [{ key: 'open', label: 'All Open' }, ...DEAL_STATUSES];
const inQueue = (d, q) => (q === 'open' ? OPEN.includes(d.status) : d.status === q);

/** "7 open deals. 2 pass the rules, 3 work at a lower price, 1 does not work." */
function sentence(deals) {
  const open = deals.filter((d) => OPEN.includes(d.status));
  if (!deals.length) return '';
  if (!open.length) return 'No open deals.';
  const n = (v) => open.filter((d) => (d.headline?.verdict || 'none') === v).length;
  const parts = [];
  if (n('pursue')) parts.push(`${n('pursue')} ${n('pursue') === 1 ? 'passes' : 'pass'} the rules`);
  if (n('lower')) parts.push(`${n('lower')} ${n('lower') === 1 ? 'works' : 'work'} at a lower price`);
  if (n('pass')) parts.push(`${n('pass')} ${n('pass') === 1 ? 'does' : 'do'} not work`);
  if (n('none')) parts.push(`${n('none')} not judged yet`);
  const demos = open.filter((d) => d.demo).length;
  const which = !demos ? '' : demos === open.length ? (demos === 1 ? ', a demo' : ', all demos') : `, ${demos} of them ${demos === 1 ? 'a demo' : 'demos'}`;
  return `${plural(open.length, 'open deal')}${which}. ${parts.join(', ')}.`.replace(/\. ([a-z0-9])/, (_, c) => `. ${c.toUpperCase()}`);
}

const SOON_DAYS = 14;
/** "1 date is late and 2 fall in the next two weeks." - over the open deals' dates nobody has ticked. */
function datesSentence(deals) {
  const open = deals.filter((d) => OPEN.includes(d.status)).flatMap((d) => datedRows(d.dates).filter((r) => !r.done));
  const late = open.filter(isLate).length;
  const soon = open.filter((r) => r.days >= 0 && r.days <= SOON_DAYS).length;
  if (!late && !soon) return null;
  // Only the late part is red: a date two weeks off is news, not a problem.
  return {
    late: late ? `${plural(late, 'date')} ${late === 1 ? 'is' : 'are'} late` : '',
    soon: soon ? `${late ? soon : plural(soon, 'date')} ${soon === 1 ? 'falls' : 'fall'} in the next two weeks` : '',
  };
}

function Row({ d, onOpen }) {
  const h = d.headline || {};
  const where = [d.city, d.state].filter(Boolean).join(', ');
  const next = OPEN.includes(d.status) ? nextDate(d.dates) : null;
  const size = [h.nrsf ? `${count(h.nrsf)} sq ft` : '', h.units ? plural(h.units, 'unit') : ''].filter(Boolean).join(' - ');
  return (
    <button type="button" className="uw-row" onClick={() => onOpen(d.id)} data-testid="uw-deal-row">
      <span className="uw-namecell">
        <KindMark kind={d.kind} />
        <span style={{ minWidth: 0 }}>
          <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>
            {d.name}{d.demo && <span style={{ fontWeight: 400, color: 'var(--muted)' }} data-testid="uw-demo-word"> - Demo</span>}
          </span>
          <span style={{ ...HINT, display: 'block' }}>{[kindLabel(d.kind), where].filter(Boolean).join(' - ')}</span>
        </span>
      </span>
      <span style={{ minWidth: 0 }}>
        <span style={{ ...BODY, ...NUMS, display: 'block' }}>{h.price ? money(h.price) : h.totalCost ? money(h.totalCost) : 'No price yet'}</span>
        <span style={{ ...HINT, display: 'block' }}>{[h.totalCost && h.totalCost !== h.price ? `${money(h.totalCost, { compact: true })} all in` : '', size].filter(Boolean).join(' - ')}</span>
      </span>
      <span style={{ minWidth: 0 }}>
        <span style={{ ...BODY, ...NUMS, display: 'block' }}>
          {h.leveredIrr !== null && h.leveredIrr !== undefined ? `${pct(h.leveredIrr)} IRR - ${mult(h.equityMultiple)} - ${pct(h.yoc)} yield on cost` : 'No returns yet'}
        </span>
        <span style={{ ...HINT, display: 'block' }}>{[h.capIn > 0 ? `${pct(h.capIn)} going-in cap` : '', h.dscrMin ? `${mult(h.dscrMin)} lowest DSCR` : ''].filter(Boolean).join(' - ')}</span>
      </span>
      <span style={{ minWidth: 0 }}>
        <span className="uw-verdict" style={{ ...BODY, fontWeight: 600, color: verdictTone(h.verdict) }}><VerdictIcon verdict={h.verdict || 'none'} />{verdictWords(h.verdict, h.targetPrice)}</span>
        <span style={{ ...HINT, display: 'block', marginTop: 2 }}>
          <StageLadder status={d.status} />{statusLabel(d.status)} - {next
            ? <span style={isLate(next) ? { color: 'hsl(var(--color-red))' } : undefined} data-testid="uw-row-date">{dateWords(next)}</span>
            : `${d.updatedByName} ${day(d.updatedAt)}`}
          {d.scenarioCount > 1 ? ` - ${plural(d.scenarioCount, 'scenario')}` : ''}
        </span>
      </span>
    </button>
  );
}

function TrashSheet({ me, onClose, onChanged, toastErr }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const load = useCallback(() => api.uwTrash().then((d) => setRows(d.deals)).catch((e) => setErr(problemOf(e, 'Could not load the Trash.'))), []);
  useEffect(() => { load(); }, [load]);
  const restore = async (id) => {
    try { await api.uwRestoreDeal(id); await load(); onChanged(); } catch (e) { toastErr(problemOf(e)); }
  };
  return (
    <Modal title="Trash" onClose={onClose} footer={(close) => <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>}>
      {err ? <div style={ERR}>{err}</div> : !rows ? <LoadingState label="Loading the Trash" /> : rows.length === 0 ? (
        <div style={{ ...HINT, fontSize: FS.body }}>The Trash is empty. A deal moved here keeps its scenarios until someone with Full access deletes it forever.</div>
      ) : (
        <div className="nx-fill">
          <div style={{ ...HINT, marginBottom: 8 }}>A deal here keeps everything. Restore brings it back as it was.</div>
          {rows.map((d) => (
            <div key={d.id} style={{ display: 'flex', gap: 12, alignItems: 'center', borderTop: '1px solid var(--line)', padding: '10px 0', flexWrap: 'wrap' }}>
              <KindMark kind={d.kind} size={30} />
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ ...BODY, fontWeight: 600 }}>{d.name}{d.demo && <span style={{ fontWeight: 400, color: 'var(--muted)' }}> - Demo</span>}</div>
                <div style={HINT}>Moved here {day(d.deletedAt)}{d.deletedByName ? ` by ${d.deletedByName}` : ''} - {plural(d.scenarioCount, 'scenario')}</div>
              </div>
              {me.canEdit && <button type="button" className="secondary-btn" onClick={() => restore(d.id)}><RotateCcw size={14} aria-hidden="true" />Restore</button>}
              {me.canFull && (
                <HoldButton label="Delete Forever" size="sm" fallbackMessage={`Delete "${d.name}" and its scenarios forever?`}
                  onConfirm={async () => { await api.uwDeleteDeal(d.id); }} onDone={load} />
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

export default function DealsPage({ me, onOpen, toastOk, toastErr, startNew = false, onStarted }) {
  const [deals, setDeals] = useState(null);
  const [err, setErr] = useState('');
  const [queue, setQueue] = useState('open');
  const [q, setQ] = useState('');
  const [adding, setAddingState] = useState(() => !!startNew && !!me.canEdit);       // false | true | { pkg, start } (from a package received) | { own, start } (one of our facilities)
  // Arriving at `uw-deals:new` (the header's Quick Actions) opens New Deal, also when this page is
  // already on screen; closing it puts the address back so a reload does not open it again.
  const [fresh, setFresh] = useState(startNew);
  if (startNew !== fresh) { setFresh(startNew); if (startNew && me.canEdit) setAddingState(true); }
  const setAdding = (v) => { setAddingState(v); if (!v && startNew) onStarted?.(); };
  // Our own facilities, as Operations gives them to this person ([] for someone outside Operations: the choice is not drawn).
  const [own, setOwn] = useState([]);
  const [picking, setPicking] = useState(false);     // false | true | the facility id being read
  useEffect(() => {
    if (!me.canEdit) return undefined;
    let on = true;
    api.uwOwnFacilities().then((d) => { if (on) setOwn(d.facilities || []); }).catch(() => { /* the choice is simply not drawn */ });
    return () => { on = false; };
  }, [me.canEdit]);
  const startFromOwn = async (f) => {
    setPicking(f.id);
    try {
      const d = await api.uwOwnFacility(f.id);
      setPicking(false);
      setAdding({ own: d, start: { name: d.facility.name, kind: 'expansion', state: d.place.state, city: d.place.city, address: d.place.address,
        facilityId: d.facility.id, propertyAssetId: d.place.propertyAssetId } });
    } catch (e) { setPicking(true); toastErr?.(problemOf(e, 'Operations could not be read.')); }
  };
  const [trash, setTrash] = useState(false);
  const [demo, setDemo] = useState(false);
  const [inbox, setInbox] = useState(false);
  const [waiting, setWaiting] = useState(0);         // packages received that are on no deal yet
  const loadWaiting = useCallback(() => api.uwPackages('').then((d) => setWaiting((d.packages || []).length)).catch(() => { /* the line is simply not drawn */ }), []);
  useEffect(() => { loadWaiting(); }, [loadWaiting]);

  const load = useCallback(() => api.uwDeals()
    .then((d) => { setDeals(d.deals); setErr(''); })
    .catch((e) => setErr(problemOf(e, 'Could not load the deals.'))), []);
  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => deals || [], [deals]);
  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((d) => inQueue(d, queue)).filter((d) => words.every((w) =>
      `${d.name} ${d.city} ${d.state} ${d.address} ${kindLabel(d.kind)} ${statusLabel(d.status)} ${d.source} ${verdictWords(d.headline?.verdict)}`.toLowerCase().includes(w)));
  }, [rows, queue, q]);
  const dates = useMemo(() => datesSentence(rows), [rows]);
  const demos = useMemo(() => rows.filter((d) => d.demo), [rows]);
  // Remove Demo Deals: one press, nothing lost - they wait in the Trash, and Undo brings them back.
  const removeDemos = async () => {
    try {
      const { trashed } = await api.uwTrashDemos();
      await load();
      dialog.undo(`${plural(trashed.length, 'demo deal')} moved to the Trash`, async () => {
        try { for (const id of trashed) await api.uwRestoreDeal(id); } catch (e) { toastErr?.(problemOf(e)); }
        load();
      });
    } catch (e) { toastErr?.(problemOf(e, 'Could not remove the demo deals.')); }
  };
  const queues = QUEUES.filter((x) => x.key === 'open' || rows.some((d) => inQueue(d, x.key)));

  return (
    <div>
      <ModuleActions>
        <MenuButton iconOnly ariaLabel="More" items={[
          { key: 'trash', label: 'Trash', hint: 'Deals moved out of the list', Icon: Trash2, onPick: () => setTrash(true) },
          me.canEdit && demos.length > 0 && { key: 'demos', label: 'Remove Demo Deals', hint: `Move your ${plural(demos.length, 'demo')} to the Trash`, Icon: FlaskConical, onPick: removeDemos },
        ].filter(Boolean)} />
        {me.canEdit && (
          <NewButton testId="uw-new" title="Start a deal"
            items={[
              { key: 'deal', label: 'Deal', hint: 'An acquisition, a build or a change to a property', Icon: Briefcase },
              { key: 'package', label: 'From a Package Received...', hint: 'Add what a broker sent and start the deal from it', Icon: Inbox },
              { key: 'demo', label: 'Demo Deal...', hint: 'A filled-in example of each kind of deal to explore', Icon: FlaskConical },
              own.length > 0 && { key: 'own', label: 'From One of Our Facilities...', hint: 'An expansion or a change, starting from its units and rents in Operations', Icon: Warehouse },
            ].filter(Boolean)}
            onPick={(key) => (key === 'package' ? setInbox(true) : key === 'own' ? setPicking(true) : key === 'demo' ? setDemo(true) : setAdding(true))} />
        )}
      </ModuleActions>

      {err ? <div style={ERR}>{err}</div> : !deals ? <LoadingState label="Loading deals" /> : (
        <>
          <div style={{ ...BODY, fontSize: FS.read, margin: '4px 0 12px' }}>
            {sentence(rows)}
            {dates && (
              <>{' '}<span data-testid="uw-dates-line">
                {dates.late && <span style={{ color: 'hsl(var(--color-red))' }}>{dates.late}</span>}
                {dates.late && dates.soon ? ' and ' : ''}{dates.soon}.
              </span></>
            )}
            {waiting > 0 && (
              <>{' '}<button type="button" className="uw-link" onClick={() => setInbox(true)} data-testid="uw-waiting">
                {plural(waiting, 'package')} received {waiting === 1 ? 'is' : 'are'} not on a deal yet.
              </button></>
            )}
          </div>
          {rows.length > 0 && (
            <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 260 }}>
                <div role="tablist" aria-label="Stages" className="uw-queue scroll-tabs">
                  {queues.map((x) => {
                    const n = rows.filter((d) => inQueue(d, x.key)).length;
                    return (
                      <button key={x.key} type="button" role="tab" aria-selected={queue === x.key} onClick={() => setQueue(x.key)}>
                        {x.label}{n && x.key !== 'closed' && x.key !== 'passed' ? <span>{n}</span> : null}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div style={{ position: 'relative', width: 260, marginBottom: 6 }}>
                <Search size={14} aria-hidden="true" style={{ position: 'absolute', left: 10, top: 10, color: 'var(--muted)' }} />
                <input className="form-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, place or stage"
                  aria-label="Search deals" style={{ paddingLeft: 30 }} />
              </div>
            </div>
          )}
          {shown.length ? (
            <div role="list" aria-label="Deals">{shown.map((d) => <Row key={d.id} d={d} onOpen={onOpen} />)}</div>
          ) : (
            rows.length === 0 && me.canEdit ? (
              <div style={{ padding: '36px 4px', maxWidth: 720 }}>
                <div>
                  <div style={{ fontSize: FS.section, fontWeight: 700, color: 'var(--ink)' }}>No deals yet</div>
                  <div style={{ ...BODY, marginTop: 6 }}>Use + New to start one: pick the kind of deal, type the price, and Underwriting opens a working model - income, expenses, construction phases, the loan and the returns - with a package to review at the end.</div>
                  <div style={{ marginTop: 12 }}><button type="button" className="uw-link" style={{ fontSize: FS.body }} onClick={() => setDemo(true)}>Explore a demo of each kind of deal</button></div>
                </div>
              </div>
            ) : (
            <div style={{ ...HINT, fontSize: FS.body, padding: '28px 4px', maxWidth: 640 }}>
              {rows.length ? 'Nothing here.' : me.canEdit
                ? 'No deals yet. Use + New to start one: pick the kind of deal, type the price, and Underwriting opens a working model you can change - income, expenses, construction phases, the loan and the returns - with a package to review at the end.'
                : 'No deals yet.'}
            </div>
            )
          )}
        </>
      )}

      {adding && (
        <NewDealSheet me={me} onClose={() => setAdding(false)} toastErr={toastErr}
          start={adding.start || null}
          startWords={adding.pkg ? `Starting from the package "${adding.pkg.name}". Check what it filled in below; its figures wait on the deal's Received tab for you to go through.`
            : adding.own ? `${adding.own.summary || `Starting from ${adding.own.facility.name} in Operations.`} Its unit mix and rents wait on the deal's Received tab for you to go through - nothing goes into the model until you tick it.` : ''}
          onCreated={async (deal) => {
            const { pkg, own: from } = adding;
            setAdding(false);
            if (from) {
              try { await api.uwOwnReading(from.facility.id, deal.id); toastOk?.(`${deal.name} started. Go through what Operations holds for it.`); }
              catch (e) { toastErr?.(problemOf(e, 'The deal started, but Operations could not be read. Bring it in from the Received tab.')); }
              onOpen(deal.id, 'received');
              return;
            }
            if (!pkg) { toastOk?.(`${deal.name} started`); onOpen(deal.id); return; }
            try { await api.uwPatchPackage(pkg.id, { dealId: deal.id }); toastOk?.(`${deal.name} started. Go through what was read from the package.`); }
            catch (e) { toastErr?.(problemOf(e, 'The deal started, but the package could not be moved to it.')); }
            onOpen(deal.id, 'received');
          }} />
      )}
      {inbox && (
        <InboxSheet me={me} deals={rows.filter((d) => OPEN.includes(d.status))} toastOk={toastOk} toastErr={toastErr}
          onClose={() => { setInbox(false); loadWaiting(); }} onChanged={loadWaiting} onOpenDeal={onOpen}
          onStartDeal={(pkg, start) => { setInbox(false); setAdding({ pkg, start }); }} />
      )}
      {picking && (
        <OwnFacilitySheet facilities={own} busyId={picking === true ? '' : picking} onPick={startFromOwn} onClose={() => setPicking(false)}
          lead="Pick the facility the deal is about. The deal starts with its name and place, and the units that exist today - by size and type, with what tenants pay and what we ask - wait on the Received tab for you to go through." />
      )}
      {demo && <DemoSheet added={demos} onClose={() => setDemo(false)} onAdded={load} onOpen={onOpen} toastErr={toastErr} />}
      {trash && <TrashSheet me={me} onClose={() => setTrash(false)} onChanged={load} toastErr={toastErr} />}
    </div>
  );
}
