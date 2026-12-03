// The Help widget: a messenger-style panel anchored bottom-right (full screen
// on phones), opened by the "?" in the header (HelpMenu.jsx owns the button,
// the "?" shortcut, Esc and the open/close state; this file is the panel).
//
//   Home      greeting, then Search for Help / Ask a Question / What's New,
//             and the guide page for the screen you are on.
//   Messages  your own tickets, newest activity first, and Send Us a Message.
//   Help      one search across the Nexus guide, Knowledge Base documents and
//             Knowledge Base courses (docsSearch.js - deterministic, local).
//             Guide answers open right here; documents and courses open in
//             the Knowledge Base.
//
// Self-service comes first: Ask a Question and Send Us a Message open the
// ticket form, which itself suggests articles before anything is submitted.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMsal } from '@azure/msal-react';
import {
  X, Search, ChevronRight, ChevronLeft, ArrowUpRight, Home as HomeIcon, MessageSquare, CircleHelp,
  BookOpen, ListChecks, Layers, Lightbulb, ShieldCheck, FileText, GraduationCap, Send, Ticket as TicketIcon,
  Compass, PlayCircle, Sparkles, Maximize2, Minimize2, Keyboard,
} from 'lucide-react';
import { api } from '../api';
import { DOCS, DOC_GROUPS } from './docsContent';
import { searchDocs, docForView, walkthroughAnchor, featureAnchor, SOURCE_LABEL } from './docsSearch';
import { useDocAccess } from './docsAccess';
import { useKbCorpus } from './kbCorpus';
import { openDoc } from './openDoc';
import { openKb } from './openKb';
import { setPendingOpen } from '../lib/pendingOpen';
import { TOURS, useLiveTours, startTour, setPendingAutoTour, AUTO_TOUR_EVENT } from '../lib/tours';
import { useRole } from '../contexts/RoleContext';
import { formatDate } from '../lib/datetime';
import { TICKET_STATUS_META, ticketNoShort } from '../tickets/ticketMeta';
// Help Center (Oct 2026): Ask Nexus, Was This Helpful?, Known Issues, the
// failed-search record and "Expect a reply by".
import AskNexus from './AskNexus';
import HelpFeedback from './HelpFeedback';
import { KnownIssuesNotice } from './KnownIssues';
import { useSearchMissLogger } from './helpLog';
import { ticketSeedFor } from './ticketSeed';
import ExpectReply from './ExpectReply';
import ShortcutsPage from './ShortcutsPage';
import { isPhone } from '../lib/keys';

const HELP_TABS = [
  { key: 'home', label: 'Home', Icon: HomeIcon },
  { key: 'messages', label: 'Messages', Icon: MessageSquare },
  { key: 'help', label: 'Help', Icon: CircleHelp },
];

const KIND_ICON = {
  module: BookOpen, walkthrough: ListChecks, feature: Layers, tip: Lightbulb, manager: ShieldCheck,
  'kb-doc': FileText, course: GraduationCap,
};
const KIND_LABEL = { module: 'Guide', walkthrough: 'How To', feature: 'Feature', tip: 'Tip', manager: 'For Managers' };
// An Ask Nexus answer longer than this many words opens the panel to the
// full-height sheet (Neil, 11/04/2026); a short one keeps the small panel.
export const LONG_ANSWER_WORDS = 80;
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

const nav = (view, sub) => window.dispatchEvent(
  new CustomEvent('nexus:navigate', { detail: sub ? { view, sub } : { view } }));

// Help > Keyboard Shortcuts (11/13/2026): read in the panel like an article,
// drawn by ShortcutsPage from lib/shortcutList.js.
const SHORTCUTS_ARTICLE = { kind: 'shortcuts', title: 'Keyboard Shortcuts' };

// A guide page as an article the widget can show (same shape as a search result).
const moduleArticle = (d) => ({ source: 'guide', kind: 'module', docId: d.id, docName: d.name, title: d.name, anchor: null, body: [] });


