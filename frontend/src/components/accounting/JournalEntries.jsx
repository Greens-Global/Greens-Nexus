import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { useIsMobile } from '../../lib/useIsMobile';
import { SkeletonBlocks } from '../AsyncState';
import EntryDetail from './EntryDetail';
import { BarSearch, ControlBar } from './reportControls';
import NewEntryButton from './entryEditor/NewEntryButton';
import { EntryEditorSheet } from './entryEditor/EntryEditor';
import { TemplateCard } from './entryEditor/EntryPanels';
import { findLedgerEntry } from './entryEditor/findEntry';
import { dialog } from '../../ui/dialog';
import { money } from './entryEditor/entryModel';
import { ENTRIES_CHANGED } from './newEntry';
import './journalEntries.css';

// Accounting > Tools > Journal Entries (Neil, 12/30/2026: "create a place to
// make a new general journal entry just like Intacct with the default book of
// GJCA selected"). One place for the people who may post: what they have not
// posted yet, the entries they make again and again, and what went to Intacct
// from here. Every entry is written in the ONE editor (entryEditor/).

const has = (words, r, keys) => words.every((w) => keys.some((k) => String(r[k] ?? '').toLowerCase().includes(w)));
const REPEAT = { month: 'Every month', quarter: 'Every quarter', year: 'Every year' };

