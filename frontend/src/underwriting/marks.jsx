// The module's quiet marks (Neil, 12/10/2026: "add icons and make this a
// little bit more visually appealing ... in a classy way"). Each kind of
// deal has ONE icon and ONE hue, drawn as a small round mark - never a tile,
// a pill or a colored bar (the 11/17 look). The verdict carries an icon
// beside its colored word, and the stage is a ladder of four steps.
import { Blocks, CircleArrowDown, CircleCheck, CircleDashed, CircleX, Landmark, Repeat2, Shovel, Warehouse } from 'lucide-react';
import { DEAL_STATUSES } from './engine/defaults';

// The kinds' hues are their own family (uw.css --uw-k-*), never the chart series.
export const KIND_LOOK = {
  acquisition: { Icon: Warehouse, hue: 'var(--uw-k-acq)' },
  development: { Icon: Shovel, hue: 'var(--uw-k-dev)' },
  expansion: { Icon: Blocks, hue: 'var(--uw-k-exp)' },
  conversion: { Icon: Repeat2, hue: 'var(--uw-k-conv)' },
  refinance: { Icon: Landmark, hue: 'var(--uw-k-refi)' },
};
export const kindLook = (k) => KIND_LOOK[k] || KIND_LOOK.acquisition;

export function KindMark({ kind, size = 36, title }) {
  const { Icon, hue } = kindLook(kind);
  return (
    <span className="uw-mark" style={{ '--uw-hue': hue, width: size, height: size }} title={title} aria-hidden={title ? undefined : 'true'}>
      <Icon size={Math.round(size * 0.5)} strokeWidth={1.75} />
    </span>
  );
}

const VERDICT_ICON = { pursue: CircleCheck, lower: CircleArrowDown, pass: CircleX, none: CircleDashed };
export function VerdictIcon({ verdict, size = 16 }) {
  const Icon = VERDICT_ICON[verdict] || CircleDashed;
  return <Icon size={size} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />;
}

const STEPS = DEAL_STATUSES.filter((s) => s.open);
/** Four short steps, Screening to Under Contract; a closed deal fills them all, a passed one is muted. */
export function StageLadder({ status }) {
  const at = STEPS.findIndex((s) => s.key === status);
  const done = status === 'closed' ? STEPS.length : at + 1;
  return (
    <span className={`uw-ladder${status === 'passed' ? ' is-passed' : ''}`} aria-hidden="true">
      {STEPS.map((s, i) => <i key={s.key} className={i < done ? 'is-on' : ''} />)}
    </span>
  );
}
