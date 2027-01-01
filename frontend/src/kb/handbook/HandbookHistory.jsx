// What changed in the handbook, version by version and policy by policy, for
// everyone who reads it (Neil, 12/31/2026: "be very very clear as we make
// updates what the revisions are"). The server compares the published versions
// (backend/kb_handbook_changes.py); words taken out are struck through, words
// put in are underlined, so it reads without color too.
import { Fragment, useState } from 'react';
import { Modal } from '../../tasks/components';
import AsyncSection from '../../components/AsyncState';
import { fmtDate } from '../lib';
import { nameOf, policiesIn } from './handbookModel';

const SAYS = { added: 'Added', removed: 'Removed', changed: 'Changed', moved: 'Moved or Renamed', look: 'Formatting Changed', order: 'Order Changed' };

export function Changes({ rows, onGo = null }) {
  if (!rows?.length) return <p className="hb-none">Nothing changed in the handbook.</p>;
  return (
    <div className="hb-changes">
      {rows.map((r, i) => {
        const section = nameOf(r.section);
        const title = r.policy || section.title;
        return (
          <section key={i}>
            <h4>{onGo && r.kind !== 'removed' ? <button type="button" onClick={() => onGo(r)}>{title}</button> : title} <span className={`is-${r.kind}`}>{SAYS[r.kind]}</span></h4>
            {r.policy && <p className="hb-in-sec">{[section.label, section.title].filter(Boolean).join(': ')}</p>}
            {r.was && <p className="hb-in-sec">Was: {r.was}</p>}
            {r.text.map((parts, k) => (
              <p key={k}>{parts.map(([op, words], n) => (op === '+' ? <Fragment key={n}><ins>{words.trimEnd()}</ins> </Fragment> : op === '-' ? <Fragment key={n}><del>{words.trimEnd()}</del> </Fragment> : <span key={n}>{words}</span>))}</p>
            ))}
          </section>
        );
      })}
    </div>
  );
}

function Version({ v, open, onTurn, onGo }) {
  const count = policiesIn(v.changes);
  return (
    <section className="hb-ver">
      <h3>Version {v.version} <span>{fmtDate(v.published_at)}</span></h3>
      <p className="hb-in-sec">{v.first ? 'The first version in Nexus' : `${count} ${count === 1 ? 'change' : 'changes'}`}{v.author_name ? `, written by ${v.author_name}` : ''}{v.approved_by_name ? `, approved by ${v.approved_by_name}` : ''}.{v.signed_again ? ' Every California employee was asked to sign this version.' : ''}</p>
      {v.change_note && <p className="hb-why">{v.change_note}</p>}
      {!v.first && <button type="button" className="kb-btn" aria-expanded={open} onClick={onTurn}>{open ? 'Hide the Changes' : 'Show the Changes'}</button>}
      {open && !v.first && <Changes rows={v.changes} onGo={onGo} />}
    </section>
  );
}

export default function HandbookHistory({ versions, err, onRetry, onGo, onClose }) {
  const [turned, setTurned] = useState({});
  return (
    <Modal title="Revision History" onClose={onClose}>
      <div className="kb hb-history">
        <AsyncSection loading={!versions && !err} error={err ? new Error(err) : null} errorMessage={err} onRetry={onRetry}>
          {versions?.length > 0 && <p className="hb-key">Every version employees have read, the newest first. <ins>Words put in</ins> are underlined and <del>words taken out</del> are struck through.</p>}
          {versions?.map((v, i) => {
            const open = turned[v.id] ?? i === 0;
            return <Version key={v.id} v={v} open={open} onTurn={() => setTurned((t) => ({ ...t, [v.id]: !open }))} onGo={onGo} />;
          })}
          {versions && !versions.length && <p>Nothing has been published yet.</p>}
        </AsyncSection>
      </div>
    </Modal>
  );
}
