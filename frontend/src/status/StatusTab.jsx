// What's New > Status (Neil, 12/10/2026, plan https://claude.ai/artifact/NxH8dvarVc2NXHxorNEj8L).
//
// Read in sentences, then titled sections over hairlines (the 11/17 rule):
//   the opening sentence and, for the Status grant, "+ New" at its end
//   Happening Now   open incidents, every update, Me Too - Nexus, locations
//                   (the internet, phones, a gate...) and construction jobs
//   Planned         windows coming up or under way
//   Every Module    each left-menu module: its state in words, 90 days of
//                   marks worked out from the posts (never measured), and
//                   the share of that time it was up
//   Past 30 Days    what was resolved, newest first
// Nothing here is resolved or changed by code: a person posts each step.
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleSlash, Info, Wrench } from 'lucide-react';
import NewButton from '../components/NewButton';
import { ErrorBanner, LoadingState } from '../components/AsyncState';
import { useIsMobile } from '../lib/useIsMobile';
import { formatDate, formatDateTime } from '../lib/datetime';
import { dialog } from '../ui/dialog';
import { HOLD_RECORD_MS } from '../ui/HoldButton';
import { api } from '../api';
import { applyStatus, loadStatus, useStatus } from './statusStore';
import { COMPONENTS, LEVELS, NOTIFY_CHOICES, daysFor, daysWords, headline, isNexus, labelOf, levelOf, stageWord, stateOf, uptime, whereWords, windowWords } from './statusModel';
import { MeToo } from './StatusNotice';
import StatusSheet from './StatusSheet';

const ICONS = { down: CircleSlash, slow: CircleAlert, maintenance: Wrench, info: Info, ok: CircleCheck };
const H2 = { fontSize: 15, fontWeight: 700, color: 'var(--ink)', margin: '28px 0 0', paddingBottom: 8, borderBottom: '1px solid var(--line)' };
const QUIET = { fontSize: 12, color: 'var(--muted)' };
const LINK = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 13, fontWeight: 600, color: 'var(--nx-blue-ink, #2563eb)', cursor: 'pointer' };

const modulesWords = (mods) => (!mods?.length ? '' : mods.map(labelOf).join(', '));
const toldWords = (p) => {
  if (isNexus(p) || !p.notify || p.notify === 'none') return '';
  const how = NOTIFY_CHOICES.find((c) => c.key === p.notify)?.label || 'Bell';
  return `The people affected were told (${how}).`;
};

function Updates({ post, all }) {
  const list = [...(post.updates || [])].reverse();
  const shown = all ? list : list.slice(0, 1);
  if (!shown.length) return null;
  return (
    <ol style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {shown.map((u) => (
        <li key={u.id} style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--ink)' }}>
          {/* A planned window has no stages to speak of - just when it was said. */}
          {post.kind === 'planned' ? <span style={QUIET}>{formatDateTime(u.at)}</span> : (
            <><span style={{ fontWeight: 600 }}>{stageWord(u.stage)}</span><span style={QUIET}> - {formatDateTime(u.at)}</span></>
          )}
          <div style={{ whiteSpace: 'pre-wrap' }}>{u.body}</div>
        </li>
      ))}
    </ol>
  );
}

