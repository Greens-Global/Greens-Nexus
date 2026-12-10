// Packages received that are on no deal yet (the Deals page). A broker's
// package often arrives before anyone has started a deal: it is kept and read
// here, and from here it starts a deal - the name, the place and the asking
// price already filled for the person to check - or moves to one that exists.
// Nothing is kept out of a reading here: that is done on the deal.
import { useState } from 'react';
import { Briefcase, Upload } from 'lucide-react';
import { LoadingState } from '../../components/AsyncState';
import { Modal } from '../../tasks/components';
import { FS } from '../../lib/typeScale';
import { startOf } from '../engine/reading';
import { Pick } from '../ui';
import { BODY, ERR, HINT, plural } from '../lib';
import AssistantHelp from './AssistantHelp';
import PackageRow from './PackageRow';
import ReadingReview from './ReadingReview';
import { PACKAGE_ACCEPT } from './packages';
import usePackages, { useFileDoor } from './usePackages';

export default function InboxSheet({ me, deals, onClose, onChanged, onStartDeal, onOpenDeal, toastOk, toastErr }) {
  const canEdit = !!me?.canEdit;
  const [open, setOpen] = useState(null);          // { pkg, reading } - read only here
  const [moving, setMoving] = useState(null);      // { id, to }
  const p = usePackages('', { canEdit, toastOk, toastErr });
  const { packages, busy } = p;
  const door = useFileDoor({ canEdit, onNew: async (files) => { await p.receive(files); onChanged?.(); }, onMore: p.addFiles });

  const moveTo = async (pkg) => {
    const to = moving?.to; if (!to) return;
    if (await p.move(pkg, to)) { setMoving(null); onChanged?.(); onClose(); onOpenDeal(to, 'received'); }
  };
  const start = (pkg) => {
    const reading = pkg.readings.find((r) => r.status !== 'set_aside');
    const read = reading ? startOf(reading.data) : {};
    // No name was read: the package's own name, less the kind of paper it is, for the person to check.
    const name = read.name || pkg.name.replace(/\s*[-,]?\s*(offering memorandum|offering|om|package|rent roll|t-?12|financials)\b.*$/i, '').trim() || pkg.name;
    onStartDeal(pkg, { ...read, name, source: pkg.sender || read.source || '' });
  };
  const acts = { onAddFiles: door.choose, onReadAgain: p.readAgain, onRename: p.rename, onSender: p.sender, onAiRead: me?.ai ? p.aiRead : null,
    onMove: deals.length ? (pkg) => setMoving({ id: pkg.id, to: deals[0].id }) : null, onRemove: async (pkg) => { await p.remove(pkg); onChanged?.(); } };

  const footer = (close) => (
    <>
      <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>
      {canEdit && (
        <button type="button" className="primary-btn" onClick={() => door.choose(null)} disabled={!!busy.new} data-testid="uw-inbox-add">
          <Upload size={15} aria-hidden="true" />{busy.new ? `${busy.new}...` : 'Add a Package'}
        </button>
      )}
    </>
  );

  return (
    <Modal title="Packages Received" onClose={onClose} footer={footer} saveText={null}>
      <div data-testid="uw-inbox" {...door.drop} style={door.over ? { outline: '2px dashed var(--wk-brand-ink, var(--pine))', outlineOffset: 6, borderRadius: 8 } : undefined}>
        <input {...door.box} accept={PACKAGE_ACCEPT} data-testid="uw-inbox-files" />
        {p.err ? <div style={ERR}>{p.err}</div> : !packages ? <LoadingState label="Loading what was received" /> : (
          <>
            <p style={{ ...BODY, fontSize: FS.read, margin: '0 0 4px' }}>
              {packages.length ? `${plural(packages.length, 'package')} received ${packages.length === 1 ? 'is' : 'are'} not on a deal yet.` : 'Nothing is waiting here.'}
            </p>
            <div style={{ ...HINT, marginBottom: 10 }}>
              {canEdit ? 'Add what a broker or seller sent - choose the files, drop them here, or press Ctrl+V to paste a file. Nexus keeps the files, reads what it can, and the package starts a deal or joins one.'
                : 'What a broker or seller sent, before a deal was started for it.'}
            </div>
            {packages.map((x) => (
              <PackageRow key={x.id} pkg={x} canEdit={canEdit} busy={busy[x.id] || ''} said={p.said[x.id]} acts={acts}
                onOpenReading={(pkg, reading) => setOpen({ pkg, reading })}>
                {canEdit && moving?.id === x.id ? (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
                    <span style={BODY}>Move it to</span>
                    <Pick field value={moving.to} onChange={(to) => setMoving({ id: x.id, to })} ariaLabel="The deal to move it to"
                      options={deals.map((d) => ({ key: d.id, label: d.name }))} style={{ width: 'auto', minWidth: 220, maxWidth: 360 }} />
                    <button type="button" className="primary-btn" onClick={() => moveTo(x)}>Move</button>
                    <button type="button" className="secondary-btn" onClick={() => setMoving(null)}>Cancel</button>
                  </div>
                ) : canEdit && (
                  <div style={{ marginTop: 8 }}>
                    <button type="button" className="secondary-btn" onClick={() => start(x)} data-testid="uw-inbox-start"><Briefcase size={14} aria-hidden="true" />Start a Deal From It</button>
                  </div>
                )}
              </PackageRow>
            ))}
            <AssistantHelp packages={packages} canEdit={canEdit} />
          </>
        )}
      </div>
      {open && (
        <ReadingReview pkg={open.pkg} reading={open.reading} deal={null} model={null} market={null} canEdit={false}
          onDecided={() => {}} onClose={() => setOpen(null)} />
      )}
    </Modal>
  );
}
