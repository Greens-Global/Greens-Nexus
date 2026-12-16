// What's New > Map (Neil, 12/09/2026, plan
// https://claude.ai/artifact/UzreP78WktssPAv7TMBEv3): a picture of this copy
// of Nexus that draws itself. The build reads the code and writes
// /nexus-map.json (scripts/nexus-map); this screen joins it with the left
// menu, What's New's place list and the updates the page already holds.
// No AI, nothing stored, nothing kept by hand except one sentence per module
// (about.js). The 11/17 look: sentences, hairlines, no boxes.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, MoreHorizontal, Download, Link2, X, Compass, List, Waypoints } from 'lucide-react';
import { TOUR_EVENT } from '../tasks/changelogLifecycle';
import { NX, FONT, btn, input as inputStyle } from '../tasks/theme';
import { useClickOutside } from '../tasks/components';
import { BottomSheet } from '../tasks/MobileTaskBar';
import { FS } from '../lib/typeScale';
import { formatDate } from '../lib/datetime';
import { LoadingState } from '../components/AsyncState';
import { NAV, isNavItemVisible } from '../components/Sidebar';
import { orderNav, railSections, KICKERS } from '../components/navOrder';
import { SITE, placeOf } from '../lib/changelogPlaces';
import { useRole } from '../contexts/RoleContext';
import { useNexusMap, useMapServer } from './useNexusMap';
import { buildModel, changesSentence, find, followKey, leansSentence, rippleOf, sizeSentence, stampWords, stripCounts } from './model';
import MapCanvas, { NodeDot } from './MapCanvas';
import MapList from './MapList';
import { NodeDetails, Overview, ChangeLists } from './MapPanel';
import Term from './Term';
import { TOUR } from './tour';
import './nexusMap.css';

const SPANS = [7, 30, 90];
const HERE = 'whats-new';
// The views, by the word the address carries (`show=`); Connections carries
// none. Changed Lately and Being Built became ONE view, Changes (Round 2,
// Neil 12/09/2026) - their old words still land on it.
const LENSES = { changes: 'changes', changed: 'changes', building: 'changes' };
// The map's tour is offered once a browser, then lives under "...".
const TOUR_OFFERED = 'nx-map-tour-offered';
const tourOffered = () => { try { return localStorage.getItem(TOUR_OFFERED) === '1'; } catch { return true; } };
const markTourOffered = () => { try { localStorage.setItem(TOUR_OFFERED, '1'); } catch { /* fine */ } };


const seg = (on) => ({
  ...btn('ghost'), minHeight: 32, fontSize: FS.body, fontWeight: on ? 700 : 500,
  color: on ? NX.ink : NX.dim, background: on ? NX.hover : 'transparent',
  flexShrink: 0, whiteSpace: 'nowrap',
});

