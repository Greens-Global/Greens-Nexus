// How personal or sick time is paid (Neil, 12/29/2026): the employee picks
// their sick hours, their vacation hours or unpaid. The server says what they
// may pick and how the hours split (leave_balances.pay_options); vacation is
// only ever used because they chose it here and the request was approved.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { formatHoursWords } from '../lib/hoursText';

const h = (v) => formatHoursWords(v);
const split = (s) => ['sick', 'vacation', 'unpaid'].filter(k => s[k] > 0).map(k => `${h(s[k])} ${k}`).join(', ');

export function usePayOptions({ type, start, end, startTime, endTime, skip }) {
  const key = skip || !start || !end ? '' : JSON.stringify({ type, start, end, start_time: startTime || '', end_time: endTime || '' });
  const [got, setGot] = useState({ key: '', pay: null });
  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    // A read that fails leaves the choice to the server, which suggests the same.
    api.timeOffPayOptions(JSON.parse(key)).then(p => live && setGot({ key, pay: p?.options?.length ? p : null }))
      .catch(() => live && setGot({ key, pay: null }));
    return () => { live = false; };
  }, [key]);
  return key && got.key === key ? got.pay : null;
}

export const chosenPay = (pay, value) => pay?.options.find(o => o.key === value) || pay?.options.find(o => o.key === pay.suggested);

export default function PayWithField({ pay, value, onChange, personal }) {
  if (!pay) return null;
  const pick = chosenPay(pay, value);
  const say = pay.crossesYear ? `This runs into ${pay.year}, and sick time belongs to one year. To use sick time, send one request for each year.`
    : !(pay.sickLeft > 0) ? `You have no sick time left for ${pay.year}. These days are unpaid unless you ask to use your vacation hours.`
      : pay.sickLeft < pay.needed ? `You have ${h(pay.sickLeft)} of sick time left for ${pay.year}, and this request is ${h(pay.needed)}.`
        : `You have ${h(pay.sickLeft)} of sick time left for ${pay.year}.`;
  return (
    <div style={{ display: 'grid', gap: 5 }}>
      <label style={{ display: 'grid', gap: 5, maxWidth: 320 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink)' }}>Pay With</span>
        <select className="form-input" aria-label="Pay With" value={pick.key} style={{ fontSize: 13 }} onChange={e => onChange(e.target.value)}>
          {pay.options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
      </label>
      <div aria-live="polite" style={{ fontSize: 12, color: 'var(--muted)' }}>
        {say} <span style={{ color: 'var(--ink)', fontWeight: 600 }}>This request: {split(pick.split)}.</span>
        {pick.split.vacation > 0 && ' Your approver decides whether vacation can be used.'}
        {personal && pick.split.sick > 0 && ' Personal time uses the same hours you would need if you got sick.'}
      </div>
    </div>
  );
}
