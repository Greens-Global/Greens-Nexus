// The small picture beside the Dashboard's headline (Neil, 12/28/2026: "take it
// from good to great"). Drawn as one family: flat shapes, the brand's green, one
// warm gold and midnight, on a 32 grid. Each comes in with a small motion of its
// own, once - nothing loops, and nothing moves under reduced motion (style.css,
// "Greeting marks").
//
// With no occasion it is the REAL sky: the sun where it is between this place's
// sunrise and sunset, and after dark tonight's own moon (lib/realSky.js).
import { useId } from 'react';
import { skyAt } from '../lib/realSky';

const Sparkle = ({ x, y, r, c = 'gm-gold', d = 0 }) => (
  <path className={`gm-twinkle ${c}`} style={{ '--d': `${d}ms` }}
    d={`M${x} ${y - r}Q${x + r * 0.18} ${y - r * 0.18} ${x + r} ${y}Q${x + r * 0.18} ${y + r * 0.18} ${x} ${y + r}Q${x - r * 0.18} ${y + r * 0.18} ${x - r} ${y}Q${x - r * 0.18} ${y - r * 0.18} ${x} ${y - r}Z`} />
);
const Flame = ({ x, y, s = 1 }) => (
  <g transform={`translate(${x} ${y}) scale(${s})`}><path className="gm-flicker gm-gold" d="M0 0C-3 0-3.6-2.6-2.6-4.4C-1.8-5.8-.4-6.6 0-9C2-7 3.4-5 3.2-3C3-1 1.8 0 0 0Z" /></g>
);

function Sun({ p }) {
  const clip = useId();
  const x = 10.5 + 11 * p, y = 25 - 13.5 * Math.sin(Math.PI * p);
  return (<>
    <clipPath id={clip}><rect x="-4" y="-4" width="40" height="28.6" /></clipPath>
    <g clipPath={`url(#${clip})`}>
      <g className="gm-rise">
        <g transform={`translate(${x} ${y})`}>
          <circle r="4.9" className="gm-gold" />
          {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => <path key={a} className="gm-gold-line" d="M7.2 0H9" transform={`rotate(${a})`} />)}
        </g>
      </g>
    </g>
    <path className="gm-ground" d="M2.5 26.4H29.5" />
  </>);
}

// The lit part of the disc: half a circle on the bright side, closed by the
// terminator, an ellipse as wide as the phase says.
function Moon({ phase }) {
  const clip = useId();
  const r = 9.6, waxing = phase < 0.5, k = Math.min(0.86, Math.cos(2 * Math.PI * phase));   // 1 new, -1 full; a new moon keeps a sliver to be seen by
  const side = waxing ? 1 : 0, bulge = k > 0 ? 1 - side : side;
  const lit = `M15 ${17 - r}A${r} ${r} 0 0 ${side} 15 ${17 + r}A${Math.max(0.01, Math.abs(k) * r).toFixed(2)} ${r} 0 0 ${bulge} 15 ${17 - r}Z`;
  return (<>
    <clipPath id={clip}><path d={lit} /></clipPath>
    <g className="gm-rise">
      <circle cx="15" cy="17" r={r} className="gm-dim" />
      <path className="gm-gold" d={lit} />
      <g clipPath={`url(#${clip})`}>
        {[[11.4, 13.6, 2.3], [18.6, 18.4, 2.9], [12.2, 21.6, 1.6], [17.8, 11.4, 1.2]].map(([x, y, c]) => <circle key={x} className="gm-crater" cx={x} cy={y} r={c} />)}
      </g>
    </g>
    <Sparkle x={27} y={7} r={3} d={380} /><Sparkle x={28.4} y={17} r={1.8} d={560} />
  </>);
}

const RAYS = Array.from({ length: 10 }, (_, i) => i * 36);

