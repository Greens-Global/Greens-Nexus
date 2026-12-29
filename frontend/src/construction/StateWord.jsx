// A state as a colored word on the row's own line (Neil, 11/17/2026: no pill
// around a state). The hue is mixed toward the text color so it reads in
// light and dark alike. Takes StatusLabel's props, so a screen only swaps the
// import.
export function StatusLabel({ label, color, title }) {
  return (
    <span title={title} data-state="" style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', color: `color-mix(in srgb, ${color} 78%, var(--text-primary))` }}>{label}</span>
  );
}
