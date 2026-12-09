// A deal's Received tab (Neil, 12/09/2026: "We should be able to upload
// packages received and it should strip the data and put it into a format
// that is understandable here"). What a seller or broker sent is kept here as
// a PACKAGE; what was read out of it is a READING - by the rules in this
// browser (spreadsheets, PDFs with a text layer: no AI, no tokens), by a
// person's own assistant through the Nexus MCP (their tokens), or by Nexus AI
// once it is on. A reading waits as a draft until someone goes through it
// (intake/ReadingReview.jsx) and keeps what they tick.
import { useEffect, useMemo, useState } from 'react';
import { Upload, Warehouse } from 'lucide-react';
import { LoadingState } from '../../components/AsyncState';
import { FS } from '../../lib/typeScale';
import { AiOff } from '../ai';
import { normalizeReading } from '../engine/reading';
import { api } from '../../api';
import AssistantHelp from '../intake/AssistantHelp';
import OwnFacilitySheet from '../intake/OwnFacilitySheet';
import PackageRow from '../intake/PackageRow';
import ReadingReview from '../intake/ReadingReview';
import { PACKAGE_ACCEPT, receivedWords } from '../intake/packages';
import usePackages, { useFileDoor } from '../intake/usePackages';
import { DataTable, Section } from '../ui';
import { BODY, ERR, HINT, money } from '../lib';

/** The seller's trailing figures beside our first year, from the newest reading that has them. */
function presentedRows(packages, result) {
  const readings = packages.flatMap((p) => p.readings).filter((r) => r.status !== 'set_aside');
  const pick = (key) => {
    for (const r of readings) { const f = normalizeReading(r.data).facts.find((x) => x.key === key); if (f) return Number(f.value); }
    return null;
  };
  const theirs = { revenue: pick('t12Revenue'), expenses: pick('t12Expenses'), noi: pick('brokerNoi') };
  if (theirs.revenue === null && theirs.expenses === null && theirs.noi === null) return null;
  const y1 = result?.years?.[0] || {};
  const cell = (v) => (v === null || v === undefined ? '' : money(v));
  const gap = (a, b) => (a === null || !b ? '' : `${a - b >= 0 ? '+' : '-'}${money(Math.abs(a - b))}`);
  return [
    ['Revenue', cell(theirs.revenue), cell(y1.egi), gap(y1.egi ?? null, theirs.revenue)],
    ['Operating Expenses', cell(theirs.expenses), cell(y1.opex), gap(y1.opex ?? null, theirs.expenses)],
    { cells: ['Net Operating Income', cell(theirs.noi), cell(y1.noi), gap(y1.noi ?? null, theirs.noi)], total: true },
  ];
}