const PICTURES = {
  cake: () => (<>
    <path className="gm-green" d="M5 19.5Q5 17 7.5 17H24.5Q27 17 27 19.5V28H5Z" />
    <path className="gm-cream" d="M5 20.2Q5 17 8 17H24Q27 17 27 20.2Q25.2 22.6 23.3 20.6Q21.5 23.4 19.6 20.6Q17.8 22.8 16 20.6Q14.2 23.4 12.4 20.6Q10.5 22.8 8.7 20.6Q6.8 22.6 5 20.2Z" />
    <path className="gm-ground" d="M3 29H29" />
    {[10.5, 16, 21.5].map((x) => <path key={x} className="gm-green-line" d={`M${x} 16.5V12.5`} />)}
    <Flame x={10.5} y={11.8} s={0.62} /><Flame x={16} y={11.8} s={0.82} /><Flame x={21.5} y={11.8} s={0.62} />
  </>),
  tree: () => (<>
    <rect x="14.3" y="26" width="3.4" height="4" rx=".8" className="gm-gold" />
    <path className="gm-green" d="M16 5.5L22 13H19.6L25 20H21.8L27.5 27H4.5L10.2 20H7L12.4 13H10Z" />
    <Sparkle x={16} y={5} r={4.2} d={260} />
    {[[13, 16.5], [18.7, 18], [11, 24], [16.5, 23.2], [21.8, 24.4]].map(([x, y], i) => <circle key={x} className="gm-twinkle gm-gold" style={{ '--d': `${420 + i * 90}ms` }} cx={x} cy={y} r="1.25" />)}
  </>),
  fireworks: () => (<>
    {RAYS.map((a, i) => <path key={a} className={`gm-burst ${i % 2 ? 'gm-green-line' : 'gm-gold-line'}`} pathLength="1" d="M4 0H11" transform={`translate(14 17) rotate(${a})`} />)}
    <Sparkle x={26.5} y={6.5} r={3.6} c="gm-green" d={420} /><Sparkle x={28} y={24} r={2.2} d={560} />
  </>),
  leaf: () => (<g className="gm-sway">
    <path className="gm-gold" d="M27 5C15 4 6 9 6 18C6 23 9.5 26 14 26C23 26 28 17 27 5Z" />
    <path className="gm-green-line" d="M4 29C8 22 13 16.5 20.5 11.5M11.2 19.8L11 14.5M14.8 16.2L20.5 17" />
  </g>),
  pumpkin: () => (<>
    <path className="gm-green-line" d="M16 9.5C16 6.5 17.5 5 20 4.5" />
    <ellipse cx="9.5" cy="19" rx="6.5" ry="8.5" className="gm-gold" /><ellipse cx="22.5" cy="19" rx="6.5" ry="8.5" className="gm-gold" /><ellipse cx="16" cy="19" rx="6.5" ry="9.5" className="gm-gold" />
    <path className="gm-night" d="M9 17.5L11 14L13 17.5ZM19 17.5L21 14L23 17.5ZM8.5 21H23.5C22.5 25 19.5 26.2 16 26.2S9.5 25 8.5 21Z" />
  </>),
  diya: () => (<>
    <path className="gm-green" d="M4 19H28C28 25 22.5 28 16 28S4 25 4 19Z" />
    <ellipse cx="16" cy="19" rx="12" ry="2.6" className="gm-cream" />
    <Flame x={16} y={18.6} s={1.55} />
  </>),
  moon: () => (<>
    <path className="gm-gold gm-rise" d="M20 25.6A11 11 0 1 1 20 6.4A9 9 0 1 0 20 25.6Z" /><Sparkle x={23.5} y={16} r={3.8} d={360} />
  </>),
  spark: () => (<><Sparkle x={13} y={17} r={10} c="gm-green" /><Sparkle x={25.5} y={7.5} r={5} d={200} /><Sparkle x={25.5} y={25.5} r={3.4} d={340} /></>),
  pi: () => (<>
    <circle cx="16" cy="16" r="12.5" className="gm-gold" />
    <path className="gm-night-line" d="M9.5 12H22.5M13 12C13 17 12.5 20 11 22.5M19 12V20C19 22 20.2 22.8 21.8 22" />
  </>),
  palm: () => (<>
    <circle cx="24" cy="10" r="4.4" className="gm-gold gm-rise" />
    <path className="gm-bark" d="M14 13C15.5 18 15.5 23 13.5 28.5" />
    <g className="gm-sway"><path className="gm-green" d="M14 13.5C10 9 5.5 9 2.5 13C7 11.8 10.5 12.5 14 13.5C9.5 13.5 6 16.5 5.5 21C8.2 17 11 14.8 14 13.5C13.5 9 10.5 5.8 6.5 5.5C10.5 7.5 12.5 10.2 14 13.5C15 9.5 18 6.8 21.5 7C18 8.5 15.8 10.8 14 13.5C18.5 12.2 22.5 14.5 23.5 19C20.5 15.5 17.5 14 14 13.5Z" /></g>
    <path className="gm-ground" d="M4 29H28" />
  </>),
  plane: () => (<g className="gm-fly">
    <path className="gm-green" d="M3 15.5L29 4L21 27.5L14.5 19Z" /><path className="gm-cream" d="M29 4L14.5 19L14.8 26.5L18 22.8Z" opacity=".95" />
  </g>),
  clock: () => (<>
    <circle cx="16" cy="16" r="12.5" className="gm-green" />
    <path className="gm-white-line" d="M16 16V8.5" /><path className="gm-hand gm-gold-line" d="M16 16H22" />
  </>),
  mug: () => (<>
    <path className="gm-green-line" d="M22 16.5H24.5A3.7 3.7 0 0 1 24.5 24H22" />
    <path className="gm-green" d="M6 14H22.5V24A4.5 4.5 0 0 1 18 28.5H10.5A4.5 4.5 0 0 1 6 24Z" />
    {[10.5, 14.3, 18.1].map((x, i) => <path key={x} className="gm-draw gm-gold-line" style={{ '--d': `${200 + i * 140}ms` }} pathLength="1" d={`M${x} 10.5C${x - 1.8} 8.5 ${x + 1.8} 6.5 ${x} 4`} />)}
  </>),
  check: () => (<>
    <circle cx="15" cy="17" r="11.5" className="gm-green" /><path className="gm-draw gm-white-line" style={{ '--d': '220ms' }} pathLength="1" d="M9.8 17.4L13.6 21.2L20.6 13.4" />
    <Sparkle x={27} y={6} r={4} d={560} />
  </>),
};