// `open` is where a bell leads: `draft:<id>`, an entry of mine not in Intacct yet.
export default function JournalEntries({ open: lead = '' }) {
  const phone = useIsMobile('(max-width: 640px)');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [fresh, setFresh] = useState(() => (lead.startsWith('draft:') ? { draftId: lead.slice(6) } : null));     // what the editor starts from
  const [changing, setChanging] = useState(null);          // the template being changed
  const [opening, setOpening] = useState('');
  const [said, setSaid] = useState('');
  const [entry, setEntry] = useState(null);                // a posted entry being read
  const read = useCallback(() => api.journalEntryHome().then((d) => { setData(d); setError(''); }).catch((e) => setError(e?.message || 'Could not read the journal entries.')), []);
  useEffect(() => { read(); }, [read]);
  // One written from the top bar over this page: its draft or its post shows here at once.
  useEffect(() => { window.addEventListener(ENTRIES_CHANGED, read); return () => window.removeEventListener(ENTRIES_CHANGED, read); }, [read]);

  const openPosted = async (p) => {
    setOpening(p.id); setSaid('');
    try {
      const hit = await findLedgerEntry({ recordNo: p.entryNo.replace(/^IA-/, ''), journal: p.journal, date: p.date });
      if (hit) setEntry(hit); else setSaid(`Entry ${p.number} is in Intacct. It opens here after the next Intacct sync, in a few minutes.`);
    } catch (e) { setSaid(e?.message || 'Could not open the entry.'); } finally { setOpening(''); }
  };
  const removeTemplate = () => dialog.confirm('It stops making drafts and leaves this list. Entries already made from it stay.', { title: `Remove "${changing.name}"?`, confirmText: 'Remove', cancelText: 'Keep It', danger: true })
    .then((ok) => (ok ? api.removeEntryTemplate(changing.id).then(() => { setChanging(null); read(); }) : null)).catch((e) => setSaid(e?.message || 'Could not remove the template.'));

  const words = useMemo(() => q.trim().toLowerCase().split(/\s+/).filter(Boolean), [q]);
  const drafts = (data?.drafts || []).filter((r) => has(words, r, ['description', 'journal']));
  const templates = (data?.templates || []).filter((r) => has(words, r, ['name', 'journal']));
  const posted = (data?.posted || []).filter((r) => has(words, r, ['description', 'journal', 'number', 'byName']));
  const waiting = data ? [data.drafts.length ? `${data.drafts.length} ${data.drafts.length === 1 ? 'draft' : 'drafts'} not posted yet` : 'Nothing waiting to be posted', data.templates.length && `${data.templates.length} saved ${data.templates.length === 1 ? 'template' : 'templates'}`].filter(Boolean).join(', ') : '';

  return (
    <div className="je">
      <ControlBar keepWords>
        <span className="je-said">{waiting && `${waiting}.`}</span>
        <BarSearch value={q} onChange={setQ} label="Search the entries" placeholder="Search description, number, person..." width={260} />
        <div className="acct-bar-end">
          <NewEntryButton backTo="Journal Entries" onPosted={read} onLeft={read} templates={data?.templates || []} />
        </div>
      </ControlBar>
      {error && <p className="is-bad" role="alert">{error}</p>}
      {said && <p className="je-dim" role="status">{said}</p>}
      {!data && !error && <SkeletonBlocks count={5} />}
      {data && phone && <p className="je-dim">A journal entry is written on a computer. You can read the posted ones here.</p>}

      {data && drafts.length > 0 && (
        <section aria-label="Not Posted Yet">
          <h2>Not Posted Yet</h2>
          <table className="je-rows">
            <thead><tr><th scope="col">Description</th><th scope="col">Journal</th><th scope="col">Posting Date</th><th scope="col" className="is-num">Amount</th><th scope="col">Last Saved</th><th scope="col" aria-label="Actions" /></tr></thead>
            <tbody>{drafts.map((d) => (
              <tr key={d.id}>
                <td><b>{d.description || 'No description yet'}</b>{d.state === 'check' && <span className="is-bad"> Check it in Intacct</span>}{d.state === 'posting' && <span className="je-dim"> Being posted now</span>}{d.owed ? <span className="is-warn"> Out by {money(d.owed)}</span> : null}{d.origin?.kind === 'template' && <span className="je-dim"> From a template</span>}</td>
                <td>{d.journal}</td><td>{formatDate(d.date)}</td><td className="is-num">{money(d.cents)}</td><td className="je-dim">{formatDateTime(d.savedAt)}</td>
                <td className="je-do">{!phone && <button type="button" className="ee-quiet is-set" onClick={() => setFresh({ draftId: d.id })}>Finish It</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}

      {data && templates.length > 0 && (
        <section aria-label="Templates">
          <h2>Templates</h2>
          <table className="je-rows">
            <thead><tr><th scope="col">Name</th><th scope="col">Journal</th><th scope="col">Repeats</th><th scope="col" className="is-num">Lines</th><th scope="col">Last Used</th><th scope="col" aria-label="Actions" /></tr></thead>
            <tbody>{templates.map((t) => (
              <tr key={t.id}>
                <td><b>{t.name}</b></td><td>{t.journal}</td>
                <td>{t.repeats ? <>{REPEAT[t.repeats]}, <span className="je-dim">next draft {formatDate(t.next)}</span></> : <span className="je-dim">When you use it</span>}</td>
                <td className="is-num">{t.lines}</td><td className="je-dim">{t.lastUsed ? formatDate(t.lastUsed) : 'Not used yet'}</td>
                <td className="je-do">{!phone && <button type="button" className="ee-quiet is-set" onClick={() => setFresh({ templateId: t.id })}>Use It</button>}{!phone && t.mine && <button type="button" className="ee-quiet" onClick={() => setChanging(t)}>Change</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}

      {data && (
        <section aria-label="Posted From Nexus">
          <h2>Posted From Nexus</h2>
          {!posted.length ? <p className="je-dim">{words.length ? 'No entry matches the search.' : 'Nothing has been posted from here yet.'}</p> : (
            <table className="je-rows">
              <thead><tr><th scope="col">Description</th><th scope="col">Journal</th><th scope="col">Posting Date</th><th scope="col" className="is-num">Amount</th><th scope="col">Posted By</th><th scope="col" aria-label="Actions" /></tr></thead>
              <tbody>{posted.map((p) => (
                <tr key={p.id}>
                  <td><button type="button" className="je-open" disabled={opening === p.id} onClick={() => openPosted(p)}>{p.description}</button> <span className="je-dim">{p.number}</span>{p.reverseOn && <span className="je-dim">, reverses {formatDate(p.reverseOn)}</span>}{p.reversedBy && <span className="je-dim">, reversed by {p.reversedBy}</span>}{p.note && <span className="je-note is-warn">{p.note}</span>}</td>
                  <td>{p.journal}</td><td>{formatDate(p.date)}</td><td className="is-num">{money(p.cents)}</td><td className="je-dim" title={formatDateTime(p.at)}>{p.byName}, {formatDate(p.at)}</td>
                  <td className="je-do">{!phone && <><button type="button" className="ee-quiet is-set" onClick={() => setFresh({ copyOf: p.entryId, entryNo: p.entryNo })}>Copy</button>{!p.reversedBy && !p.reverseOn && !p.crosses && <button type="button" className="ee-quiet is-set" onClick={() => setFresh({ reverseOf: p.entryId, entryNo: p.entryNo })}>Reverse</button>}</>}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>
      )}
      {fresh && <EntryEditorSheet fresh={fresh} backTo="Journal Entries" onClose={() => { setFresh(null); read(); }} onPosted={read} />}
      {changing && <TemplateCard template={changing} onClose={() => setChanging(null)} onRemove={removeTemplate} onSave={(t) => api.changeEntryTemplate(changing.id, t).then(() => () => { setChanging(null); read(); })} />}
      {entry && <EntryDetail key={entry.id} entryId={entry.id} entryNo={entry.no} onClose={() => setEntry(null)} panel />}
    </div>
  );
}
