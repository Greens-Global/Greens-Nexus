// One quiet sentence of counts (12/09/2026, the 11/17 rule: no stat tiles, no
// boxed counts). Each part is a phrase - "12 people", "2 onboarding" - parted
// by plain hyphens; a part with `onClick` is a button (underlined, the one in
// force pressed), the rest are words. People's landing and Checklists use it.
import { Fragment } from 'react';
import './summaryLine.css';
import { CountSkeleton } from '../components/AsyncState';

/**
 * parts: [{ key, words, onClick?, pressed?, title?, tone?: 'bad' | 'warn', disabled? }
 *         | { key, node }] - falsy parts are left out.
 * `words` may be a node (a skeleton while a count loads).
 */
export function SummaryLine({ parts, label = 'Summary', style, className = '' }) {
  const shown = parts.filter(Boolean);
  return (
    <div className={`nx-sum ${className}`} role="group" aria-label={label} style={style}>
      {shown.map((p, i) => (
        <Fragment key={p.key}>
          {/* The hyphen sits outside the phrase: a long line breaks between
              phrases, never inside one. */}
          {i > 0 && <span className="nx-sum-sep" aria-hidden="true"> - </span>}
          <span className="nx-sum-part">
          {p.node ? p.node : p.onClick ? (
            <button type="button" className={`nx-sum-btn${p.tone ? ` tone-${p.tone}` : ''}`} onClick={p.onClick}
              aria-pressed={p.pressed == null ? undefined : !!p.pressed} title={p.title} disabled={p.disabled}>
              {p.words}
            </button>
          ) : (
            <span className={p.tone ? `tone-${p.tone}` : undefined} title={p.title}>{p.words}</span>
          )}
          </span>
        </Fragment>
      ))}
    </div>
  );
}

/** A count inside a phrase: a skeleton while it loads, "-" when the read failed. */
export function SumCount({ n, loading, failed = 'failed' }) {
  if (loading || n == null) return <CountSkeleton width="1.2em" />;
  if (n === failed) return <span title="Couldn't load">-</span>;
  return n;
}

export const plural = (n, one, many) => (n === 1 ? one : many);