function Post({ post, snap, onUpdate, onEdit, focus }) {
  const [all, setAll] = useState(!!focus);
  const lv = levelOf(post);
  const Icon = ICONS[lv];
  const more = (post.updates || []).length > 1;
  const live = post.phase === 'open' || post.phase === 'in_progress' || post.phase === 'upcoming';
  const remove = () => dialog.confirm(`Remove "${post.title}" from Status? Use this only for a post made in error - resolve a real one instead.`, {
    title: 'Remove This Post?', hold: true, holdMs: HOLD_RECORD_MS, confirmText: 'Remove', doneText: 'Removed',
    onConfirm: async () => { applyStatus(await api.statusRemove(post.id)); },
  });
  const when = post.kind === 'planned'
    ? `${post.phase === 'in_progress' ? 'Under way' : post.phase === 'upcoming' ? 'Planned' : 'Was planned'} ${windowWords(post)}.`
    : post.resolvedAt ? `Resolved ${formatDateTime(post.resolvedAt)}, began ${formatDateTime(post.startsAt)}.`
      : `${stageWord(post.stage)} since ${formatDateTime((post.updates || []).at(-1)?.at || post.startsAt)}.${post.nextUpdateAt ? ` Next update by ${formatDateTime(post.nextUpdateAt)}.` : ''}`;
  return (
    <article id={`status-${post.id}`} style={{ padding: '14px 0', borderBottom: '1px solid var(--line)' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <Icon size={17} aria-hidden="true" style={{ color: post.resolvedAt ? LEVELS.ok.color : LEVELS[lv].color, marginTop: 2, flexShrink: 0 }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: 'var(--ink)' }}>{post.title}</h3>
            <span style={{ fontSize: 13, fontWeight: 600, color: post.resolvedAt ? LEVELS.ok.color : LEVELS[lv].color }}>
              {post.resolvedAt ? 'Resolved' : post.kind === 'planned' ? 'Planned Work' : LEVELS[lv].word}
            </span>
          </div>
          {!isNexus(post) && whereWords(post, snap) && (
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', marginTop: 2 }}>{whereWords(post, snap)}</div>
          )}
          <div style={{ ...QUIET, fontSize: 13, marginTop: 2 }}>
            {when}{isNexus(post) && whereWords(post, snap) ? ` ${[modulesWords(post.modules), whereWords(post, snap)].filter(Boolean).join(' - ')}.`
              : isNexus(post) && modulesWords(post.modules) ? ` ${modulesWords(post.modules)}.` : ''}
            {toldWords(post) ? ` ${toldWords(post)}` : ''}
          </div>
          <Updates post={post} all={all} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', marginTop: 8 }}>
            <MeToo post={post} />
            {more && <button type="button" onClick={() => setAll((v) => !v)} style={LINK}>{all ? 'Latest Update Only' : `All ${(post.updates || []).length} Updates`}</button>}
            {(post.canEdit ?? snap.canPost) && live && <button type="button" onClick={() => onUpdate(post)} style={LINK}>Post Update</button>}
            {(post.canEdit ?? snap.canPost) && live && <button type="button" onClick={() => onEdit(post)} style={LINK}>Edit</button>}
            {(post.canRemove ?? snap.canRemove) && <button type="button" onClick={remove} style={{ ...LINK, color: 'var(--muted)' }}>Remove</button>}
          </div>
        </div>
      </div>
    </article>
  );
}

/** 90 days as thin marks; each says its day and what happened. */
function Marks({ days, label }) {
  const n = days.length;
  const W = 3;
  const GAP = 1;
  const width = n * (W + GAP) - GAP;
  return (
    <svg viewBox={`0 0 ${width} 22`} preserveAspectRatio="none" role="img" aria-label={label}
      style={{ width: '100%', height: 22, display: 'block' }}>
      {days.map((d, i) => (
        <rect key={d.day} x={i * (W + GAP)} y={0} width={W} height={22} rx={0.8}
          style={{ fill: d.level === 'ok' ? 'rgba(22,163,74,0.45)' : LEVELS[d.level].color }}>
          <title>{`${formatDate(d.day)} - ${d.level === 'ok' ? 'No issues' : LEVELS[d.level].word}`}</title>
        </rect>
      ))}
    </svg>
  );
}

function ModuleRow({ c, snap, phone }) {
  const state = stateOf(c.key, snap);
  const days = daysFor(c.key, snap);
  const words = daysWords(days);
  return (
    <div style={{ padding: '12px 0', borderBottom: '1px solid var(--line)', display: 'grid', gap: phone ? 6 : 16,
      gridTemplateColumns: phone ? '1fr' : 'minmax(150px, 220px) minmax(0, 1fr)', alignItems: 'center' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>{c.label}</span>
        <span style={{ fontSize: 13, fontWeight: 600, color: LEVELS[state].color }}>{LEVELS[state].word}</span>
      </div>
      <div style={{ minWidth: 0 }}>
        <Marks days={days} label={`${c.label}, the last ${days.length} days: ${words || 'no issues'}`} />
        <div style={{ ...QUIET, marginTop: 4, display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <span>{days.length} days ago</span>
          <span>{words ? `${words[0].toUpperCase()}${words.slice(1)} - ` : ''}{uptime(c.key, snap)} up</span>
          <span>Today</span>
        </div>
      </div>
    </div>
  );
}

export default function StatusTab({ focusId = '', actions = null }) {
  const [everyModule, setEveryModule] = useState(false);
  const phone = useIsMobile();
  const { status, snap } = useStatus(true);
  const [sheet, setSheet] = useState(null);   // { mode, kind?, post? }
  const [past, setPast] = useState(false);
  // The sites and jobs the post sheet offers (sites for the Status grant, the
  // jobs the caller runs) - read once, so a job's manager sees + New too.
  const [places, setPlaces] = useState(null);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.statusPlaces?.()).then((r) => { if (live && r) setPlaces(r); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const mayPost = !!snap.canPost || (places?.jobs || []).length > 0;

  if (status === 'idle') return <LoadingState label="Loading Status" minHeight={320} />;
  if (status === 'error') return <div style={{ padding: 16 }}><ErrorBanner message="Status could not be loaded." onRetry={() => loadStatus(true)} /></div>;

  const head = headline(snap);
  const HeadIcon = ICONS[head.level];
  const planned = snap.planned || [];
  const recent = snap.recent || [];

  return (
    <div style={{ maxWidth: actions ? 'none' : 980, margin: actions ? 0 : '0 auto', padding: phone ? '14px 14px 32px' : (actions ? '14px 24px 40px' : '20px 24px 40px') }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <HeadIcon size={20} aria-hidden="true" style={{ color: LEVELS[head.level].color, flexShrink: 0 }} />
        <p style={{ margin: 0, fontSize: phone ? 15 : 18, fontWeight: 700, color: 'var(--ink)', flex: 1, minWidth: 200 }}>{head.text}</p>
        {/* What's New hands its own buttons in: ONE + New for the module. */}
        {actions || (mayPost && (
          <NewButton
            items={[
              ...(snap.canPost ? [{ key: 'incident', label: 'Incident', hint: 'Something in Nexus is broken or slow now' }] : []),
              { key: 'place', label: 'Known Issue', hint: snap.canPost ? 'Internet, phones, a gate, power - at locations or on a job' : 'Tell a job\'s people what is out on site' },
              { key: 'planned', label: 'Planned Window', hint: 'Work that will interrupt Nexus, a location or a job' },
            ]}
            onPick={(k) => setSheet(k === 'place'
              ? { mode: 'new', kind: 'incident', scope: snap.canPost ? 'place' : 'job' }
              : { mode: 'new', kind: k, scope: snap.canPost ? 'nexus' : 'job' })} />
        ))}
      </div>
      <div style={actions ? { maxWidth: 1180 } : undefined}>
      <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
        What IT, Maintenance and the job sites are working on, and what is planned. Something here already? Press Me Too instead of filing a ticket - you get one bell when it is fixed.
      </p>

      {(snap.open || []).length > 0 && (
        <section aria-label="Happening Now">
          <h2 style={H2}>Happening Now</h2>
          {snap.open.map((p) => <Post key={p.id} post={p} snap={snap} focus={p.id === focusId}
            onUpdate={(post) => setSheet({ mode: 'update', post })} onEdit={(post) => setSheet({ mode: 'edit', post })} />)}
        </section>
      )}

      {planned.length > 0 && (
        <section aria-label="Planned">
          <h2 style={H2}>Planned</h2>
          {planned.map((p) => <Post key={p.id} post={p} snap={snap} focus={p.id === focusId}
            onUpdate={(post) => setSheet({ mode: 'update', post })} onEdit={(post) => setSheet({ mode: 'edit', post })} />)}
        </section>
      )}

      <section aria-label="Every Module">
        <h2 style={H2}>Every Module</h2>
        <div style={{ ...QUIET, fontSize: 13, padding: '8px 0 2px' }}>
          The last {snap.historyDays || 90} days, from what was posted here. Up counts every minute nothing was posted as Down.
        </div>
        {(() => {
          // A module with nothing posted in the window is a row of identical
          // marks: say so once and keep the rows for the ones with a story.
          const noisy = COMPONENTS.filter((c) => stateOf(c.key, snap) !== 'ok' || daysWords(daysFor(c.key, snap)));
          const list = everyModule || phone ? COMPONENTS : noisy;
          const quiet = COMPONENTS.length - noisy.length;
          return (<>
            {list.map((c) => <ModuleRow key={c.key} c={c} snap={snap} phone={phone} />)}
            {!phone && quiet > 0 && (
              <div data-status-quiet style={{ padding: '14px 0', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 14, color: 'var(--ink)' }}>
                <CircleCheck size={16} aria-hidden="true" style={{ color: LEVELS.ok.color }} />
                <span>{noisy.length ? `The other ${quiet} modules` : `All ${quiet} modules`} had nothing posted in the last {snap.historyDays || 90} days.</span>
                <button type="button" style={LINK} aria-expanded={everyModule} onClick={() => setEveryModule((v) => !v)}>{everyModule ? 'Show Fewer' : 'Show Every Module'}</button>
              </div>
            )}
          </>);
        })()}
      </section>

      <section aria-label="Past 30 Days">
        <h2 style={H2}>
          <button type="button" onClick={() => setPast((v) => !v)} aria-expanded={past}
            style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {past ? <ChevronDown size={16} /> : <ChevronRight size={16} />}Past 30 Days
          </button>
          <span style={{ ...QUIET, fontSize: 13, fontWeight: 400, marginLeft: 8 }}>
            {recent.length ? `${recent.length} resolved or finished` : 'Nothing was posted'}
          </span>
        </h2>
        {past && recent.map((p) => <Post key={p.id} post={p} snap={snap} focus={p.id === focusId}
          onUpdate={() => {}} onEdit={() => {}} />)}
      </section>
      </div>

      {sheet && <StatusSheet mode={sheet.mode} kind={sheet.kind} post={sheet.post} scope={sheet.scope} places={places}
        canNexus={!!snap.canPost} onClose={() => setSheet(null)} />}
    </div>
  );
}
