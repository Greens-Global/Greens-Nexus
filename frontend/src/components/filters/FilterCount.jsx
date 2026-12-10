// How many a filtered list holds, as words (Neil, 12/10/2026: a filter "doesn't
// change the number of people shown"). Unfiltered it is the plain count
// ("18 people"); filtered it is "5 of 18 people" and a Clear Filters link
// that takes every filter off at once. A quiet line - never a pill.
export default function FilterCount({ shown, total, one, many, filtered, onClear, loading = false, style }) {
  if (loading) return null;
  const noun = (n) => (n === 1 ? one : many);
  const num = (n) => Number(n || 0).toLocaleString('en-US');
  return (
    <span className="nx-filt-count" aria-live="polite" style={style}>
      {filtered
        ? <><b>{num(shown)}</b> of {num(total)} {noun(total)}</>
        : <>{num(total)} {noun(total)}</>}
      {filtered && onClear && (
        <button type="button" className="nx-filt-clear" onClick={onClear}>Clear Filters</button>
      )}
    </span>
  );
}
