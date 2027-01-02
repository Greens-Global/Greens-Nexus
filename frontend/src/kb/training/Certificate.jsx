// The certificate, on the screen (Neil, 01/01/2027: the course "didn't let me
// see my certificate at the end"). Drawn on the same 792 x 612 page as the PDF
// (backend routers/kb_training.certificate_pdf keeps the same places), so what
// a person sees here is what Download gives them. Paper is white in dark mode too.
import { formatDate } from '../../lib/datetime';

const GREEN = '#1e7b4e';
const INK = '#0f172a';
const DIM = '#64748b';
const MID = 396;

function Line({ y, size, weight = 400, fill = DIM, children }) {
  return <text x={MID} y={y} textAnchor="middle" fontSize={size} fontWeight={weight} fill={fill}>{children}</text>;   // type-ok: units of the drawing, not pixels
}

function Seal({ x = MID, y = 436 }) {
  return (
    <g transform={`translate(${x} ${y})`}><g className="kb-cert-seal">
      <path d="M-22 26 L-34 78 L-17 68 L-6 82 L2 34 Z M22 26 L34 78 L17 68 L6 82 L-2 34 Z" fill="#a8cf45" />
      {Array.from({ length: 18 }, (_, i) => { const a = (i * Math.PI) / 9; return <circle key={i} cx={38 * Math.cos(a)} cy={38 * Math.sin(a)} r="8" fill={GREEN} />; })}
      <circle r="40" fill={GREEN} />
      <circle r="32" fill="none" stroke="#fff" strokeWidth="1.5" />
      <path d="M-15 1 L-4 12 L16 -11" fill="none" stroke="#fff" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" pathLength="1" className="kb-cert-check" />
    </g></g>
  );
}

export default function Certificate({ cert, name, title, score }) {
  const on = formatDate(cert.issued_on || cert.issued_at, '');
  const until = cert.expires_at ? formatDate(cert.expires_at, '') : '';
  const earned = `Completed ${on}${score ? ` with a score of ${score}%` : ''}`;
  return (
    <svg className="kb-cert" viewBox="0 0 792 612" role="img" aria-label={`Certificate of Completion. ${name}, ${title}. ${earned}. Serial ${cert.serial}.`}>
      <rect width="792" height="612" fill="#fff" />
      <rect x="28" y="28" width="736" height="556" fill="none" stroke={GREEN} strokeWidth="2" />
      <rect x="36" y="36" width="720" height="540" fill="none" stroke="#cbd5e1" strokeWidth="1" />
      <Line y={92} size={16} weight={700} fill={GREEN}>Greens Global</Line>
      <Line y={146} size={34} weight={700} fill={INK}>Certificate of Completion</Line>
      <Line y={186} size={14}>This certifies that</Line>
      <Line y={232} size={30} weight={700} fill={INK}>{name}</Line>
      <line x1="226" x2="566" y1="248" y2="248" stroke="#cbd5e1" />
      <Line y={276} size={14}>completed the course</Line>
      <Line y={314} size={22} weight={700} fill={INK}>{title}</Line>
      <Line y={344} size={14} fill="#334155">{earned}</Line>
      {until && <Line y={364} size={12}>Valid through {until}</Line>}
      <Seal />
      <Line y={554} size={11}>Serial {cert.serial}. Check any certificate in Nexus under Training, Certificate Check.</Line>
    </svg>
  );
}
