// What the Nexus Map says about one thing on it (What's New > Map, Neil
// 12/09/2026): a module, a part under every module, or an outside system.
// Plain sentences and rows parted by hairlines - no boxes, no pills. The same
// body is docked beside the map on a computer and rides a sheet on a phone.
import { useState } from 'react';
import { ArrowUpRight, Bell, BellOff } from 'lucide-react';
import { NX, btn } from '../tasks/theme';
import { FS } from '../lib/typeScale';
import { formatDate } from '../lib/datetime';
import { SHELL } from './about';
import { NodeDot } from './MapCanvas';
import {
  behindSentence, builtOf, builtSentence, codeSentence, flowsOf, flowWords, historyOf, latestOf, plural, pullLine,
  recentOf, recentSentence, systemsOf, testedOf,
} from './model';
import UnderTheHood from './UnderTheHood';
import Term from './Term';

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
          <span style={{ ...quiet, flexShrink: 0 }}>{where && u.where ? `${u.where} - ` : ''}{u.live === false ? 'Testing - ' : ''}{formatDate(u.at)}</span>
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

// Merged to the dev site, not in production yet. A row opens the pull
// request on GitHub, or the update in What's New.
function TestingRows({ rows, onOpenEntry, where = false }) {
  return (
    <div>
      {rows.map((r) => (r.url ? (
        <a key={`p${r.number}`} className="nxmap-row" data-stack href={r.url} target="_blank" rel="noopener noreferrer">
          <span style={{ fontSize: FS.body }}>{r.title}</span>
          <span style={quiet}>{[`#${r.number}`, r.at ? `merged ${formatDate(r.at)}` : '', where && r.where.length ? r.where.slice(0, 3).join(', ') : ''].filter(Boolean).join(' - ')}</span>
        </a>
      ) : (
        <button key={`u${r.id}`} type="button" className="nxmap-row" data-stack onClick={() => onOpenEntry?.(r.id)}>
          <span style={{ fontSize: FS.body }}>{r.title}</span>
          <span style={quiet}>{[r.at ? formatDate(r.at) : '', where && r.where.length ? r.where.slice(0, 3).join(', ') : ''].filter(Boolean).join(' - ')}</span>
        </button>
      )))}
    </div>
  );
}

function Testing({ model, node, onOpenEntry }) {
  const rows = testedOf(model, node.key);
  if (!rows.length) return null;
  return (
    <Section title="Testing on the Dev Site">
      <p style={{ ...para, color: NX.dim }}>
        {plural(rows.length, 'finished change touches', 'finished changes touch')} {node.label} and {rows.length === 1 ? 'is' : 'are'} on the <Term word="dev site">dev site</Term>, not in <Term word="production">production</Term> yet.
      </p>
      <TestingRows rows={rows.slice(0, PULLS_SHOWN)} onOpenEntry={onOpenEntry} />
    </Section>
  );
}

