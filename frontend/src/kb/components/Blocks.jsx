// Read-only renderer for a page's blocks (the TipTap JSON kb_blocks.py
// describes). The reader, the review compare, the course player and the
// phone all draw through this, so a page looks the same everywhere.
import { useState } from 'react';
import { AlertTriangle, Lightbulb, Info, ShieldAlert, Play, BookOpen, Camera, Paperclip, Download, Target, KeyRound, Building2 } from 'lucide-react';
import { fileSize } from '../editor/extensions.jsx';
import Figure from './Figure';
import { goKb } from '../lib';
import { fontStack } from '../../lib/wordFonts';

// The sections a lesson closes with, each with its own mark (01/01/2027).
const SECTION_ICONS = { 'try-it-now': Target, 'key-points': KeyRound, 'common-mistakes': AlertTriangle, 'at-greens': Building2 };

// What the Document Builder's ribbon can do to a line (only the Employee
// Handbook stores it - kb_blocks.STYLES on the server keeps the shapes safe).
const pt = (v) => (v == null ? undefined : `${v}pt`);
function lineStyle(a) {
  if (!a) return undefined;
  return {
    textAlign: a.textAlign, lineHeight: a.lineHeight, border: a.border, listStyleType: a.listStyle, padding: a.border ? '4px 8px' : undefined,
    marginLeft: a.indentLeft ? pt(a.indentLeft) : a.indent ? a.indent * 24 : undefined, marginRight: pt(a.indentRight), textIndent: pt(a.indentFirst),
    marginTop: pt(a.spacingBefore), marginBottom: pt(a.spacingAfter), ...(a.backgroundColor ? { backgroundColor: a.backgroundColor, color: '#111827' } : null),
  };
}
const Picture = ({ a, onClick }) => (
  <span className={a.frame ? `doc-img-frame-${a.frame}` : undefined} style={{ display: 'inline-block', maxWidth: '100%' }}>
    <img src={a.src} alt={a.alt || ''} loading="lazy" onClick={onClick} style={{ cursor: 'zoom-in', width: a.width, maxWidth: '100%', height: a.width ? 'auto' : undefined, border: a.borderColor ? `2px solid ${a.borderColor}` : undefined }} />
  </span>
);

function Marks({ node }) {
  let el = node.text || '';
  for (const m of node.marks || []) {
    if (m.type === 'bold') el = <b>{el}</b>;
    else if (m.type === 'italic') el = <i>{el}</i>;
    else if (m.type === 'underline') el = <u>{el}</u>;
    else if (m.type === 'strike') el = <s>{el}</s>;
    else if (m.type === 'code') el = <code>{el}</code>;
    else if (m.type === 'highlight') el = <mark style={m.attrs?.color ? { background: m.attrs.color, color: '#111827' } : undefined}>{el}</mark>;
    else if (m.type === 'superscript') el = <sup>{el}</sup>;
    else if (m.type === 'subscript') el = <sub>{el}</sub>;
    else if (m.type === 'textStyle') {
      const { color, backgroundColor, fontFamily, fontSize } = m.attrs || {};
      el = <span className={color ? 'kb-inked' : undefined} style={{ '--kb-inked': color, backgroundColor, fontSize, fontFamily: fontFamily && fontStack(fontFamily) }}>{el}</span>;
    }
    else if (m.type === 'link') el = <a href={m.attrs?.href} target="_blank" rel="noopener noreferrer">{el}</a>;
  }
  return el;
}

function Inline({ nodes, onZoom }) {
  return (nodes || []).map((n, i) => {
    if (n.type === 'text') return <Marks key={i} node={n} />;
    if (n.type === 'hardBreak') return <br key={i} />;
    if (n.type === 'image' && n.attrs?.src) return <Picture key={i} a={n.attrs} onClick={() => onZoom?.(n.attrs.src)} />;
    return null;
  });
}

const CALLOUT_ICON = { warning: AlertTriangle, safety: ShieldAlert, tip: Lightbulb, note: Info };

export function Lightbox({ src, onClose }) {
  if (!src) return null;
  return (
    <div onClick={onClose} role="dialog" aria-label="Photo" style={{ position: 'fixed', inset: 0, zIndex: 5000, background: 'rgba(15,23,42,.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, cursor: 'zoom-out' }}>
      <img src={src} alt="" style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 12 }} />
    </div>
  );
}

