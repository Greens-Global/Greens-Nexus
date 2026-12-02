// The State or Province box on a person (Pranshu, 12/02/2026): a dropdown of
// the picked country's states, for every country. The list is ~340 KB, so it
// loads when a form with this box opens - never on first paint.
import { useEffect, useState } from 'react';

let pending = null;
const loadCountries = () => (pending ||= import('country-region-data/data.json')
  .then(m => m.default)
  .catch((err) => { pending = null; throw err; }));   // a failed load is tried again next time

// What is stored: the two-letter code in the US ("CA" - what the directory's
// time zone guess and the hiring documents already read), the name anywhere
// else ("West Bengal" - how an address is written there).
const stored = (country, r) => (country === 'US' ? r.shortCode : r.name);

export default function StateSelect({ id, country, value, onChange, style }) {
  const [countries, setCountries] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let on = true;
    loadCountries().then(c => on && setCountries(c)).catch(() => on && setFailed(true));
    return () => { on = false; };
  }, []);

  const box = { width: '100%', ...style };
  // The list did not load (offline): the typed box, as it was before.
  if (failed) return <input id={id} className="form-input" style={box} value={value || ''} onChange={e => onChange(e.target.value)} />;
  if (!country || !countries) {
    return (
      <select id={id} className="form-input" style={box} value={value || ''} disabled>
        <option value={value || ''}>{value || (country ? 'Loading...' : 'Choose a country first')}</option>
      </select>
    );
  }

  const regions = countries.find(c => c.countryShortCode === country)?.regions || [];
  // Microsoft 365 and older records write "California"; it is CA on the list.
  const typed = (value || '').trim().toLowerCase();
  const hit = typed && regions.find(r => r.name.toLowerCase() === typed || r.shortCode.toLowerCase() === typed);
  const current = hit ? stored(country, hit) : (value || '');
  return (
    <select id={id} className="form-input" style={box} value={current} onChange={e => onChange(e.target.value)}>
      <option value="">-</option>
      {current && !hit && <option value={current}>{current}</option>}
      {regions.map(r => <option key={`${r.shortCode}:${r.name}`} value={stored(country, r)}>{r.name}</option>)}
    </select>
  );
}