// ── Home ────────────────────────────────────────────────────────────────────
// Learn This Screen (Neil, 11/07/2026, Keeps Up): the published courses whose
// `teaches` names this module, with the lessons that teach it, one click
// from the screen itself.
function LearnThisScreen({ module, onClose }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    let live = true;
    setData(null);
    api.kbLearn(module).then((d) => { if (live) setData(d); }).catch(() => { if (live) setData({ courses: [] }); });
    return () => { live = false; };
  }, [module]);
  if (!data || !data.courses?.length) return null;
  const go = (sub) => { onClose?.(); window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'sop', sub } })); };
  return (
    <div className="hw-card hw-card-quiet" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6, cursor: 'default' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <GraduationCap size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
        <span className="hw-card-text"><span className="hw-card-title" style={{ fontSize: 13 }}>Learn This Screen</span><span className="hw-card-sub">{data.courses.length === 1 ? 'A course teaches it' : `${data.courses.length} courses teach it`}</span></span>
      </div>
      {data.courses.map((c) => (
        <div key={c.id} style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 26 }}>
          <button type="button" className="hw-link" onClick={() => go(`course:${c.id}`)} style={{ textAlign: 'left', background: 'none', border: 0, padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer' }}>
            <b>{c.title}</b>{c.done ? <span className="hw-card-sub"> · completed</span> : c.started ? <span className="hw-card-sub"> · in progress</span> : <span className="hw-card-sub"> · about {c.est_minutes} min</span>}
          </button>
          {/* each lesson that teaches this screen opens on itself (course:<id>~<lesson id>) */}
          {c.lessons.length > 0 && <span className="hw-card-sub">{c.lessons.map((L, i) => <span key={L.id}>{i > 0 && ' · '}<button type="button" className="hw-link" onClick={() => go(`course:${c.id}~${L.id}`)} style={{ background: 'none', border: 0, padding: 0, font: 'inherit', color: 'inherit', textDecoration: 'underline', textUnderlineOffset: 2, cursor: 'pointer' }}>{L.title}</button></span>)}</span>}
        </div>
      ))}
    </div>
  );
}

