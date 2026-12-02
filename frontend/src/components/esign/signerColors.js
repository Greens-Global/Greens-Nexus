// DocuSign-style recipient colors - each signer owns one; their fields inherit
// it. Shared by the send wizard, the signing screen and the envelope panel.
export const RCOLORS = [
  { solid: '#f59e0b', soft: 'rgba(245,158,11,0.16)' },   // amber
  { solid: '#3b82f6', soft: 'rgba(59,130,246,0.14)' },   // blue
  { solid: '#10b981', soft: 'rgba(16,185,129,0.14)' },   // emerald
  { solid: '#ec4899', soft: 'rgba(236,72,153,0.13)' },   // pink
  { solid: '#8b5cf6', soft: 'rgba(139,92,246,0.14)' },   // violet
  { solid: '#f97316', soft: 'rgba(249,115,22,0.15)' },   // orange
];
export const rcolor = (i) => RCOLORS[i % RCOLORS.length];