// A laurel with the number of years in it.
function Years({ n }) {
  return (<>
    {[1, -1].map((dir) => (
      <g key={dir} transform={dir < 0 ? 'translate(32 0) scale(-1 1)' : undefined}>
        <path className="gm-green-line" style={{ strokeWidth: 1.5 }} d="M15 29.5C8 28.5 3.8 23 3.8 16.5C3.8 12.5 5.2 9 8 6" />
        {[[11.5, 27.6, 18], [7, 24, 42], [4.3, 19, 68], [4.2, 13.4, 96], [6.6, 8, 122]].map(([x, y, a], i) => (
          <g key={a} transform={`translate(${x} ${y}) rotate(${a})`}>
            <g className="gm-twinkle" style={{ '--d': `${120 + i * 90}ms` }}>
              <path className="gm-gold" d="M0 0C-1.5-2.6-4.5-3-6.2-1.6C-5 .6-2 1.2 0 0Z" />
            </g>
          </g>
        ))}
      </g>
    ))}
    <text x="16" y={n > 9 ? 21 : 21.8} textAnchor="middle" className="gm-number" fontSize={n > 9 ? 12 : 15}>{n}</text>
  </>);
}

export default function GreetingMark({ mark = '', years = 0, now, zone }) {
  const Picture = PICTURES[mark];
  const sky = Picture || years ? null : skyAt(now, zone);
  return (
    <svg className="dk-sky" data-mark={years ? 'years' : mark || (sky.night ? 'night' : 'day')} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      {years ? <Years n={years} /> : Picture ? <Picture /> : sky.night ? <Moon phase={sky.phase} /> : <Sun p={sky.p} />}
    </svg>
  );
}
