// A deal's Received tab (Neil, 12/09/2026: "We should be able to upload
// packages received and it should strip the data and put it into a format
// that is understandable here"). What a seller or broker sent is kept here as
// a PACKAGE; what was read out of it is a READING - by the rules in this
// browser (spreadsheets, PDFs with a text layer: no AI, no tokens), by a
// person's own assistant through the Nexus MCP (their tokens), or by Nexus AI
// once it is on. A reading waits as a draft until someone goes through it
// (intake/ReadingReview.jsx) and keeps what they tick.
//
// Two readings are OURS, with no file behind them: a facility's units from
// Operations, and the deal's last twelve whole months from our own books
// (routers/underwriting_books.py - offered only to someone the server says
// may read that entity's ledger). Neither is ever worded as the seller's.
import { useEffect, useMemo, useState } from 'react';
import { BookOpenText, Inbox, Upload, Warehouse } from 'lucide-react';
import { LoadingState } from '../../components/AsyncState';
import { FS } from '../../lib/typeScale';
import { AiOff } from '../ai';
import { READERS, normalizeReading } from '../engine/reading';
import { api } from '../../api';
import AssistantHelp from '../intake/AssistantHelp';
import OwnFacilitySheet from '../intake/OwnFacilitySheet';
import PackageRow from '../intake/PackageRow';
import ReadingReview from '../intake/ReadingReview';
import { PACKAGE_ACCEPT, receivedWords } from '../intake/packages';
import usePackages, { useFileDoor } from '../intake/usePackages';
import LoadingButton from '../../ui/LoadingButton';
import { DataTable, Section } from '../ui';
import { BODY, ERR, HINT, day, money } from '../lib';
import { showsZero } from '../../lib/numberText';

/**
 * Trailing figures beside our first year, from the newest reading that has them: the seller's
 * (`ours` false), or our own books' (`ours` true) - the two are never mixed into one column.
 */
function presentedRows(packages, result, ours = false) {
  const readings = packages.flatMap((p) => p.readings).filter((r) => r.status !== 'set_aside' && !!READERS[r.source]?.ours === ours);
  const pick = (key) => {
    for (const r of readings) { const f = normalizeReading(r.data).facts.find((x) => x.key === key); if (f) return Number(f.value); }
    return null;
  };
  const theirs = { revenue: pick('t12Revenue'), expenses: pick('t12Expenses'), noi: pick('brokerNoi') };
  // The books file no NOI of their own (that figure is "as presented"): theirs is the revenue less the operating expenses shown above it.
  if (ours && theirs.noi === null && theirs.revenue !== null && theirs.expenses !== null) theirs.noi = theirs.revenue - theirs.expenses;
  if (theirs.revenue === null && theirs.expenses === null && theirs.noi === null) return null;
  const y1 = result?.years?.[0] || {};
  const cell = (v) => (v === null || v === undefined ? '' : money(v));
  const gap = (a, b) => { if (a === null || !b) return ''; const t = money(Math.abs(a - b)); return `${showsZero(t) ? '' : a - b > 0 ? '+' : '-'}${t}`; };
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

  // Twelve months from our own books: { entity, from, to } only when the server says this person may read
  // that entity's ledger. Anything else - not allowed, no answer - and the button is simply not drawn.
  const [books, setBooks] = useState(null);
  useEffect(() => {
    if (!canEdit) return undefined;
    let on = true;
    const ask = async () => api.uwDealBooks(deal.id);
    ask().then((d) => { if (on) setBooks(d?.allowed ? d : null); }).catch(() => { if (on) setBooks(null); });
    return () => { on = false; };
  }, [canEdit, deal.id, deal.propertyAssetId, deal.facilityId]);
  const booksLine = books ? `${books.entity?.name || books.entity?.code || 'This property'}, ${day(books.from)} to ${day(books.to)}, by account` : '';
  // LoadingButton's own contract: false = nothing new happened, a throw = it failed (the hook already said why).
  const readBooks = async () => {
    const out = await p.fromBooks();
    if (!out) throw new Error('The books were not read.');
    if (out.again) { toastOk?.('Nothing new has posted - this is the reading already here.'); return false; }
    toastOk?.('Twelve months from the books are waiting to be gone through.');
    return true;
  };

  const offDeal = async (pkg) => {
    if (await p.move(pkg, '')) toastOk?.(`${pkg.name} is off this deal. It waits on the Deals page, under the packages not on a deal yet.`);
  };
  const acts = { onAddFiles: door.choose, onReadAgain: p.readAgain, onRename: p.rename, onSender: p.sender, onAiRead: me?.ai ? p.aiRead : null,
    onMove: offDeal, moveLabel: 'Take Off This Deal', onRemove: p.remove };
  const beside = useMemo(() => (packages ? presentedRows(packages, result) : null), [packages, result]);
  const besideBooks = useMemo(() => (packages ? presentedRows(packages, result, true) : null), [packages, result]);

  return (
    <div data-testid="uw-received" {...door.drop} style={door.over ? { outline: '2px dashed var(--wk-brand-ink, var(--pine))', outlineOffset: 8, borderRadius: 8 } : undefined}>
      <input {...door.box} accept={PACKAGE_ACCEPT} data-testid="uw-package-files" />
      <Section first icon={Inbox} title="Packages Received"
        hint="What a seller or broker sent - an offering memorandum, a rent roll, a trailing twelve months. Nexus reads what it can into figures, each with the page or cell it came from, and nothing goes into the deal until you tick it."
        actions={canEdit && (
          <>
            {own.length > 0 && (
              <button type="button" className="secondary-btn" onClick={() => setPicking(true)} disabled={!!busy.new} data-testid="uw-from-operations">
                <Warehouse size={15} aria-hidden="true" />From Operations...
              </button>
            )}
            {books && (
              <LoadingButton className="secondary-btn" onClick={readBooks} disabled={!!busy.new} title={booksLine}
                icon={<BookOpenText size={15} aria-hidden="true" />} busyLabel="Reading the Books…" doneLabel="Brought In" data-testid="uw-from-books">
                Read Twelve Months From the Books
              </LoadingButton>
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
            {canEdit && (
              <div style={{ ...HINT, marginBottom: 10 }}>
                Choose the files, drop them anywhere on this page, or press Ctrl+V to paste a file or a picture. Several files together are one package.
                {books && <span style={{ display: 'block' }} data-testid="uw-books-line">From the books: {booksLine}. It comes in as a draft like any other.</span>}
              </div>
            )}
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
      {besideBooks && (
        <Section title="Our Books Beside Our Year 1"
          hint="Our own trailing twelve months, as read from the books, beside the first year of this scenario. The gap is our year 1 less the books.">
          <DataTable head={['', 'Our Books', 'Our Year 1', 'The Gap']} rows={besideBooks} minWidth={520} />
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
