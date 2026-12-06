import NewButton from '../NewButton';

// The create button of a tracker's toolbar (MRI, MRE, Management Fees). It was
// "+ Add" (Charmi, 10/07); since Neil's 11/13/2026 "+ New is the one create
// button ... consistent across Nexus" it is the house NewButton, as Loans has
// been since 12/02/2026 (12/06/2026, Accounting UI pass step 1). `items`:
// [{ key, label, hint?, Icon?, onPick }] - one thing to start = it starts it
// (read aloud as "New <label>"), several = the menu. It sits last on the
// toolbar: filters ... Customize, Export, (Sync Now), + New. The padding keeps
// it no wider than "+ Add" was, so no toolbar loses a word to it.
export default function AddMenu({ items, ariaLabel = 'New' }) {
  return (
    <NewButton items={items} menuLabel={ariaLabel} onPick={(key) => items.find((it) => it.key === key)?.onPick?.()}
      title={items.length === 1 ? items[0].hint || '' : ''} style={{ fontSize: 13, height: 30, padding: '0 9px' }} />
  );
}
