// What the Nexus Map says about one thing on it (What's New > Map, Neil
// 12/09/2026): a module, a part under every module, or an outside system.
// Plain sentences and rows parted by hairlines - no boxes, no pills. The same
// body is docked beside the map on a computer and rides a sheet on a phone.
import { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { NX, btn } from '../tasks/theme';
import { FS } from '../lib/typeScale';
import { formatDate } from '../lib/datetime';
import { SHELL } from './about';
import { NodeDot } from './MapCanvas';
import { behindSentence, builtOf, builtSentence, latestOf, plural, pullLine, recentOf, recentSentence, systemsOf, tiesOf } from './model';
import UnderTheHood from './UnderTheHood';

const TIES_SHOWN = 6;
const UPDATES_SHOWN = 5;
const PULLS_SHOWN = 6;

const para = { margin: '0 0 8px', fontSize: FS.body, lineHeight: 1.55, color: NX.ink };
const quiet = { fontSize: FS.label, color: NX.dim };

function Section({ title, children }) {
  return (
    <section style={{ marginTop: 22 }}>
      <h3 style={{ margin: '0 0 4px', fontSize: FS.body, fontWeight: 700, color: NX.ink }}>{title}</h3>
      {children}
    </section>
  );
}

// A row that opens another thing on the map.
function NodeRow({ model, nodeKey, words, onPick }) {
  const node = model.nodes.get(nodeKey);
  if (!node) return null;
  return (
    <button type="button" className="nxmap-row" onClick={() => onPick(nodeKey)}>
      <span style={{ fontSize: FS.body, fontWeight: 600, flexShrink: 0 }}>{node.label}</span>
      {words && <span style={{ ...quiet, minWidth: 0 }}>{words}</span>}
    </button>
  );
}

function UpdateRows({ updates, onOpenEntry, where = false }) {
  return (
    <div>
      {updates.map((u) => (
        <button key={u.id} type="button" className="nxmap-row" onClick={() => onOpenEntry?.(u.id)}>
          <span style={{ fontSize: FS.body, minWidth: 0, flex: 1 }}>{u.title}</span>
          <span style={{ ...quiet, flexShrink: 0 }}>{where && u.where ? `${u.where} - ` : ''}{formatDate(u.at)}</span>
        </button>
      ))}
    </div>
  );
}

function ChangedLately({ model, node, now, onOpenEntry, onSeeAll }) {
  const all = recentOf(model, node.key, 0, now);
  if (!all.length) return null;
  const month = recentOf(model, node.key, 30, now).length;
  return (
    <Section title="Changed Lately">
      <p style={{ ...para, color: NX.dim }}>
        {month ? `${plural(month, 'update', 'updates')} in the last 30 days.` : `Nothing in the last 30 days. The last update was on ${formatDate(all[0].at)}.`}
      </p>
      <UpdateRows updates={all.slice(0, UPDATES_SHOWN)} onOpenEntry={onOpenEntry} />
      {onSeeAll && node.places?.length > 0 && (
        <button type="button" className="nxmap-text-btn" style={{ marginTop: 6 }} onClick={() => onSeeAll(node.places)}>
          See All {all.length > UPDATES_SHOWN ? `${all.length} ` : ''}in the Timeline
        </button>
      )}
    </Section>
  );
}

// Pull requests open on GitHub. Each row opens it there, in a new tab.
function PullRows({ pulls, where = false }) {
  return (
    <div>
      {pulls.map((p) => (
        <a key={p.number} className="nxmap-row" data-stack data-pull={p.number} href={p.url || undefined} target="_blank" rel="noopener noreferrer">
          <span style={{ fontSize: FS.body }}>{p.title}</span>
          <span style={quiet}>{pullLine(p, { where })}</span>
        </a>
      ))}
    </div>
  );
}

function BeingBuilt({ model, node }) {
  const [all, setAll] = useState(false);
  const pulls = builtOf(model, node.key);
  if (!pulls.length) return null;
  const few = pulls.length <= PULLS_SHOWN + 2;
  return (
    <Section title="Being Built Now">
      <p style={{ ...para, color: NX.dim }}>
        {plural(pulls.length, 'pull request that touches', 'pull requests that touch')} {node.label} {pulls.length === 1 ? 'is' : 'are'} open on GitHub.
      </p>
      <PullRows pulls={all || few ? pulls : pulls.slice(0, PULLS_SHOWN)} />
      {!few && (
        <button type="button" className="nxmap-text-btn" style={{ marginTop: 6 }} onClick={() => setAll((v) => !v)}>
          {all ? 'Show Fewer' : `Show All ${pulls.length}`}
        </button>
      )}
    </Section>
  );
}

function Head({ node }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
      <NodeDot node={node} r={20} style={{ position: 'static', flexShrink: 0, borderStyle: node.kind === 'system' ? 'dashed' : 'solid' }} />
      <div style={{ minWidth: 0 }}>
        <h2 style={{ margin: 0, fontSize: FS.section, fontWeight: 700, color: NX.ink, lineHeight: 1.25 }}>{node.label}</h2>
        <div style={quiet}>{node.kind === 'module' ? 'Module' : node.kind === 'system' ? 'Outside System' : 'Under Every Module'}</div>
      </div>
    </div>
  );
}