// `nested`: the caller draws the page around these blocks (the Employee Handbook) - no wrapper, no anchors, headings one level lower.
export default function Blocks({ doc, embeds = {}, onOpenPage, interactive = false, startNumber = 1, onVideoEnded, nested = false }) {
  const [zoom, setZoom] = useState('');
  const [ticks, setTicks] = useState({});
  const content = Array.isArray(doc?.content) ? doc.content : [];
  let stepNo = startNumber;

  const render = (n, key, path = '') => {
    if (!n || typeof n !== 'object') return null;
    const kids = (n.content || []);
    switch (n.type) {
      case 'paragraph': return kids.length ? <p key={key} style={lineStyle(n.attrs)}><Inline nodes={kids} onZoom={setZoom} /></p> : <p key={key}><br /></p>;
      case 'heading': {
        const L = Math.min(3, Math.max(1, Number(n.attrs?.level || 2)));
        const Tag = `h${nested ? L + 1 : L}`;
        // data-h names the section (key-points, common-mistakes) so a lesson can dress its closing lists
        const name = kids.map((k) => k.text || '').join('').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const Mark = L === 2 && !nested ? SECTION_ICONS[name] : null;   // a course only (kb.css)
        return <Tag key={key} id={path === '' && !nested ? `h-${key}` : undefined} data-h={name || undefined} style={lineStyle(n.attrs)}>{Mark && <span className="kb-h2-ico" aria-hidden="true"><Mark size={19} /></span>}<Inline nodes={kids} /></Tag>;
      }
      case 'bulletList': return <ul key={key} style={lineStyle(n.attrs)}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</ul>;
      case 'orderedList': return <ol key={key} start={n.attrs?.start} type={n.attrs?.type}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</ol>;
      case 'listItem': return <li key={key}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</li>;
      case 'blockquote': return <blockquote key={key}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</blockquote>;
      case 'horizontalRule': return <hr key={key} />;
      case 'figure': return <Figure key={key} kind={n.attrs?.kind} data={n.attrs?.data} />;
      case 'hardBreak': return <br key={key} />;
      case 'codeBlock': return <pre key={key}><code>{kids.map((c) => c.text || '').join('')}</code></pre>;
      case 'table': return (
        <div key={key} style={{ overflowX: 'auto' }}>
          <table><tbody>{kids.map((r, i) => render(r, i, `${path}/${key}`))}</tbody></table>
        </div>
      );
      case 'tableRow': return <tr key={key}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</tr>;
      case 'tableHeader': return <th key={key} colSpan={n.attrs?.colspan || 1} rowSpan={n.attrs?.rowspan || 1} style={lineStyle(n.attrs)}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</th>;
      case 'tableCell': return <td key={key} colSpan={n.attrs?.colspan || 1} rowSpan={n.attrs?.rowspan || 1} style={lineStyle(n.attrs)}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</td>;
      case 'image': return n.attrs?.src ? <img key={key} src={n.attrs.src} alt={n.attrs.alt || ''} loading="lazy" onClick={() => setZoom(n.attrs.src)} style={{ cursor: 'zoom-in' }} /> : null;
      case 'checklist': return <div key={key} style={{ margin: '0 0 12px' }}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</div>;
      case 'checkItem': {
        const id = `${path}/${key}`;
        return (
          <label key={key} className="kb-check-item">
            <input type="checkbox" checked={!!ticks[id]} onChange={() => setTicks((t) => ({ ...t, [id]: !t[id] }))} disabled={!interactive && false} />
            <span style={{ textDecoration: ticks[id] ? 'line-through' : 'none', color: ticks[id] ? 'var(--kb-dim)' : 'inherit' }}><Inline nodes={kids} /></span>
          </label>
        );
      }
      case 'steps': return <div key={key} className="kb-steps">{kids.map((c, i) => render(c, i, `${path}/${key}`))}</div>;
      case 'step': {
        const num = stepNo++;
        const [first, ...rest] = kids;
        const a = n.attrs || {};
        return (
          <div key={key} className="kb-step" id={`step-${num}`}>
            <span className="kb-step-num" aria-hidden="true">{num}</span>
            <div className="kb-step-title">{first ? render(first, 0, `${path}/${key}`) : <p>Step</p>}</div>
            {rest.length > 0 && <div className="kb-step-body">{rest.map((c, i) => render(c, i + 1, `${path}/${key}`))}</div>}
            {a.photos?.length > 0 && (
              <div className="kb-step-photos">
                {a.photos.map((p, i) => <img key={i} src={p} alt={`Step ${num} photo ${i + 1}`} loading="lazy" onClick={() => setZoom(p)} />)}
              </div>
            )}
            {a.warning && <div className="kb-step-flag warn"><AlertTriangle size={15} /><span><b>Warning.</b> {a.warning}</span></div>}
            {a.tip && <div className="kb-step-flag tip"><Lightbulb size={15} /><span>{a.tip}</span></div>}
            {a.photoRequired && <div className="kb-step-flag photo"><Camera size={15} /><span>A photo is required for this step when done as a task.</span></div>}
          </div>
        );
      }
      case 'callout': {
        const kind = n.attrs?.kind || 'note';
        const Icon = CALLOUT_ICON[kind] || Info;
        return <div key={key} className={`kb-callout ${kind}`}><Icon /><div>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</div></div>;
      }
      case 'video': {
        const url = n.attrs?.url || '';
        if (n.attrs?.kind === 'file' && url) {
          // An uploaded training video (WP 5.10): played here; the course player
          // counts the lesson only once it has played to the end (onVideoEnded).
          return (
            <figure key={key} style={{ margin: '12px 0' }}>
              <video src={url} controls preload="metadata" style={{ width: '100%', borderRadius: 10, background: '#000' }} onEnded={() => onVideoEnded?.(url)} />
              {n.attrs?.title && <figcaption className="kb-meta">{n.attrs.title}</figcaption>}
            </figure>
          );
        }
        let host = '';
        try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { host = ''; }
        return (
          <a key={key} className="kb-video" href={url} target="_blank" rel="noopener noreferrer">
            <span className="play"><Play size={18} /></span>
            <span className="kb-grow"><span className="kb-title" style={{ display: 'block' }}>{n.attrs?.title || 'Video'}</span><span className="kb-meta">{host}</span></span>
          </a>
        );
      }
      case 'file': {
        // An attachment (WP 5.2): opens behind the reader's login.
        const url = n.attrs?.url || '';
        if (!url) return null;
        return (
          <a key={key} className="kb-video" href={url} target="_blank" rel="noopener noreferrer" download={n.attrs?.name || true}>
            <span className="play"><Paperclip size={18} /></span>
            <span className="kb-grow"><span className="kb-title" style={{ display: 'block' }}>{n.attrs?.name || 'File'}</span><span className="kb-meta">{['Attachment', fileSize(n.attrs?.size)].filter(Boolean).join(' · ')}</span></span>
            <Download size={16} style={{ color: 'var(--kb-dim)' }} />
          </a>
        );
      }
      case 'embedPage': {
        const id = n.attrs?.docId;
        const e = embeds[id];
        const title = e?.title || n.attrs?.title || 'A page';
        return (
          <div key={key} className="kb-embed" role="link" tabIndex={0} onClick={() => (onOpenPage ? onOpenPage(id) : goKb('page', id))}
               onKeyDown={(ev) => { if (ev.key === 'Enter') (onOpenPage ? onOpenPage(id) : goKb('page', id)); }}>
            <BookOpen size={18} style={{ color: 'var(--kb-green-ink)', flex: '0 0 auto' }} />
            <span className="kb-grow"><span className="kb-title" style={{ display: 'block' }}>{title}</span>
              <span className="kb-meta">{e?.code ? `${e.code} · ` : ''}{e?.summary || 'Open this page'}</span></span>
          </div>
        );
      }
      case 'text': return <Marks key={key} node={n} />;
      default: return kids.length ? <div key={key}>{kids.map((c, i) => render(c, i, `${path}/${key}`))}</div> : null;
    }
  };

  if (nested) return <>{content.map((n, i) => render(n, i, ''))}<Lightbox src={zoom} onClose={() => setZoom('')} /></>;
  return (
    <div className="kb-doc">
      {content.map((n, i) => render(n, i, ''))}
      <Lightbox src={zoom} onClose={() => setZoom('')} />
    </div>
  );
}