export default function ReceivedTab({ deal, model, result, market, canEdit, me, replace, updateMarket, patchDeal, toastOk, toastErr, onReceived }) {
  const [open, setOpen] = useState(null);          // { pkg, reading }
  const p = usePackages(deal.id, { canEdit, toastOk, toastErr, onReading: (pkg, reading) => setOpen({ pkg, reading }) });
  const { packages, busy } = p;
  const door = useFileDoor({ canEdit, onNew: p.receive, onMore: p.addFiles });
  // The tab's count follows what is on screen.
  useEffect(() => {
    if (packages) onReceived?.({ packages: packages.length, drafts: packages.reduce((s, x) => s + x.readings.filter((r) => r.status === 'draft').length, 0) });
  }, [packages, onReceived]);

  // Our own facilities, as Operations gives them to this person ([] = the button is not drawn).
  const [own, setOwn] = useState([]);
  const [picking, setPicking] = useState(false);   // false | true | the facility id being read
  useEffect(() => {
    if (!canEdit) return undefined;
    let on = true;
    api.uwOwnFacilities().then((d) => { if (on) setOwn(d.facilities || []); }).catch(() => { /* the button is simply not drawn */ });
    return () => { on = false; };
  }, [canEdit]);
  const bringIn = async (f) => {
    setPicking(f.id);
    const ok = await p.fromOperations(f);
    setPicking(!ok);
  };

  const offDeal = async (pkg) => {
    if (await p.move(pkg, '')) toastOk?.(`${pkg.name} is off this deal. It waits on the Deals page, under the packages not on a deal yet.`);
  };
  const acts = { onAddFiles: door.choose, onReadAgain: p.readAgain, onRename: p.rename, onSender: p.sender, onAiRead: me?.ai ? p.aiRead : null,
    onMove: offDeal, moveLabel: 'Take Off This Deal', onRemove: p.remove };
  const beside = useMemo(() => (packages ? presentedRows(packages, result) : null), [packages, result]);

  return (
    <div data-testid="uw-received" {...door.drop} style={door.over ? { outline: '2px dashed var(--wk-brand-ink, var(--pine))', outlineOffset: 8, borderRadius: 8 } : undefined}>
      <input {...door.box} accept={PACKAGE_ACCEPT} data-testid="uw-package-files" />
      <Section first title="Packages Received"
        hint="What a seller or broker sent - an offering memorandum, a rent roll, a trailing twelve months. Nexus reads what it can into figures, each with the page or cell it came from, and nothing goes into the deal until you tick it."
        actions={canEdit && (
          <>
            {own.length > 0 && (
              <button type="button" className="secondary-btn" onClick={() => setPicking(true)} disabled={!!busy.new} data-testid="uw-from-operations">
                <Warehouse size={15} aria-hidden="true" />From Operations...
              </button>
            )}
            <button type="button" className="primary-btn" onClick={() => door.choose(null)} disabled={!!busy.new} data-testid="uw-add-package">
              <Upload size={15} aria-hidden="true" />{busy.new ? `${busy.new}...` : 'Add a Package'}
            </button>
          </>
        )}>
        {p.err ? <div style={{ ...ERR, marginTop: 10 }}>{p.err}</div> : !packages ? <LoadingState label="Loading what was received" /> : (
          <>
            <p style={{ ...BODY, fontSize: FS.read, margin: '12px 0 4px' }} data-testid="uw-received-words">
              {receivedWords(packages) || 'Nothing has been received on this deal yet.'}
            </p>
            {canEdit && <div style={{ ...HINT, marginBottom: 10 }}>Choose the files, drop them anywhere on this page, or press Ctrl+V to paste a file or a picture. Several files together are one package.</div>}
            {packages.map((x) => (
              <PackageRow key={x.id} pkg={x} canEdit={canEdit} busy={busy[x.id] || ''} said={p.said[x.id]} acts={acts}
                onOpenReading={(pkg, reading) => setOpen({ pkg, reading })} />
            ))}
          </>
        )}
      </Section>

      {beside && (
        <Section title="As Presented Beside Ours"
          hint="The seller's trailing twelve months, as read from the package, beside the first year of this scenario. The gap is ours less theirs.">
          <DataTable head={['', 'As Presented', 'Our Year 1', 'The Gap']} rows={beside} minWidth={520} />
        </Section>
      )}

      <AssistantHelp deal={deal} packages={packages || []} canEdit={canEdit} />
      {canEdit && !me?.ai && <AiOff style={{ marginTop: 18 }}>Reading a package with Nexus AI</AiOff>}

      {picking && (
        <OwnFacilitySheet title="From Operations" facilities={own} mineId={deal.facilityId || ''} busyId={picking === true ? '' : picking}
          onPick={bringIn} onClose={() => setPicking(false)}
          lead="Pick one of our facilities. Its unit mix and rents come in as they stand in Operations today - by size and type, never a tenant - for you to go through. Nothing goes into the model until you tick it." />
      )}
      {open && (
        <ReadingReview pkg={open.pkg} reading={open.reading} deal={deal} model={model} market={market} canEdit={canEdit}
          replace={replace} updateMarket={updateMarket} patchDeal={patchDeal} toastOk={toastOk} toastErr={toastErr}
          onDecided={(r) => p.decided(open.pkg.id, r)} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}