// Gets From / Gives To: what flows between this module and the others, in
// the words of what each keeps (Round 2).
function FlowList({ model, rows, words, onPick, limit = TIES_SHOWN }) {
  const [all, setAll] = useState(false);
  const few = rows.length <= limit + 2;
  const shown = all || few ? rows : rows.slice(0, limit);
  return (
    <>
      <div>{shown.map((f) => <NodeRow key={f.key} model={model} nodeKey={f.key} words={words(f)} onPick={onPick} />)}</div>
      {!few && (
        <button type="button" className="nxmap-text-btn" style={{ marginTop: 6 }} onClick={() => setAll((v) => !v)}>
          {all ? 'Show Fewer' : `Show All ${rows.length}`}
        </button>
      )}
    </>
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

function ModuleBody({ model, node, now, onPick, onOpenEntry, onSeeAll, onOpenModule, onOpenPage, mayOpenPage, following, onFollow }) {
  const { gets, gives } = flowsOf(model, node.key);
  const systems = systemsOf(model, node.key).filter((s) => !s.off);
  return (
    <>
      <p style={para}>{node.about}</p>
      {(onOpenModule || onFollow) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
          {onOpenModule && (
            <button type="button" style={btn('outline')} onClick={() => onOpenModule(node)}>
              Open {node.label}<ArrowUpRight size={15} aria-hidden="true" />
            </button>
          )}
          {onFollow && (
            <button type="button" style={btn('ghost')} aria-pressed={!!following} onClick={() => onFollow(node, !following)}
              title={following ? `Stop following ${node.label}` : `Hear in the bell when an update touches ${node.label}`}>
              {following ? <BellOff size={15} aria-hidden="true" /> : <Bell size={15} aria-hidden="true" />}
              {following ? `Following ${node.label}` : `Follow ${node.label}`}
            </button>
          )}
        </div>
      )}
      {node.pages.length > 0 && (
        <Section title="Pages">
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, columns: node.pages.length > 5 ? 2 : 1, columnGap: 18 }}>
            {node.pages.map((p) => {
              const tab = node.subs?.[p];
              const opens = tab && onOpenPage && mayOpenPage?.(tab);
              return (
                <li key={p} style={{ fontSize: FS.body, lineHeight: 1.9, color: NX.ink, breakInside: 'avoid' }}>
                  {opens
                    ? <button type="button" className="nxmap-text-btn" style={{ padding: 0, fontWeight: 500 }} onClick={() => onOpenPage(node, tab)}>{p}</button>
                    : p}
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {gets.length > 0 && (
        <Section title="Gets From">
          <p style={{ ...para, color: NX.dim }}>What {node.label} gets from other modules.</p>
          <FlowList model={model} rows={gets} words={(f) => flowWords(model, f.key, f.parts)} onPick={onPick} />
        </Section>
      )}
      {gives.length > 0 && (
        <Section title="Gives To">
          <p style={{ ...para, color: NX.dim }}>The modules that get something from {node.label}.</p>
          <FlowList model={model} rows={gives} words={(f) => flowWords(model, node.key, f.parts)} onPick={onPick} />
        </Section>
      )}
      {systems.length > 0 && (
        <Section title="Talks To">
          <div>{systems.map((s) => <NodeRow key={s.key} model={model} nodeKey={s.key} onPick={onPick} />)}</div>
        </Section>
      )}
      <BeingBuilt model={model} node={node} />
      <Testing model={model} node={node} onOpenEntry={onOpenEntry} />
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
      {node.key === SHELL && <Testing model={model} node={node} onOpenEntry={onOpenEntry} />}
      {node.key === SHELL && <ChangedLately model={model} node={node} now={now} onOpenEntry={onOpenEntry} onSeeAll={onSeeAll} />}
    </>
  );
}

// One thing on the map, in words.
export function NodeDetails({
  model, nodeKey, now, onPick, onOpenEntry, onSeeAll, onOpenModule, onOpenPage, mayOpenPage, following, onFollow, head = true, detail = null,
}) {
  const node = model.nodes.get(nodeKey);
  if (!node) return null;
  return (
    <div data-nxmap-details={nodeKey}>
      {head && <Head node={node} />}
      {node.kind === 'module' && (
        <ModuleBody model={model} node={node} now={now} onPick={onPick} onOpenEntry={onOpenEntry} onSeeAll={onSeeAll} onOpenModule={onOpenModule}
          onOpenPage={onOpenPage} mayOpenPage={mayOpenPage} following={following} onFollow={onFollow} />
      )}
      {node.kind === 'system' && <SystemBody model={model} node={node} onPick={onPick} />}
      {node.kind === 'foundation' && <FoundationBody model={model} node={node} now={now} onPick={onPick} onOpenEntry={onOpenEntry} onSeeAll={onSeeAll} />}
      {detail && <UnderTheHood detail={detail} model={model} node={node} />}
    </div>
  );
}

// Nothing picked: how to read the map, in plain words with each term
// explained where it appears, then what is on its way, what changed in how
// Nexus fits together, and what changed lately.
// What is changing, as lists: being built, testing, how the map changed and
// what changed lately. Under the map in Changes on a computer (`columns`),
// and at the foot of How to Read This Map. Null when there is nothing to list.
export function ChangeLists({ model, now, onOpenEntry, building = false, columns = false }) {
  const latest = latestOf(model, 6);
  const history = historyOf(model, 6);
  const built = building && model.open.length > 0;
  if (!built && !model.testing.length && !history.length && !latest.length) return null;
  return (
    <div data-nxmap-lists style={columns ? { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', columnGap: 48, alignItems: 'start' } : undefined}>
      {built && (
        <Section title="Being Built Now">
          <p style={{ ...para, color: NX.dim }}>{builtSentence(model)}</p>
          <PullRows pulls={model.open.slice(0, PULLS_SHOWN)} where />
        </Section>
      )}
      {model.testing.length > 0 && (
        <Section title="Testing on the Dev Site">
          <p style={{ ...para, color: NX.dim }}>
            {plural(model.testing.length, 'finished change is', 'finished changes are')} on the dev site, not in production yet.
          </p>
          <TestingRows rows={model.testing.slice(0, PULLS_SHOWN)} onOpenEntry={onOpenEntry} where />
        </Section>
      )}
      {history.length > 0 && (
        <Section title="How the Map Changed">
          <div>
            {history.map((u) => (
              <button key={u.id} type="button" className="nxmap-row" data-stack onClick={() => onOpenEntry?.(u.id)}>
                {u.changes.slice(0, 3).map((c) => <span key={c} style={{ fontSize: FS.body }}>{c}</span>)}
                <span style={quiet}>{u.title} - {formatDate(u.at)}</span>
              </button>
            ))}
          </div>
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

export function Overview({ model, now, onOpenEntry, building = false, onTour, lists = true }) {
  return (
    <div data-nxmap-overview data-tour="nxmap-overview">
      <h2 style={{ margin: '0 0 10px', fontSize: FS.section, fontWeight: 700, color: NX.ink }}>How to Read This Map</h2>
      <p style={para}>
        Each circle is a <Term word="module">module</Term> from the left menu, under the same headings. A bigger circle is a bigger module.
      </p>
      <p style={para}>
        Pick a module to see its <Term word="connection">connections</Term>: what it gets from other modules, and what it gives them. The arrows show which way things flow.
      </p>
      <p style={para}>
        <Term word="under every module">Under Every Module</Term> is what they all stand on. <Term word="outside system">Outside Systems</Term> are the other products Nexus talks to, drawn with a dashed circle.
      </p>
      <p style={para}>
        Changes follows every change on its way: <Term word="being built">being built</Term> (orange), <Term word="testing">testing</Term> on the dev site (a dashed ring) and <Term word="live">live</Term> (a filled ring).
      </p>
      {onTour && <button type="button" className="nxmap-text-btn" onClick={onTour}>Take the Tour</button>}
      {lists && <ChangeLists model={model} now={now} onOpenEntry={onOpenEntry} building={building} />}
      <p style={{ ...para, color: NX.dim, marginTop: 22 }}>{codeSentence(model)}</p>
    </div>
  );
}