function HomeTab({ firstName, pageDoc, liveTour, otherTours, onSearch, onAsk, onWhatsNew, onOpenArticle, onClose }) {
  // Take the Tour is always here (Neil, Oct 14): this screen's tour when it
  // has one, else the list of every tour you can reach - one tap goes there
  // and starts it (lib/tours.js).
  const [pickTour, setPickTour] = useState(false);
  // A hand-built tour starts itself on arrival (lib/tours.js); any other
  // module's built-for-the-page tour starts once its screen has drawn.
  const go = (t) => {
    onClose();
    if (t.hand) { startTour(t.hand); return; }
    setPendingAutoTour(t.view);
    window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: t.view, sub: null } }));
  };
  return (
    <div className="hw-scroll">
      <div className="hw-hero">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <img className="dk-mark hw-mark" src="/brand/nexus-n.png" alt="" aria-hidden="true" />
          <button type="button" className="hw-close hw-close-light" onClick={onClose} aria-label="Close help"><X size={18} /></button>
        </div>
        <div className="hw-hello">Hi {firstName || 'there'}!</div>
        <h2 className="hw-title">How can we help?</h2>
      </div>
      <div className="hw-cards">
        <KnownIssuesNotice style={{ margin: 0 }} />
        <button type="button" className="hw-card" onClick={onSearch}>
          <span className="hw-card-text"><span className="hw-card-title">Search for Help</span></span>
          <Search size={18} style={{ color: 'var(--wk-brand-ink, #2b45e1)', flexShrink: 0 }} />
        </button>
        {/* Ask Nexus first (Oct 2026): a written answer from the guides, with
            File a Ticket one click away under it. */}
        <button type="button" className="hw-card" onClick={onAsk}>
          <span className="hw-card-text">
            <span className="hw-card-title">Ask a Question</span>
            <span className="hw-card-sub">Nexus answers from the guides, or our team can help</span>
          </span>
          <Sparkles size={18} style={{ color: 'var(--wk-brand-ink, #2b45e1)', flexShrink: 0 }} />
        </button>
        {onWhatsNew && (
          <button type="button" className="hw-card" onClick={onWhatsNew}>
            <span className="hw-card-text"><span className="hw-card-title">What's New in Nexus</span></span>
            <ArrowUpRight size={18} style={{ color: 'var(--wk-brand-ink, #2b45e1)', flexShrink: 0 }} />
          </button>
        )}
        {pageDoc && <LearnThisScreen module={pageDoc.name} onClose={onClose} />}
        {pageDoc && (
          <button type="button" className="hw-card hw-card-quiet" onClick={() => onOpenArticle(moduleArticle(pageDoc))}>
            <Compass size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            <span className="hw-card-text">
              <span className="hw-card-title" style={{ fontSize: 13 }}>Help with This Page</span>
              <span className="hw-card-sub">{pageDoc.name}: {pageDoc.tagline}</span>
            </span>
            <ChevronRight size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          </button>
        )}
        {(liveTour || pageDoc) && (
          <button type="button" className="hw-card hw-card-quiet" onClick={() => { onClose(); if (liveTour) liveTour.open(); else window.dispatchEvent(new CustomEvent(AUTO_TOUR_EVENT)); }}>
            <PlayCircle size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            <span className="hw-card-text">
              <span className="hw-card-title" style={{ fontSize: 13 }}>Take the Tour</span>
              <span className="hw-card-sub">A guided walk through {liveTour ? liveTour.label : pageDoc.name}</span>
            </span>
            <ChevronRight size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          </button>
        )}
        {/* Keyboard Shortcuts (11/13/2026) - not on a phone, which has no keyboard. */}
        {!isPhone() && (
          <button type="button" className="hw-card hw-card-quiet" onClick={() => onOpenArticle(SHORTCUTS_ARTICLE)}>
            <Keyboard size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            <span className="hw-card-text">
              <span className="hw-card-title" style={{ fontSize: 13 }}>Keyboard Shortcuts</span>
              <span className="hw-card-sub">Search, Help, New Task, Quick Note and more</span>
            </span>
            <ChevronRight size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          </button>
        )}
        {otherTours.length > 0 && (
          <div className="hw-card hw-card-quiet" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 0, cursor: 'default' }}>
            <button type="button" onClick={() => setPickTour((o) => !o)} aria-expanded={pickTour}
              style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'inherit', textAlign: 'left' }}>
              <Compass size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
              <span className="hw-card-text">
                <span className="hw-card-title" style={{ fontSize: 13 }}>{liveTour || pageDoc ? 'Other Tours' : 'Take the Tour'}</span>
                <span className="hw-card-sub">Guided walks through {otherTours.length} parts of Nexus</span>
              </span>
              <ChevronRight size={16} style={{ color: 'var(--muted)', flexShrink: 0, transform: pickTour ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
            </button>
            {pickTour && (
              <div aria-label="Tours" style={{ display: 'flex', flexDirection: 'column', marginTop: 8, borderTop: '1px solid var(--line)', maxHeight: 220, overflowY: 'auto' }}>
                {otherTours.map((t) => (
                  <button key={t.key} type="button" onClick={() => go(t)} data-tour-pick={t.key}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 2px', background: 'none', border: 'none', borderBottom: '1px solid var(--line)', cursor: 'pointer', font: 'inherit', fontSize: 13, color: 'var(--ink)', textAlign: 'left' }}>
                    {t.label} Tour <ArrowUpRight size={14} style={{ color: 'var(--muted)' }} />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Messages ────────────────────────────────────────────────────────────────
function MessagesTab({ onAsk, onOpenTicket }) {
  const [tickets, setTickets] = useState(null);   // null = loading
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => api.getMyTickets()
      .then((rows) => { if (alive) { setTickets(Array.isArray(rows) ? rows : []); setFailed(false); } })
      .catch(() => { if (alive) { setTickets((t) => t || []); setFailed(true); } });
    load();
    // A ticket filed while the panel is open (CreateTicketModal says so).
    window.addEventListener('nexus:tickets-changed', load);
    return () => { alive = false; window.removeEventListener('nexus:tickets-changed', load); };
  }, []);
  const sorted = useMemo(() => [...(tickets || [])].sort((a, b) =>
    String(b.modifiedAt || b.createdAt || '').localeCompare(String(a.modifiedAt || a.createdAt || ''))), [tickets]);

  return (
    <>
      <div className="hw-scroll hw-pad">
        {tickets === null ? (
          <div aria-busy="true" aria-label="Loading your messages">
            {[0, 1, 2].map((i) => <div key={i} className="hw-skeleton" style={{ height: 58 }} />)}
          </div>
        ) : failed ? (
          <div className="hw-empty">Your messages could not load right now. Try again in a moment.</div>
        ) : sorted.length === 0 ? (
          <div className="hw-empty">
            <MessageSquare size={26} style={{ opacity: 0.45, marginBottom: 8 }} />
            <div style={{ fontWeight: 700, color: 'var(--ink)', marginBottom: 4 }}>No Messages Yet</div>
            <div>Questions you send to support show up here with their status.</div>
          </div>
        ) : (
          <ul className="hw-list" aria-label="Your tickets">
            {sorted.map((t) => {
              const meta = TICKET_STATUS_META[t.status] || { label: t.status || 'Open', color: 'var(--muted)', tint: 'var(--mist)' };
              return (
                <li key={t.id}>
                  <button type="button" className="hw-row" onClick={() => onOpenTicket(t.id)}>
                    <span className="hw-row-icon"><TicketIcon size={15} /></span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span className="hw-row-title">{t.subject || 'Untitled Ticket'}</span>
                      <span className="hw-row-sub">
                        {[ticketNoShort(t.code), `Updated ${formatDate(t.modifiedAt || t.createdAt, '-')}`].filter(Boolean).join(' · ')}
                      </span>
                      <ExpectReply t={t} />
                    </span>
                    <span className="hw-status" style={{ color: meta.color, background: meta.tint }}>{meta.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div className="hw-foot">
        <button type="button" className="primary-btn hw-send" onClick={onAsk}>
          <Send size={15} /> Send Us a Message
        </button>
      </div>
    </>
  );
}

// ── Help: search + browse ───────────────────────────────────────────────────
function ResultRow({ r, onPick }) {
  const Icon = KIND_ICON[r.kind] || BookOpen;
  const where = r.source === 'guide'
    ? (r.kind === 'module' ? (r.snippet || r.group) : `${KIND_LABEL[r.kind] || 'Guide'} in ${r.docName}`)
    : (r.snippet || r.meta);
  return (
    <li>
      <button type="button" className="hw-row" onClick={() => onPick(r)}>
        <span className="hw-row-icon"><Icon size={15} /></span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span className="hw-row-title">{r.kind === 'tip' ? r.body[0] : r.title}</span>
          {where && <span className="hw-row-sub">{where}</span>}
        </span>
        <span className={`hw-source hw-source-${r.source}`}>{SOURCE_LABEL[r.source] || 'Guide'}</span>
      </button>
    </li>
  );
}

function HelpTab({ autoFocus, allowed, allow, query, setQuery, onPick, onOpenArticle, onOpenDocs, asked, setAsked, askMode, onFileTicket, onAnswer, onClose }) {
  const inputRef = useRef(null);
  const kb = useKbCorpus(true);
  useEffect(() => { if (autoFocus) inputRef.current?.focus(); }, [autoFocus]);

  const q = query.trim();
  const results = useMemo(
    () => (q ? searchDocs(query, { limit: 12, perDoc: 3, allow, kb: kb.corpus }) : []),
    [q, query, allow, kb.corpus],
  );
  useSearchMissLogger(q, results.length, kb.status !== 'loading');
  // Ask Nexus (Oct 2026): Enter, or the row at the top of the results.
  const showAnswer = !!asked && asked === q;
  const askRow = q && !showAnswer && (
    <button type="button" className="hw-card hw-card-quiet" style={{ marginBottom: 10, width: '100%' }} onClick={() => setAsked(q)}>
      <Sparkles size={16} style={{ color: 'var(--wk-brand-ink, #2b45e1)', flexShrink: 0 }} />
      <span className="hw-card-text">
        <span className="hw-card-title" style={{ fontSize: 13 }}>Ask Nexus: "{q}"</span>
        <span className="hw-card-sub">A written answer from the guides and the Knowledge Base</span>
      </span>
      <ChevronRight size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
    </button>
  );

  const gettingStarted = allowed.find((d) => d.id === 'getting-started');
  return (
    <>
      <div className="hw-scroll hw-pad">
        <div className="hw-search">
          <Search size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          <input ref={inputRef} type="search" value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && q) { e.preventDefault(); setAsked(q); } }}
            placeholder={askMode ? 'Ask a question, e.g. How do I fix a missed punch?' : 'Search guides, documents and courses'}
            aria-label="Search for help" autoComplete="off" spellCheck={false} />
          {query && (
            <button type="button" className="hw-close" style={{ width: 24, height: 24 }} aria-label="Clear search"
              onClick={() => { setQuery(''); inputRef.current?.focus(); }}><X size={14} /></button>
          )}
        </div>

        {q && kb.status === 'error' && (
          <div className="hw-note" role="status">Knowledge Base results are unavailable right now. Guide results still work.</div>
        )}
        {q && kb.status === 'loading' && <div className="hw-note">Also searching the Knowledge Base...</div>}

        {showAnswer && (
          <AskNexus question={q} allow={allow} onFileTicket={onFileTicket} onOpened={onClose} onAnswer={onAnswer} style={{ marginBottom: 12 }} />
        )}
        {q ? (
          results.length ? (
            <>
              {askRow}
              <ul className="hw-list" aria-label="Help results">
                {results.map((r) => <ResultRow key={r.id} r={r} onPick={onPick} />)}
              </ul>
            </>
          ) : (
            <>
              {askRow}
              {!showAnswer && <div className="hw-empty">No guide or Knowledge Base page matches "{q}". Ask Nexus above, or file a ticket from the Home tab.</div>}
            </>
          )
        ) : (
          <>
            {gettingStarted && (
              <button type="button" className="hw-card hw-card-quiet" style={{ marginBottom: 14 }}
                onClick={() => onOpenArticle(moduleArticle(gettingStarted))}>
                <Compass size={16} style={{ color: 'var(--wk-brand-ink, #2b45e1)', flexShrink: 0 }} />
                <span className="hw-card-text">
                  <span className="hw-card-title" style={{ fontSize: 13 }}>Getting Started</span>
                  <span className="hw-card-sub">{gettingStarted.tagline}</span>
                </span>
                <ChevronRight size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
              </button>
            )}
            {DOC_GROUPS.map((g) => {
              const items = allowed.filter((d) => d.group === g && d.id !== 'getting-started');
              if (!items.length) return null;
              return (
                <div key={g} style={{ marginBottom: 12 }}>
                  <div className="hw-group">{g}</div>
                  <ul className="hw-list">
                    {items.map((d) => (
                      <li key={d.id}>
                        <button type="button" className="hw-row hw-row-tight" onClick={() => onOpenArticle(moduleArticle(d))}>
                          <span style={{ flex: 1, minWidth: 0 }}><span className="hw-row-title">{d.name}</span></span>
                          <ChevronRight size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </>
        )}
      </div>
      {/* The full guide (Support > Documentation) has every page, section and
          walkthrough this panel only lists (Neil, 10/28/2026). */}
      <div className="hw-foot">
        <button type="button" className="secondary-btn hw-send" onClick={onOpenDocs}>
          <BookOpen size={15} /> Open Full Documentation <ArrowUpRight size={14} />
        </button>
      </div>
    </>
  );
}

// ── A guide answer, read inside the widget ──────────────────────────────────
function Article({ a, onBack, onOpenArticle, onOpenFull }) {
  const doc = DOCS.find((d) => d.id === a.docId);
  if (!doc) return null;
  let heading = a.title;
  let content;
  if (a.kind === 'module') {
    heading = doc.name;
    content = (
      <>
        <p className="hw-p" style={{ color: 'var(--muted)' }}>{doc.tagline}</p>
        {doc.purpose && <p className="hw-p">{doc.purpose}</p>}
        {doc.walkthroughs?.length > 0 && (
          <>
            <div className="hw-group" style={{ marginTop: 6 }}>Step by Step</div>
            <ul className="hw-list">
              {doc.walkthroughs.map((w) => (
                <li key={w.title}>
                  <button type="button" className="hw-row hw-row-tight"
                    onClick={() => onOpenArticle({ source: 'guide', kind: 'walkthrough', docId: doc.id, docName: doc.name, title: w.title, anchor: walkthroughAnchor(w.title), body: w.steps })}>
                    <ListChecks size={15} style={{ color: 'var(--wk-brand-ink, #2b45e1)', flexShrink: 0 }} />
                    <span style={{ flex: 1, minWidth: 0 }}><span className="hw-row-title">{w.title}</span></span>
                    <ChevronRight size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {doc.features?.length > 0 && (
          <>
            <div className="hw-group" style={{ marginTop: 10 }}>Features</div>
            {doc.features.map((f) => (
              <div key={f.name} className="hw-feature">
                <div style={{ fontWeight: 700, fontSize: 13, color: 'var(--ink)' }}>{f.name}</div>
                <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>{f.desc}</div>
              </div>
            ))}
          </>
        )}
      </>
    );
  } else if (a.kind === 'walkthrough') {
    content = (
      <ol className="hw-steps">
        {(a.body || []).map((s, i) => (
          <li key={i}><span className="hw-step-n">{i + 1}</span><span>{s}</span></li>
        ))}
      </ol>
    );
  } else if (a.kind === 'tip') {
    heading = 'Good To Know';
    content = <p className="hw-p">{a.body?.[0]}</p>;
  } else {
    content = (a.body || []).length > 1
      ? <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>{a.body.map((p) => <li key={p} className="hw-p" style={{ margin: 0 }}>{p}</li>)}</ul>
      : <p className="hw-p">{a.body?.[0]}</p>;
  }
  const fullAnchor = a.kind === 'feature' ? featureAnchor(a.title) : a.anchor;
  return (
    <div className="hw-scroll hw-pad">
      <button type="button" className="hw-back" onClick={onBack}><ChevronLeft size={16} /> Back</button>
      <div className="hw-crumb">{a.kind === 'module' ? doc.group : doc.name}</div>
      <h3 className="hw-article-title">{heading}</h3>
      {content}
      <HelpFeedback kind="guide" targetId={fullAnchor ? `${doc.id}#${fullAnchor}` : doc.id} title={a.kind === 'module' ? doc.name : `${doc.name} > ${heading}`} />
      <button type="button" className="secondary-btn hw-full" onClick={() => onOpenFull(doc.id, fullAnchor)}>
        Open in Documentation <ArrowUpRight size={14} />
      </button>
    </div>
  );
}

// ── The widget ──────────────────────────────────────────────────────────────
export default function HelpWidget({ activeView, initialTab = 'home', onTabChange, onWhatsNew, onAsk, onClose }) {
  const { accounts } = useMsal();
  const firstName = (accounts?.[0]?.name || '').trim().split(/\s+/)[0] || '';
  const { allowed, allow } = useDocAccess();
  const [tab, setTabState] = useState(initialTab);
  const [focusSearch, setFocusSearch] = useState(initialTab === 'help');
  const [query, setQuery] = useState('');
  const [trail, setTrail] = useState([]);     // guide articles opened inline, newest last
  const [asked, setAsked] = useState('');     // the question Ask Nexus is answering
  const [askMode, setAskMode] = useState(false);
  // Something long to read (an answer over LONG_ANSWER_WORDS, a guide article)
  // opens the panel to a full-height sheet on the right; Shrink keeps
  // it small until Help is closed and opened again (Neil, 11/04/2026).
  const [expanded, setExpanded] = useState(false);
  const [keptSmall, setKeptSmall] = useState(false);
  const grow = () => { if (!keptSmall) setExpanded(true); };
  const panelRef = useRef(null);

  const setTab = (key, { search = false, ask = false } = {}) => {
    setTabState(key);
    setTrail([]);
    setFocusSearch(search);
    setAskMode(ask);
    onTabChange?.(key);
  };
  // Ask Nexus could not settle it: the ticket form, with the question in it.
  const fileTicket = (q) => onAsk?.(ticketSeedFor(q));

  // Focus lands inside the panel on open, so the keyboard is where the eye is.
  useEffect(() => {
    if (initialTab !== 'help') panelRef.current?.querySelector('.hw-card, .hw-row, .hw-tab')?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pageDoc = useMemo(() => {
    const d = docForView(activeView);
    return d && allow(d.id) ? d : null;
  }, [activeView, allow]);

  // This screen's tour (the newest one registered), else every tour this
  // person can reach.
  const live = useLiveTours();
  const liveTour = live[live.length - 1] || null;
  const { can } = useRole();
  // Every tour this person can reach, but the one for this screen: each
  // documented module they can open (its hand-built tour where it has one),
  // plus the hand-built tours that live inside a module (Timecard, Roles).
  const otherTours = useMemo(() => {
    const reach = (t) => (t.need === 'administrator' ? !!can?.('administrator') : !t.need || allow(t.need));
    const hands = TOURS.filter(reach);
    const byView = new Map(hands.filter((t) => !t.sub).map((t) => [t.view, t]));
    // One tour per screen: a screen's tour is built from its FIRST guide page
    // (docForView), so a second page on the same screen (Reimbursements, on
    // Workday) has no tour of its own - listing it started Workday's.
    const seen = new Set();
    const mods = DOCS.filter((d) => {
      if (!d.view || seen.has(d.view)) return false;
      seen.add(d.view);
      return d.view !== activeView && d.view !== 'dashboard' && allow(d.id);
    }).map((d) => ({ key: d.id, label: d.name, view: d.view, hand: byView.get(d.view) || null }));
    const inner = hands.filter((t) => t.sub && t.key !== liveTour?.key).map((t) => ({ key: t.key, label: t.label, view: t.view, hand: t }));
    return [...mods, ...inner].sort((x, y) => x.label.localeCompare(y.label));
  }, [can, allow, activeView, liveTour]);

  const openArticle = (a) => { setTabState('help'); onTabChange?.('help'); setTrail((t) => [...t, a]); grow(); };
  const pick = (r) => {
    if (r.source === 'kb') { onClose(false); openKb('doc', r.kbId); return; }
    if (r.source === 'course') { onClose(false); openKb('course', r.kbId); return; }
    openArticle(r);
  };
  const openFull = (docId, anchor) => { onClose(false); openDoc(docId, anchor); };
  const openTicket = (id) => {
    onClose(false);
    nav('support');
    setPendingOpen('ticket', id);
    setTimeout(() => window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } })), 0);
  };

  // Tab stays inside the panel.
  const onKeyDown = (e) => {
    if (e.key !== 'Tab') return;
    const items = [...(panelRef.current?.querySelectorAll(FOCUSABLE) || [])];
    if (!items.length) return;
    const first = items[0]; const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  const article = trail[trail.length - 1];
  const title = tab === 'messages' ? 'Messages' : 'Help';
  // Only the Help tab reads long text; Home and Messages are always the small panel.
  const big = expanded && tab === 'help';
  const canGrow = !!article || (tab === 'help' && !!asked);

  return (
    <>
    {/* A click on the scrim does not close Help (HelpMenu skips .hw-scrim). */}
    {big && <div className="hw-scrim" aria-hidden="true" />}
    <div className={`help-widget${big ? ' is-expanded' : ''}`} data-expanded={big ? 'true' : 'false'}
      role="dialog" aria-label="Help" ref={panelRef} onKeyDown={onKeyDown}>
      {tab !== 'home' && (
        <div className="hw-bar">
          <img className="dk-mark hw-mark-sm" src="/brand/nexus-n.png" alt="" aria-hidden="true" />
          <div className="hw-bar-title">{title}</div>
          {(big || canGrow) && (
            <button type="button" className="hw-size" aria-pressed={big}
              aria-label={big ? 'Shrink the help panel' : 'Expand the help panel'}
              onClick={() => { if (big) { setExpanded(false); setKeptSmall(true); } else setExpanded(true); }}>
              {big ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              <span>{big ? 'Shrink' : 'Expand'}</span>
            </button>
          )}
          <button type="button" className="hw-close" onClick={() => onClose(true)} aria-label="Close help"><X size={18} /></button>
        </div>
      )}

      {tab === 'home' && (
        <HomeTab firstName={firstName} pageDoc={pageDoc} liveTour={liveTour} otherTours={otherTours}
          onSearch={() => setTab('help', { search: true })}
          onAsk={() => setTab('help', { search: true, ask: true })}
          onWhatsNew={onWhatsNew ? () => { onClose(false); onWhatsNew(); } : null}
          onOpenArticle={openArticle}
          onClose={() => onClose(true)} />
      )}
      {tab === 'messages' && <MessagesTab onAsk={() => onAsk?.()} onOpenTicket={openTicket} />}
      {tab === 'help' && (article?.kind === 'shortcuts' ? (
        <ShortcutsPage onBack={() => setTrail((t) => t.slice(0, -1))} />
      ) : article ? (
        <Article key={`${article.docId}-${article.title}-${trail.length}`} a={article}
          onBack={() => setTrail((t) => t.slice(0, -1))}
          onOpenArticle={openArticle} onOpenFull={openFull} />
      ) : (
        <HelpTab autoFocus={focusSearch} allowed={allowed} allow={allow}
          query={query} setQuery={setQuery} onPick={pick} onOpenArticle={openArticle}
          asked={asked} setAsked={setAsked} askMode={askMode} onFileTicket={fileTicket} onClose={() => onClose(false)}
          onAnswer={(words) => { if (words > LONG_ANSWER_WORDS) grow(); }}
          onOpenDocs={() => { onClose(false); nav('support', 'documentation'); }} />
      ))}

      <nav className="hw-tabs" role="tablist" aria-label="Help sections">
        {HELP_TABS.map(({ key, label, Icon }) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key}
            className={`hw-tab${tab === key ? ' active' : ''}`} onClick={() => setTab(key, { search: key === 'help' })}>
            <Icon size={19} />
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
    </>
  );
}
