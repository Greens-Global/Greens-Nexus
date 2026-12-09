// One package received: its name and who sent it, its files (each opens
// through the signed-in viewer) and every reading of it, as lines. Used on a
// deal's Received tab and in the list of packages that are on no deal yet.
import { FileText, FolderInput, Pencil, RefreshCw, Sparkles, Trash2, Upload, UserRound } from 'lucide-react';
import { FS } from '../../lib/typeScale';
import { READERS, keptWords, readingWords } from '../engine/reading';
import { MenuButton } from '../ui';
import { BODY, HINT, TONE, day, when } from '../lib';
import { sizeWords } from './packages';

function ReadingLine({ r, onOpen }) {
  const who = READERS[r.source] || READERS.rules;
  const state = r.status === 'kept' ? `Kept ${keptWords(r.kept)}${r.decidedByName ? ` - ${r.decidedByName}` : ''}`
    : r.status === 'set_aside' ? `Set aside${r.decidedByName ? ` by ${r.decidedByName}` : ''}` : 'Waiting for you to go through it';
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'baseline', flexWrap: 'wrap', padding: '5px 0' }} data-testid="uw-reading-line">
      <div style={{ flex: 1, minWidth: 260, ...BODY }}>
        <span style={{ fontWeight: 600 }}>{who.label}</span>{r.source !== 'rules' && r.readerName ? ` ${who.ours ? 'by' : 'for'} ${r.readerName}` : ''} on {when(r.createdAt)}: {readingWords(r.data)}.{' '}
        <span style={{ color: r.status === 'draft' ? 'var(--ink)' : r.status === 'kept' ? TONE.good : 'var(--muted)', fontWeight: r.status === 'draft' ? 600 : 400 }}>{state}.</span>
      </div>
      <button type="button" className="uw-link" style={{ fontSize: FS.body }} onClick={() => onOpen(r)}>{r.status === 'draft' ? 'Review' : 'See What Was Read'}</button>
    </div>
  );
}

/**
 * `acts`: what this place lets a person do with the package - any of
 * onAddFiles, onReadAgain, onRename, onSender, onAiRead, onMove, onRemove.
 * `said`: what each file said to the rules just now (this visit only).
 */
export default function PackageRow({ pkg, canEdit, busy = '', said = null, acts = {}, onOpenReading, children }) {
  const items = canEdit ? [
    acts.onAddFiles && { key: 'add', label: 'Add Files...', Icon: Upload, onPick: () => acts.onAddFiles(pkg) },
    acts.onReadAgain && pkg.files.length > 0 && { key: 'again', label: 'Read Again by Rules', hint: 'Spreadsheets and PDFs with a text layer', Icon: RefreshCw, onPick: () => acts.onReadAgain(pkg) },
    acts.onAiRead && pkg.files.length > 0 && { key: 'ai', label: 'Read With Nexus AI', hint: 'Sends the PDF text to the AI model', Icon: Sparkles, onPick: () => acts.onAiRead(pkg) },
    acts.onRename && { key: 'rename', sep: true, label: 'Rename...', Icon: Pencil, onPick: () => acts.onRename(pkg) },
    acts.onSender && { key: 'sender', label: 'Who Sent It...', Icon: UserRound, onPick: () => acts.onSender(pkg) },
    acts.onMove && { key: 'move', label: acts.moveLabel || 'Move to a Deal...', Icon: FolderInput, onPick: () => acts.onMove(pkg) },
    acts.onRemove && { key: 'remove', sep: true, label: 'Remove', hint: 'It can be brought back right after', Icon: Trash2, onPick: () => acts.onRemove(pkg) },
  ].filter(Boolean) : [];
  return (
    <div style={{ borderTop: '1px solid var(--line)', padding: '14px 0 12px' }} data-testid="uw-package">
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: FS.title, fontWeight: 700, color: 'var(--ink)' }}>{pkg.name}</div>
          <div style={HINT}>
            {[pkg.sender ? `From ${pkg.sender}` : '', `Received ${day(pkg.createdAt)}${pkg.createdByName ? ` by ${pkg.createdByName}` : ''}`].filter(Boolean).join(' - ')}
          </div>
        </div>
        {busy && <span style={{ ...HINT, whiteSpace: 'nowrap' }} role="status">{busy}...</span>}
        {items.length > 0 && <MenuButton iconOnly ariaLabel={`More for ${pkg.name}`} items={items} disabled={!!busy} />}
      </div>
      {pkg.files.length > 0 ? (
        <div style={{ display: 'flex', gap: '4px 18px', flexWrap: 'wrap', margin: '8px 0 4px' }}>
          {pkg.files.map((f) => (
            <a key={f.id} href={f.url} target="_blank" rel="noreferrer" className="uw-link" style={{ fontSize: FS.body, fontWeight: 500, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <FileText size={14} aria-hidden="true" />{f.name}{f.size ? <span style={{ ...HINT, fontWeight: 400 }}>{sizeWords(f.size)}</span> : null}
            </a>
          ))}
        </div>
      ) : (
        <div style={{ ...HINT, margin: '8px 0 4px' }}>
          {pkg.readings.some((r) => r.source === 'operations') ? 'No file was uploaded: this is what Operations held for the facility when it was brought in.'
            : 'No files are stored with this package - it was read by an assistant from files that were not added here.'}
        </div>
      )}
      {said && said.map((s) => (
        <div key={s.name} style={HINT}>{s.name}: {s.said}.{s.scan ? ' Your own assistant can read it - see below.' : ''}</div>
      ))}
      {pkg.readings.length > 0
        ? <div style={{ marginTop: 6 }}>{pkg.readings.map((r) => <ReadingLine key={r.id} r={r} onOpen={(x) => onOpenReading(pkg, x)} />)}</div>
        : <div style={{ ...HINT, marginTop: 6 }}>Nothing has been read out of it yet.</div>}
      {children}
    </div>
  );
}