function ModuleBody({ model, node, now, onPick, onOpenEntry, onSeeAll, onOpenModule }) {
  const [allTies, setAllTies] = useState(false);
  const ties = tiesOf(model, node.key);
  // Two rows more is not worth a button.
  const few = ties.length <= TIES_SHOWN + 2;
  const shown = allTies || few ? ties : ties.slice(0, TIES_SHOWN);
  const systems = systemsOf(model, node.key).filter((s) => !s.off);
  return (
    <>
      <p style={para}>{node.about}</p>
      {onOpenModule && (
        <button type="button" style={{ ...btn('outline'), marginTop: 4 }} onClick={() => onOpenModule(node)}>
          Open {node.label}<ArrowUpRight size={15} aria-hidden="true" />
        </button>
      )}
      {node.pages.length > 0 && (
        <Section title="Pages">
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, columns: node.pages.length > 5 ? 2 : 1, columnGap: 18 }}>
            {node.pages.map((p) => (
              <li key={p} style={{ fontSize: FS.body, lineHeight: 1.9, color: NX.ink, breakInside: 'avoid' }}>{p}</li>
            ))}
          </ul>
        </Section>
      )}
      {ties.length > 0 && (
        <Section title="Works With">
          <div>{shown.map((t) => <NodeRow key={t.key} model={model} nodeKey={t.key} words={t.how} onPick={onPick} />)}</div>
          {!few && (
            <button type="button" className="nxmap-text-btn" style={{ marginTop: 6 }} onClick={() => setAllTies((v) => !v)}>
              {allTies ? 'Show Fewer' : `Show All ${ties.length}`}
            </button>
          )}
        </Section>
      )}
      {systems.length > 0 && (
        <Section title="Talks To">
          <div>{systems.map((s) => <NodeRow key={s.key} model={model} nodeKey={s.key} onPick={onPick} />)}</div>
        </Section>
      )}
      <BeingBuilt model={model} node={node} />
      <ChangedLately model={model} node={node} now={now} onOpenEntry={onOpenEntry} onSeeAll={onSeeAll} />
      <Section title="Behind It">
        <p style={{ ...para, color: NX.dim }}>{behindSentence(model, node)}</p>
      </Section>
      {node.jobs.length > 0 && (
        <Section title="Runs by Itself">
          <div>{node.jobs.map((j) => <div key={j} className="nxmap-row" data-plain style={{ fontSize: FS.body }}>{j}</div>)}</div>
        </Section>
      )}
    </>
  );
}

function SystemBody({ model, node, onPick }) {
  return (
    <>
      <p style={para}>{node.about}</p>
      {!node.off && node.used.length > 0 && (
        <Section title="Used By">
          {node.everywhere && <p style={{ ...para, color: NX.dim }}>Used across Nexus, by {plural(node.used.length, 'module', 'modules')}.</p>}
          <div>{node.used.map((k) => <NodeRow key={k} model={model} nodeKey={k} onPick={onPick} />)}</div>
        </Section>
      )}
    </>
  );
}

