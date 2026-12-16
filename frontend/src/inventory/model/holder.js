// Item Management - who has an item, as one key (12/16/2026).

// An item's holder, for the Person filter: the person it is permanently with,
// else whoever has it on a live checkout - Who Has What's own rule. '' = nobody.
export const NOBODY = '__nobody';
export const LIVE = ['approved', 'pending_receipt', 'allocated'];
export function holderKeyOf(item, liveByItem) {
  const email = (item.assignedToEmail || '').trim().toLowerCase();
  if (email) return email;
  const name = (item.assignedToName || '').trim().toLowerCase();
  if (name) return `name:${name}`;
  const co = liveByItem.get(item.id);
  return co ? ((co.requestedByEmail || '').toLowerCase() || `name:${(co.requestedBy || '').toLowerCase()}`) : '';
}

// The person a lost / retired item is declared against (Who Has What lists it
// under them too), the same shape of key. '' = none.
export function declaredKeyOf(item) {
  if (!item.opStatus) return '';
  const email = (item.opStatusPersonEmail || '').trim().toLowerCase();
  if (email) return email;
  const name = (item.opStatusPersonName || '').trim().toLowerCase();
  return name ? `name:${name}` : '';
}