export default function NexusMap({
  entries = [], whenOf, stageOf, onOpenEntry, onSeeAll, query, flash, isMobile = false, subscription = null, onFollow, focusUpdate = '', actions = null,
}) {
  const { status, map, retry } = useNexusMap();
  const server = useMapServer();
  const role = useRole();
  const q0 = useMemo(() => query?.read?.() || new URLSearchParams(), [query]);
  const [picked, setPicked] = useState(() => q0.get('at') || null);
  const [lensAsked, setLens] = useState(() => LENSES[q0.get('show')] || 'links');
  const [days, setDays] = useState(() => (SPANS.includes(Number(q0.get('span'))) ? Number(q0.get('span')) : 30));
  // See on the Map: an update's modules lit (`update=` in the address).
  const [updateId, setUpdateId] = useState(() => q0.get('update') || '');
  // A phone opens on the list; a computer on the map (`as=list` either way).
  const [asList, setAsList] = useState(() => (q0.get('as') ? q0.get('as') === 'list' : isMobile));
  const [offerTour, setOfferTour] = useState(() => !tourOffered());
  // See on the Map pressed while the Map is already open ("<id>|<when>").
  useEffect(() => {
    const id = String(focusUpdate || '').split('|')[0];
    if (id) { setUpdateId(id); setPicked(null); }
  }, [focusUpdate]);
  const [text, setText] = useState('');
  const [sheet, setSheet] = useState(null);       // phone: 'details' | 'help'
  const [menu, setMenu] = useState(false);
  const [help, setHelp] = useState(false);   // a computer: How to Read This Map, on request
  const [drawing, setDrawing] = useState(false);
  const menuRef = useRef(null);
  const pictureRef = useRef(null);
  useClickOutside(menuRef, () => setMenu(false), menu);

  const rail = useMemo(() => railSections(orderNav(NAV), KICKERS), []);
  const pulls = server.pulls?.list;
  const testing = server.pulls?.testing;
  const model = useMemo(() => (map ? buildModel({
    map, nav: NAV, rail, firstGroup: KICKERS[0], site: SITE, placeOf, entries, whenOf, pulls, stageOf, testing,
  }) : null), [map, rail, entries, whenOf, pulls, stageOf, testing]);
  // Being built is known only when this server reads GitHub.
  const canBuild = !!server.pulls;
  const lens = lensAsked;
  // One "now" for every count on screen, taken when the tab opens.
  const [now] = useState(() => Date.now());

  const pickedKey = model && picked && model.nodes.has(picked) ? picked : null;
  const pick = (key) => {
    setPicked(key);
    query?.write?.({ at: key || '' });
    if (!key) setSheet((s) => (s === 'details' ? null : s));
  };
  const showLens = (next) => { setLens(next); query?.write?.({ show: LENSES[next] || '', span: next === 'changes' ? days : '' }); };
  const showDays = (n) => { setDays(n); query?.write?.({ span: n }); };
  const showAs = (list) => { setAsList(list); query?.write?.({ as: list === isMobile ? '' : list ? 'list' : 'map' }); };
  const clearUpdate = () => { setUpdateId(''); query?.write?.({ update: '' }); };
  const startTour = () => {
    setMenu(false);
    setOfferTour(false);
    markTourOffered();
    if (asList) setAsList(false);
    // The tour points at the side panel, which a computer shows only on request.
    if (!isMobile) setHelp(true);
    window.dispatchEvent(new CustomEvent(TOUR_EVENT, { detail: { tour: TOUR } }));
  };
  const skipTour = () => { setOfferTour(false); markTourOffered(); };

  // Escape lets go of what is picked (a sheet or a menu takes Escape first).
  useEffect(() => {
    if (!pickedKey || sheet || menu) return undefined;
    const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { setPicked(null); query?.write?.({ at: '' }); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [pickedKey, sheet, menu, query]);

  if (status === 'loading') return <LoadingState label="Loading the map" minHeight={320} />;
  if (status !== 'ready' || !model) {
    return (
      <div data-nxmap-missing style={{ padding: isMobile ? '18px 14px' : '24px 24px', maxWidth: 560, fontFamily: FONT }}>
        <p style={{ margin: '0 0 6px', fontSize: FS.title, fontWeight: 700, color: NX.ink }}>The Map Is Not Here Yet</p>
        <p style={{ margin: '0 0 14px', fontSize: FS.body, lineHeight: 1.55, color: NX.dim }}>
          The map is drawn each time Nexus is built, and this copy has none to show. It comes back by itself with the next release.
        </p>
        <button type="button" style={btn('outline')} onClick={retry}>Try Again</button>
      </div>
    );
  }

  const hits = text.trim() ? find(model, text) : null;
  const node = pickedKey ? model.nodes.get(pickedKey) : null;
  const ripple = updateId ? rippleOf(model, updateId) : null;
  const listed = (keys) => {
    const names = [...keys].map((k) => model.nodes.get(k)?.label).filter(Boolean);
    return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  };
  const strip = stripCounts(model, days, now);
  const mayOpenPage = (tab) => !tab?.minRole || !!role.can?.(tab.minRole);
  const openPage = (n, tab) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: n.key, sub: tab.sub } }));
  const follows = new Set(subscription?.modules || []);
  const follow = onFollow ? (n, on) => onFollow(followKey(n.key), on, n.label) : undefined;
  const mayOpen = (n) => n?.kind === 'module' && n.key !== HERE && !!n.navItem && isNavItemVisible(n.navItem, {
    isExternal: role.isExternal, can: role.can, myGrantedModules: role.myGrantedModules, qaEnabled: false,
  });
  const openModule = (n) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: n.key } }));

  const copyLink = async () => {
    setMenu(false);
    try {
      await navigator.clipboard.writeText(window.location.href);
      flash?.('Link copied.');
    } catch { flash?.('Could not copy the link.', true); }
  };
  const downloadPicture = async () => {
    if (drawing || !pictureRef.current) return;
    setDrawing(true);
    try {
      const { domToPng } = await import('modern-screenshot');
      const paper = getComputedStyle(document.documentElement).getPropertyValue('--nx-canvas').trim() || '#ffffff';
      const url = await domToPng(pictureRef.current, {
        scale: 2, backgroundColor: paper,
        filter: (el) => !(el instanceof Element && el.hasAttribute('data-nxmap-tools')),
      });
      const a = document.createElement('a');
      a.href = url;
      a.download = `Nexus Map ${formatDate(now).replaceAll('/', '-')}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      flash?.('Picture saved.');
    } catch { flash?.('Could not draw the picture.', true); }
    setDrawing(false);
    setMenu(false);
  };

  const details = (head = true) => (
    <NodeDetails model={model} nodeKey={pickedKey} now={now} head={head} onPick={pick} onOpenEntry={onOpenEntry}
      onSeeAll={onSeeAll} onOpenModule={mayOpen(node) ? openModule : undefined} detail={server.detail}
      onOpenPage={mayOpen(node) ? openPage : undefined} mayOpenPage={mayOpenPage}
      following={node ? follows.has(followKey(node.key)) : false} onFollow={node?.kind === 'module' ? follow : undefined} />
  );

  const tools = (
    <div data-nxmap-tools style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: isMobile ? '8px 0 0' : 0, minHeight: isMobile ? undefined : 36 }}>
      <label style={{ position: 'relative', flex: isMobile ? '1 1 100%' : '1 1 180px', maxWidth: isMobile ? undefined : 280, minWidth: 0 }}>
        <Search size={15} aria-hidden="true" style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: NX.faint, pointerEvents: 'none' }} />
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} aria-label="Find on the Map"
          placeholder="Find a module, page or system"
          style={{ ...inputStyle, paddingLeft: 32, fontSize: isMobile ? 16 /* type-ok: stops iOS zooming the page */ : FS.body }} />
      </label>
      {/* Three views and the menu stay on ONE line on a phone: the views swipe. */}
      <div role="group" aria-label="Show"
        style={{ display: 'flex', alignItems: 'center', gap: 2, ...(isMobile ? { flex: '1 1 0', minWidth: 0, overflowX: 'auto', scrollbarWidth: 'none' } : null) }}>
        <button type="button" aria-pressed={lens === 'links'} style={seg(lens === 'links')} onClick={() => showLens('links')}>Connections</button>
        <button type="button" aria-pressed={lens === 'changes'} style={seg(lens === 'changes')} onClick={() => showLens('changes')} data-tour="nxmap-changes">Changes</button>
      </div>
      {lens === 'changes' && (
        <div role="group" aria-label="How Far Back" style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {SPANS.map((n) => (
            <button key={n} type="button" aria-pressed={days === n} style={seg(days === n)} onClick={() => showDays(n)}>{n} Days</button>
          ))}
        </div>
      )}
      <div ref={menuRef} style={{ position: 'relative', marginLeft: isMobile ? 'auto' : 0 }}>
        <button type="button" aria-label="More" aria-haspopup="menu" aria-expanded={menu} title="More"
          style={{ ...btn('ghost'), width: 36, height: 32, padding: 0, justifyContent: 'center' }} onClick={() => setMenu((v) => !v)}>
          <MoreHorizontal size={18} aria-hidden="true" />
        </button>
        {menu && (
          <div role="menu" style={{
            position: 'absolute', right: 0, top: 36, zIndex: 5, minWidth: 220, padding: 4, borderRadius: 10,
            background: NX.surface, border: `1px solid ${NX.border}`, boxShadow: '0 10px 30px rgba(0,0,0,0.14)',
          }}>
            <button type="button" role="menuitem" disabled={drawing} onClick={downloadPicture}
              style={{ ...btn('ghost'), width: '100%', color: NX.ink, fontWeight: 500, minHeight: 36 }}>
              <Download size={15} aria-hidden="true" />{drawing ? 'Drawing the Picture…' : 'Download as a Picture'}
            </button>
            <button type="button" role="menuitem" onClick={copyLink}
              style={{ ...btn('ghost'), width: '100%', color: NX.ink, fontWeight: 500, minHeight: 36 }}>
              <Link2 size={15} aria-hidden="true" />Copy Link
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenu(false); showAs(!asList); }}
              style={{ ...btn('ghost'), width: '100%', color: NX.ink, fontWeight: 500, minHeight: 36 }}>
              {asList ? <Waypoints size={15} aria-hidden="true" /> : <List size={15} aria-hidden="true" />}{asList ? 'Show as a Map' : 'Show as a List'}
            </button>
            <button type="button" role="menuitem" onClick={startTour}
              style={{ ...btn('ghost'), width: '100%', color: NX.ink, fontWeight: 500, minHeight: 36 }}>
              <Compass size={15} aria-hidden="true" />Take the Tour
            </button>
          </div>
        )}
      </div>
      {!isMobile && actions}
    </div>
  );

  const picture = (
    <div ref={pictureRef} style={{ padding: isMobile ? '14px 12px 28px' : '14px 24px 28px' }}>
      {/* A computer: the tools and the module's buttons are the first line
          under the tabs; what the map says is one sentence under them. */}
      {!isMobile && tools}
      <p data-nxmap-size style={{ margin: isMobile ? 0 : '12px 0 0', maxWidth: isMobile ? 780 : 980, fontSize: FS.read, lineHeight: 1.55, color: NX.ink }}>
        {sizeSentence(model, { short: isMobile })}
        {!isMobile && lens === 'links' && !hits && !ripple && <span data-nxmap-leans style={{ color: NX.dim }}> {leansSentence(model)}</span>}
      </p>
      {isMobile && <button type="button" data-nxmap-tools className="nxmap-text-btn" style={{ marginTop: 2 }} onClick={() => setSheet('help')}>How to Read This Map</button>}
      {isMobile && tools}
      {isMobile && lens === 'links' && !hits && !ripple && (
        <p data-nxmap-leans style={{ margin: '12px 0 0', maxWidth: 780, fontSize: FS.body, color: NX.dim }}>{leansSentence(model)}</p>
      )}
      {lens === 'changes' && !hits && (
        <>
          <p className="nxmap-strip" data-nxmap-strip-steps aria-label="How a change travels">
            {canBuild && <><span><b>{strip.built.toLocaleString('en-US')}</b><Term word="being built">Being Built</Term></span><span className="nxmap-step-arrow" aria-hidden="true">→</span></>}
            {(model.testingKnown || strip.testing > 0) && <><span><b>{strip.testing.toLocaleString('en-US')}</b><Term word="testing">Testing on the Dev Site</Term></span><span className="nxmap-step-arrow" aria-hidden="true">→</span></>}
            <span><b>{strip.live.toLocaleString('en-US')}</b><Term word="live">Live</Term> in the last {days} days</span>
          </p>
          <p style={{ margin: '6px 0 0', fontSize: FS.body, color: NX.dim }}>{changesSentence(model, days, now)}</p>
        </>
      )}
      {ripple && !hits && (
        <p role="status" data-nxmap-ripple style={{ margin: '12px 0 0', maxWidth: 780, fontSize: FS.body, lineHeight: 1.55, color: NX.ink }}>
          <strong style={{ fontWeight: 600 }}>{ripple.title}</strong> changed {listed(ripple.touched)}.
          {ripple.near.size > 0 && <span style={{ color: NX.dim }}> It may also be noticed in {listed(ripple.near)}, which get something from {ripple.touched.size === 1 ? 'it' : 'them'}.</span>}
          {' '}<button type="button" className="nxmap-text-btn" onClick={clearUpdate}>Clear</button>
        </p>
      )}
      {offerTour && !isMobile && (
        <p data-nxmap-tour-offer style={{ margin: '10px 0 0', fontSize: FS.body, color: NX.dim }}>
          New to the map? <button type="button" className="nxmap-text-btn" onClick={startTour}>Take the Tour</button> - two minutes.
          {' '}<button type="button" className="nxmap-text-btn" style={{ color: NX.dim, fontWeight: 500 }} onClick={skipTour}>Not Now</button>
        </p>
      )}
      {hits && (
        <p role="status" style={{ margin: '12px 0 0', fontSize: FS.body, color: NX.dim }}>
          {hits.size ? `${hits.size === 1 ? '1 place matches' : `${hits.size} places match`} "${text.trim()}".` : `Nothing on the map matches "${text.trim()}".`}
        </p>
      )}
      <div style={{ marginTop: 18 }}>
        {asList
          ? <MapList model={model} picked={pickedKey} onPick={pick} lens={lens} days={days} hits={hits} now={now} ripple={ripple} />
          : <MapCanvas model={model} picked={pickedKey} onPick={pick} lens={lens} days={days} hits={hits} now={now} ripple={ripple} wheel={!isMobile} />}
      </div>
      {/* A computer keeps the whole width for the map, so what is changing
          is listed under it; a phone reads it in How to Read This Map. */}
      {!isMobile && lens === 'changes' && !hits && !ripple && (
        <ChangeLists model={model} now={now} onOpenEntry={onOpenEntry} building={canBuild} columns />
      )}
      {!isMobile && !asList && (
        <p data-nxmap-legend data-nxmap-tools style={{ margin: '14px 0 0', fontSize: FS.label, color: NX.dim, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 18px' }}>
          <span>A bigger circle is a bigger module</span>
          <span>A thicker line is a stronger tie</span>
          <span>A dashed circle is an outside system</span>
          <button type="button" className="nxmap-text-btn" style={{ fontSize: FS.label }} aria-expanded={help} onClick={() => { pick(null); setHelp((v) => !v); }}>How to Read This Map</button>
          <span style={{ marginLeft: 'auto' }}>{stampWords(map)}</span>
        </p>
      )}
    </div>
  );

  if (isMobile) {
    return (
      <div data-nxmap style={{ fontFamily: FONT, color: NX.ink }}>
        {picture}
        {node && !sheet && (
          <div data-nxmap-strip style={{
            position: 'sticky', bottom: 0, zIndex: 3, display: 'flex', alignItems: 'center', gap: 10,
            padding: '10px 12px', background: NX.surface, borderTop: `1px solid ${NX.border}`,
          }}>
            <NodeDot node={node} r={16} style={{ position: 'static', flexShrink: 0, borderStyle: node.kind === 'system' ? 'dashed' : 'solid' }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: FS.body, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.label}</div>
              <div style={{ fontSize: FS.label, color: NX.dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.about}</div>
            </div>
            <button type="button" style={{ ...btn('primary'), minHeight: 40, flexShrink: 0 }} onClick={() => setSheet('details')}>Details</button>
            <button type="button" aria-label="Clear" style={{ ...btn('ghost'), width: 40, height: 40, padding: 0, justifyContent: 'center', flexShrink: 0 }} onClick={() => pick(null)}>
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        )}
        {sheet === 'details' && node && (
          <BottomSheet title={node.label} onClose={() => setSheet(null)}>
            <div style={{ paddingBottom: 24 }}>{details(false)}</div>
          </BottomSheet>
        )}
        {sheet === 'help' && (
          <BottomSheet title="The Map" onClose={() => setSheet(null)}>
            <div style={{ paddingBottom: 24 }}>
              <Overview model={model} now={now} onOpenEntry={onOpenEntry} building={canBuild} />
              <p style={{ margin: '12px 0 0', fontSize: FS.body, lineHeight: 1.55, color: NX.dim }}>{sizeSentence(model)} {stampWords(map)}</p>
            </div>
          </BottomSheet>
        )}
      </div>
    );
  }

  return (
    <div data-nxmap style={{ display: 'flex', height: '100%', minHeight: 0, fontFamily: FONT, color: NX.ink }}>
      <div className="nx-scroll" style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>{picture}</div>
      {(node || help) && <aside aria-label={node ? node.label : 'How to Read This Map'} style={{
        width: 372, flexShrink: 0, overflow: 'auto', boxSizing: 'border-box', padding: '20px 20px 44px',
        background: NX.surface, borderLeft: `1px solid ${NX.border}`,
      }} className="nx-scroll">
        {node ? (
          <>
            {/* The close button stays in reach however far the panel scrolls. */}
            <div style={{ position: 'sticky', top: -4, zIndex: 2, display: 'flex', justifyContent: 'flex-end', height: 0 }}>
              <button type="button" aria-label="Close" title="Close" onClick={() => pick(null)}
                style={{ ...btn('ghost'), width: 32, height: 32, padding: 0, justifyContent: 'center', marginTop: -4, marginRight: -6, background: NX.surface }}>
                <X size={17} aria-hidden="true" />
              </button>
            </div>
            <div key={pickedKey} style={{ paddingRight: 0 }}>{details(true)}</div>
          </>
        ) : (<>
          <div style={{ display: 'flex', justifyContent: 'flex-end', height: 0 }}>
            <button type="button" aria-label="Close" title="Close" onClick={() => setHelp(false)}
              style={{ ...btn('ghost'), width: 32, height: 32, padding: 0, justifyContent: 'center', marginTop: -4, marginRight: -6 }}>
              <X size={17} aria-hidden="true" />
            </button>
          </div>
          {/* The guide alone: on a computer what is changing is listed under the map, in Changes. */}
          <Overview model={model} now={now} onOpenEntry={onOpenEntry} building={canBuild} onTour={startTour} lists={false} />
        </>)}
      </aside>}
    </div>
  );
}
