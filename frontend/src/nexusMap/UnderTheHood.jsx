// Under the Hood (What's New > Map; Neil, 12/09/2026: "Server side detail for
// IT"): the names behind a module - its server files and their routes, its
// tables, its jobs, where its screens live, and one example of why it is tied
// to each module it works with. The server hands this to IT only
// (GET /nexus-map/detail); for everyone else the section is not drawn at all.
// The 11/17 look: rows parted by hairlines, each group folded until asked for.
import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { NX } from '../tasks/theme';
import { FS } from '../lib/typeScale';
import { hoodOf, hoodSentence, hoodStamp, plural } from './model';

const quiet = { fontSize: FS.label, color: NX.dim };
const lines = (n) => `${Number(n).toLocaleString('en-US')} ${n === 1 ? 'line' : 'lines'}`;

// A group that stays folded until asked for.
function Fold({ title, words, children }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" className="nxmap-row nxmap-fold" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {typeof title === 'string'
          ? <span style={{ fontSize: FS.body, fontWeight: 600, flexShrink: 0 }}>{title}</span>
          : <span style={{ minWidth: 0 }}>{title}</span>}
        {words && <span style={{ ...quiet, flexShrink: 0 }}>{words}</span>}
        <ChevronRight size={15} aria-hidden="true" />
      </button>
      {open && <div style={{ padding: '2px 0 10px 14px' }}>{children}</div>}
    </div>
  );
}

const Code = ({ children, dim = false }) => <div className="nxmap-code" style={dim ? { color: NX.dim } : undefined}>{children}</div>;

function ModuleHood({ hood, model }) {
  return (
    <>
      {hood.server.length > 0 && (
        <Fold title="Server Files" words={String(hood.server.length)}>
          {hood.server.map((f) => (f.routes.length ? (
            <Fold key={f.file} title={<span className="nxmap-code">{f.file}</span>} words={`${plural(f.routes.length, 'route', 'routes')} - ${lines(f.lines)}`}>
              {f.routes.map(([method, path], i) => <Code key={`${method} ${path} ${i}`}><span style={{ color: NX.dim }}>{method}</span> {path}</Code>)}
            </Fold>
          ) : (
            <div key={f.file} className="nxmap-row" data-plain>
              <span className="nxmap-code" style={{ minWidth: 0 }}>{f.file}</span>
              <span style={{ ...quiet, flexShrink: 0 }}>{lines(f.lines)}</span>
            </div>
          )))}
        </Fold>
      )}
      {hood.records.length > 0 && (
        <Fold title="Tables" words={String(hood.records.length)}>
          {hood.records.map((t) => <Code key={t}>{t}</Code>)}
        </Fold>
      )}
      {hood.jobs.length > 0 && (
        <Fold title="Jobs" words={String(hood.jobs.length)}>
          {hood.jobs.map((j) => <Code key={j.key}>{j.label} <span style={{ color: NX.dim }}>{j.key}</span></Code>)}
        </Fold>
      )}
      {(hood.screens.length > 0 || hood.folders.length > 0) && (
        <Fold title="Screens" words={hood.folders.length ? plural(hood.folders.length, 'folder', 'folders') : ''}>
          {hood.folders.length > 0 && <Code dim>Folders: <span style={{ color: NX.ink }}>{hood.folders.map((d) => `src/${d}`).join(', ')}</span></Code>}
          {hood.opens.map((o) => <Code key={o.view} dim>Opens at: <span style={{ color: NX.ink }}>src/{o.file}</span></Code>)}
          {hood.screens.length > 0 && <Code dim>Largest files:</Code>}
          {hood.screens.map((f) => <Code key={f.file}>src/{f.file} <span style={{ color: NX.dim }}>{lines(f.lines)}</span></Code>)}
        </Fold>
      )}
      {hood.ties.length > 0 && (
        <Fold title="Why It Is Tied" words={plural(hood.ties.length, 'module', 'modules')}>
          {hood.ties
            .map((t) => ({ ...t, label: model.nodes.get(t.key)?.label || t.key }))
            .sort((a, b) => a.label.localeCompare(b.label))
            .map((t) => (
              <Fold key={t.key} title={<span style={{ fontSize: FS.body, fontWeight: 600 }}>{t.label}</span>} words={plural(t.lines.length, 'example', 'examples')}>
                {t.lines.map((l) => <Code key={l}>{l}</Code>)}
              </Fold>
            ))}
        </Fold>
      )}
    </>
  );
}

export default function UnderTheHood({ detail, model, node }) {
  const hood = hoodOf(detail, node);
  if (!hood) return null;
  return (
    <section data-nxmap-hood style={{ marginTop: 22 }}>
      <h3 style={{ margin: '0 0 4px', fontSize: FS.body, fontWeight: 700, color: NX.ink }}>Under the Hood</h3>
      <p style={{ margin: '0 0 8px', fontSize: FS.body, lineHeight: 1.55, color: NX.dim }}>
        {hood.kind === 'module' ? `${hoodSentence(hood)} ` : `Reached from ${plural(hood.files.length, 'file', 'files')}. `}
        Only the IT team sees this. {hoodStamp(detail)}
      </p>
      {hood.kind === 'module'
        ? <ModuleHood hood={hood} model={model} />
        : <div>{hood.files.map((f) => <div key={f} className="nxmap-row" data-plain><span className="nxmap-code">{f}</span></div>)}</div>}
    </section>
  );
}
