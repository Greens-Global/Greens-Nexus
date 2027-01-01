// A person's Microsoft 365 account: the one button that is right for them
// (Neil, 12/28/2026: "why does provision button come up if they are already
// provisioned?"). Provision only CREATES an account, so it stands only where
// there is none to make it fail; an account made outside Nexus is LINKED
// instead - a person's own press, after the question says what linking sets
// in motion (the two-way contact sync). Guests, people who left and anyone
// already linked get no button. The server decides (backend/m365_link.py).
import { useEffect, useState } from 'react';
import { CheckCircle, Link2 } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';

const FIELD_WORDS = {
  phone: 'mobile phone', office_phone: 'work phone', location: 'office', street_address: 'street address',
  city: 'city', state: 'state', postal_code: 'ZIP', country: 'country', job_title: 'job title', department: 'department',
};
const GRAPH_WORDS = {
  mobilePhone: 'mobile phone', businessPhones: 'work phone', officeLocation: 'office', streetAddress: 'street address',
  city: 'city', state: 'state', postalCode: 'ZIP', country: 'country', jobTitle: 'job title', department: 'department',
};
const list = (keys, words = FIELD_WORDS) => {
  const w = (keys || []).map(k => words[k] || k);
  return w.length > 1 ? `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}` : w[0] || '';
};

// Staff who are here and whose record carries no Microsoft account.
export function mayNeedAccount(e) {
  return !!e && (e.identityType || 'internal') === 'internal' && !e.m365Id && e.status !== 'offboarded';
}

// What the confirm says: what linking is, then what the first sync will move.
export function linkQuestion(e, info) {
  const from = list(info?.sync?.fromMicrosoft);
  const to = list(info?.sync?.toMicrosoft);
  const moves = [from && `Microsoft 365 fills in their ${from} here`, to && `Nexus sends their ${to} to Microsoft 365`].filter(Boolean);
  return [
    `${info.email} already has a Microsoft 365 account that was made outside Nexus. Linking joins ${e.firstName || 'this person'}'s record to it - nothing new is created and no license changes.`,
    'From then on their job title, department, phones and address stay in step with Microsoft 365 both ways.',
    moves.length ? `Right away: ${moves.join(', and ')}.` : 'Nothing differs today, so nothing moves right away.',
  ].join('\n\n');
}

// What the toast says once it is linked.
export function linkedWords(result) {
  const r = result || {};
  if (r.error) return `Linked. The first sync did not finish (${r.error}) - it is tried again within 15 minutes.`;
  const bits = ['Linked to their Microsoft 365 account.'];
  if (r.pulled?.length) bits.push(`Updated from Microsoft 365: ${list(r.pulled)}.`);
  if (r.pushed?.length) bits.push(`Sent to Microsoft 365: ${list(r.pushed, GRAPH_WORDS)}.`);
  if (r.waiting?.length && !r.writesEnabled) bits.push('This environment does not write to Microsoft 365 - production does.');
  return bits.join(' ');
}

// Ask, then link. `known` is what the page already read; `workEmail` is for a
// record that has no work email yet (typed in Provision). True once linked.
export async function startLink(e, { workEmail = '', known = null, onLinked, toastOk, toastErr }) {
  let info = known;
  try { info = info || await api.getM365Account(e.id, workEmail); }
  catch (err) { toastErr?.(err?.message || 'Could not reach Microsoft 365.'); return false; }
  if (info.state === 'blocked') { await dialog.alert(info.reason, { title: 'This Account Cannot Be Linked' }); return false; }
  if (info.state !== 'found') { toastErr?.(info.state === 'none' ? `No Microsoft 365 account uses ${info.email || 'that address'}.` : 'There is no account to link.'); return false; }
  const ok = await dialog.confirm(linkQuestion(e, info), { title: 'Link Their Microsoft Account?', confirmText: 'Link Account' });
  if (!ok) return false;
  try {
    const updated = await api.linkM365(e.id, workEmail && !e.workEmail ? { work_email: workEmail } : {});
    onLinked?.(updated);
    toastOk?.(linkedWords(updated?.m365Result));
    return true;
  } catch (err) { toastErr?.(err?.message || 'Could not link the account.'); return false; }
}

export default function MicrosoftAccountButton({ e, canEdit, onProvision, onLinked, toastOk, toastErr, style }) {
  const applies = canEdit && mayNeedAccount(e);
  // Kept with the person it was asked for, so walking to the next person never
  // shows the last one's button. Nothing = still asking; { state: 'none' } when
  // Microsoft could not be asked - Provision then checks for itself on the server.
  const key = applies ? `${e.id}|${e.workEmail || ''}` : '';
  const [got, setGot] = useState({ key: '', info: null });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    api.getM365Account(key.split('|')[0]).then(r => { if (live) setGot({ key, info: r || { state: 'none' } }); })
      .catch(() => { if (live) setGot({ key, info: { state: 'none' } }); });
    return () => { live = false; };
  }, [key]);
  const info = got.key === key ? got.info : null;
  if (!applies || !info) return null;
  if (info.state === 'found' || info.state === 'blocked') {
    return (
      <button type="button" className="primary-btn is-midnight" disabled={busy} style={style}
        title="They already have a Microsoft 365 account - join this record to it"
        onClick={async () => { setBusy(true); await startLink(e, { known: info, onLinked, toastOk, toastErr }); setBusy(false); }}>
        <Link2 size={13} /> Link Microsoft Account
      </button>
    );
  }
  if (info.state !== 'none') return null;
  return (
    <button type="button" className="primary-btn is-midnight" disabled={info.canProvision === false} onClick={onProvision} style={style}
      title={info.canProvision === false ? 'Provision works only on the live site - from here it would create a real account' : 'Create their Microsoft 365 account'}>
      <CheckCircle size={13} /> Provision
    </button>
  );
}
