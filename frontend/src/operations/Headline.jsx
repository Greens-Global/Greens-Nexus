// Operations: the pieces every tab reads with - the headline sentence and a
// section's title line.

// The page's figures read as words (Neil, 11/17/2026: no stat tiles): one lead
// sentence, one quiet line under it. A part is plain text or [text, where it
// goes, onClick] - a figure that opens the list behind it.
export function Said({ part }) {
  if (!Array.isArray(part)) return part;
  const [text, to, onClick] = part;
  return <button type="button" className="ops-said" onClick={onClick} aria-label={`${text}. ${to}`} title={to}>{text}</button>;
}
export function Headline({ lead, rest = [] }) {
  const quiet = rest.filter(Boolean);
  return (
    <div className="ops-say">
      <p className="ops-say-lead">{lead.filter(Boolean).map((x, i) => <span key={i}><Said part={x} /></span>)}</p>
      {quiet.length > 0 && (
        <p className="ops-say-rest">{quiet.map((x, i) => <span key={i}>{i > 0 && <span aria-hidden="true"> - </span>}<Said part={x} /></span>)}</p>
      )}
    </div>
  );
}

export const Head = ({ title, sub, right }) => (
  <div className="ops-sec-head">
    <h3 className="ops-sec-title">{title}</h3>
    {sub && <span className="ops-sec-sub">{sub}</span>}
    {right}
  </div>
);
