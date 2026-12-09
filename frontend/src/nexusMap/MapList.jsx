// The Nexus Map as a list (Round 2, Neil 12/09/2026; promised in the first
// plan): the same groups, modules, shared parts and outside systems as rows,
// each saying in one line what it gets and gives. A phone opens on it; on a
// computer it is "Show as a List" under "...". It reads the same model and
// dims and lights rows by the same rules as the drawing (MapCanvas).
import { NodeDot } from './MapCanvas';
import { FOUNDATION_TITLE, SYSTEMS_TITLE } from './layout';
import { changesOf, changesWords, flowsOf, metaLine } from './model';

const names = (model, list, limit = 3) => {
  const labels = list.map((f) => model.nodes.get(f.key)?.label).filter(Boolean);
  const head = labels.slice(0, limit);
  const more = labels.length - head.length;
  if (more > 0) return `${head.join(', ')} and ${more} more`;
  return head.length <= 1 ? head.join('') : `${head.slice(0, -1).join(', ')} and ${head[head.length - 1]}`;
};

// "Gets from People and Tasks. Gives to Dashboard."
export function flowLine(model, key) {
  const { gets, gives } = flowsOf(model, key);
  const parts = [];
  if (gets.length) parts.push(`Gets from ${names(model, gets)}.`);
  if (gives.length) parts.push(`Gives to ${names(model, gives)}.`);
  return parts.join(' ');
}

function Row({ model, nodeKey, picked, onPick, lens, days, hits, now, ripple }) {
  const node = model.nodes.get(nodeKey);
  if (!node) return null;
  const c = lens === 'changes' ? changesOf(model, nodeKey, days, now) : null;
  const any = c ? c.built + c.testing + c.live > 0 : false;
  const via = hits ? hits.get(nodeKey) : undefined;
  const inRipple = ripple ? ripple.touched.has(nodeKey) || ripple.near.has(nodeKey) : false;
  const dim = hits ? !hits.has(nodeKey) : ripple ? !inRipple : c ? !any : false;
  const meta = via ? `Has ${via}`
    : ripple && ripple.touched.has(nodeKey) ? 'Changed by this update'
      : ripple && ripple.near.has(nodeKey) ? 'May notice it'
        : c && any ? changesWords(c) : node.kind === 'module' ? flowLine(model, nodeKey) || metaLine(node) : metaLine(node);
  const cls = [
    'nxmap-lrow', `is-${node.kind}`, dim ? 'is-dim' : '', picked === nodeKey ? 'is-picked' : '',
    ripple && ripple.touched.has(nodeKey) ? 'is-changed' : '', ripple && ripple.near.has(nodeKey) ? 'is-near' : '',
    c && c.built ? 'is-building' : c && c.testing ? 'is-testing' : c && c.live ? 'is-changed' : '',
  ].filter(Boolean).join(' ');
  return (
    <button type="button" className={cls} data-node={nodeKey} aria-pressed={picked === nodeKey}
      onClick={() => onPick(picked === nodeKey ? null : nodeKey)}>
      <NodeDot node={node} r={15} style={{ position: 'static', flexShrink: 0 }} />
      <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <span className="nxmap-lname">{node.label}</span>
        {meta && <span className={`nxmap-lmeta${via ? ' is-hit' : ''}`}>{meta}</span>}
      </span>
    </button>
  );
}

export default function MapList(props) {
  const { model } = props;
  const section = (title, keys) => (keys.length > 0 && (
    <section key={title} style={{ marginBottom: 18 }}>
      <h3 className="nxmap-ltitle">{title}</h3>
      <div>{keys.map((k) => <Row key={k} nodeKey={k} {...props} />)}</div>
    </section>
  ));
  return (
    <div data-nxmap-list data-tour="nxmap-canvas">
      {model.groups.map((g) => section(g.label, g.keys))}
      {section(FOUNDATION_TITLE, model.foundation.filter((k) => model.nodes.has(k)))}
      {section(SYSTEMS_TITLE, model.systems)}
    </div>
  );
}