function FoundationBody({ model, node, now, onPick, onOpenEntry, onSeeAll }) {
  return (
    <>
      <p style={para}>{node.about}</p>
      {node.unit && node.count > 0 && (
        <p style={{ ...para, color: NX.dim }}>This build has {plural(node.count, node.unit[0], node.unit[1])}.</p>
      )}
      {node.key === SHELL && node.files > 0 && <p style={{ ...para, color: NX.dim }}>{behindSentence(model, node)}</p>}
      {node.runsOn && (
        <Section title="Runs On">
          <p style={para}><strong style={{ fontWeight: 600 }}>{node.runsOn.name}.</strong> {node.runsOn.about}</p>
        </Section>
      )}
      {node.key === 'jobs' && model.jobsBy.map((g) => (
        <Section key={g.key} title={g.label}>
          <div>{g.jobs.map((j) => <div key={j} className="nxmap-row" data-plain style={{ fontSize: FS.body }}>{j}</div>)}</div>
          {model.nodes.get(g.key)?.kind === 'module' && (
            <button type="button" className="nxmap-text-btn" style={{ marginTop: 4 }} onClick={() => onPick(g.key)}>Show {g.label} on the Map</button>
          )}
        </Section>
      ))}
      {node.key === SHELL && <BeingBuilt model={model} node={node} />}
      {node.key === SHELL && <ChangedLately model={model} node={node} now={now} onOpenEntry={onOpenEntry} onSeeAll={onSeeAll} />}
    </>
  );
}

// One thing on the map, in words.
export function NodeDetails({ model, nodeKey, now, onPick, onOpenEntry, onSeeAll, onOpenModule, head = true, detail = null }) {
  const node = model.nodes.get(nodeKey);
  if (!node) return null;
  return (
    <div data-nxmap-details={nodeKey}>
      {head && <Head node={node} />}
      {node.kind === 'module' && <ModuleBody model={model} node={node} now={now} onPick={onPick} onOpenEntry={onOpenEntry} onSeeAll={onSeeAll} onOpenModule={onOpenModule} />}
      {node.kind === 'system' && <SystemBody model={model} node={node} onPick={onPick} />}
      {node.kind === 'foundation' && <FoundationBody model={model} node={node} now={now} onPick={onPick} onOpenEntry={onOpenEntry} onSeeAll={onSeeAll} />}
      {detail && <UnderTheHood detail={detail} model={model} node={node} />}
    </div>
  );
}

// Nothing picked: how to read the map, and what changed lately everywhere.
// `building`: the server reads GitHub here, so the map can show open work.
export function Overview({ model, now, onOpenEntry, building = false }) {
  const latest = latestOf(model, 6);
  return (
    <div data-nxmap-overview>
      <h2 style={{ margin: '0 0 10px', fontSize: FS.section, fontWeight: 700, color: NX.ink }}>How to Read This Map</h2>
      <p style={para}>Each circle is a module from the left menu, under the same headings. A bigger circle is a bigger module.</p>
      <p style={para}>A line joins two modules that share screens, data or records. Pick a module to see every line it has, the pages in it and what changed in it.</p>
      <p style={para}>Under Every Module is what they all stand on. Outside Systems are the other products Nexus talks to, drawn with a dashed circle.</p>
      {building && <p style={para}>Being Built shows, in orange, the modules with work open on GitHub right now. It follows each pull request as it opens, changes and merges.</p>}
      {building && model.open.length > 0 && (
        <Section title="Being Built Now">
          <p style={{ ...para, color: NX.dim }}>{builtSentence(model)}</p>
          <PullRows pulls={model.open.slice(0, PULLS_SHOWN)} where />
        </Section>
      )}
      {latest.length > 0 && (
        <Section title="Changed Lately">
          <p style={{ ...para, color: NX.dim }}>{recentSentence(model, 30, now)}</p>
          <UpdateRows updates={latest} onOpenEntry={onOpenEntry} where />
        </Section>
      )}
    </div>
  );
}
