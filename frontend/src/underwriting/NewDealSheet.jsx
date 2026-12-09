// New Deal: the few things that make a working model - what it is called,
// what kind of deal it is, where it is, the price, and what to start from (a
// starter that ships with Nexus, or one of the team's own playbooks from the
// Library). Everything else is changed on the deal itself.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { FS } from '../lib/typeScale';
import { analyze, headline } from './engine/analyze';
import { DEAL_KINDS, blankModel } from './engine/defaults';
import { STARTERS, buildStarter, starterFor } from './engine/starters';
import { applyItem, defaultPlaybook, describe } from './library';
import { Field, Fields, Num, Pick } from './ui';
import { BODY, ERR, H3, HINT, US_STATES, problemOf } from './lib';

function Choice({ name, value, checked, onPick, title, hint }) {
  return (
    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '9px 0', borderTop: '1px solid var(--line)', cursor: 'pointer' }}>
      <input type="radio" name={name} value={value} checked={checked} onChange={() => onPick(value)} style={{ marginTop: 3 }} />
      <span style={{ minWidth: 0 }}>
        <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>{title}</span>
        {hint && <span style={{ ...HINT, display: 'block' }}>{hint}</span>}
      </span>
    </label>
  );
}

export default function NewDealSheet({ onClose, onCreated, toastErr }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState('acquisition');
  const [state, setState] = useState('');
  const [city, setCity] = useState('');
  const [address, setAddress] = useState('');
  const [source, setSource] = useState('');
  const [price, setPrice] = useState(null);
  const [from, setFrom] = useState('');           // 's:<starter>' | 'p:<playbook id>', '' = follow the kind
  const [books, setBooks] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [tried, setTried] = useState(false);

  useEffect(() => {
    let on = true;
    api.uwLibrary('playbook').then((d) => { if (on) setBooks(d.items || []); }).catch(() => { /* starters still work */ });
    return () => { on = false; };
  }, []);

  // Until something is picked by hand, the start follows the kind of deal:
  // the team's default playbook for it, else the starter that fits.
  const suggested = useMemo(() => {
    const book = defaultPlaybook(books, kind);
    return book ? `p:${book.id}` : `s:${starterFor(kind).key}`;
  }, [books, kind]);
  const picked = from || suggested;
  const dirty = !!(name || city || address || source || price);

  const create = async () => {
    setTried(true);
    if (!name.trim()) { setErr('Give the deal a name.'); return; }
    setBusy(true); setErr('');
    try {
      let model;
      if (picked.startsWith('p:')) {
        const book = books.find((b) => `p:${b.id}` === picked);
        model = applyItem('playbook', blankModel({ general: { state }, purchase: { price: price || 0 } }), book?.data || {});
      } else {
        model = buildStarter(picked.slice(2), price ? { state, price } : { state });
      }
      let results = {};
      try { results = headline(analyze(model)); } catch { /* opens without a headline */ }
      const out = await api.uwCreateDeal({ name: name.trim(), kind, state, city: city.trim(), address: address.trim(), source: source.trim(), model, results });
      onCreated(out.deal);
    } catch (e) {
      const msg = problemOf(e, 'Could not start the deal.');
      setErr(msg); toastErr?.(msg);
    } finally { setBusy(false); }
  };

  const footer = (close) => (
    <>
      <button type="button" className="secondary-btn" onClick={() => close()} disabled={busy}>Cancel</button>
      <button type="button" className="primary-btn" onClick={create} disabled={busy} data-testid="uw-create">{busy ? 'Starting...' : 'Start Deal'}</button>
    </>
  );

  return (
    <Modal title="New Deal" onClose={onClose} footer={footer} isDirty={dirty} saveText={null}>
      <div className="nx-cascade">
        <div style={{ ...HINT, marginBottom: 6 }}>
          The deal opens as a working model with placeholder numbers. Replace them with the real ones as you get them - the results follow as you type.
        </div>
        <Fields min={220}>
          <Field label="Deal Name" span={2}>
            {(id) => <input id={id} className="form-input" value={name} autoFocus onChange={(e) => setName(e.target.value)} placeholder="Maple Street Storage"
              aria-invalid={tried && !name.trim()} style={tried && !name.trim() ? { borderColor: 'hsl(var(--color-red))' } : undefined} />}
          </Field>
          <Field label="Purchase Price" hint={'You can type "8.4m".'}>
            {(id) => <Num id={id} kind="money" value={price} allowNull onChange={setPrice} placeholder="Asking price" />}
          </Field>
          <Field label="State" hint="Sets the starting property tax rule.">
            {(id) => <Pick id={id} field value={state} onChange={setState} options={[{ key: '', label: 'Not set' }, ...US_STATES.map((s) => ({ key: s, label: s }))]} />}
          </Field>
          <Field label="City">{(id) => <input id={id} className="form-input" value={city} onChange={(e) => setCity(e.target.value)} />}</Field>
          <Field label="Address">{(id) => <input id={id} className="form-input" value={address} onChange={(e) => setAddress(e.target.value)} />}</Field>
          <Field label="Where It Came From" hint="A broker, a listing, an owner we called.">
            {(id) => <input id={id} className="form-input" value={source} onChange={(e) => setSource(e.target.value)} />}
          </Field>
        </Fields>

        <h3 style={H3}>Kind of Deal</h3>
        <div role="radiogroup" aria-label="Kind of deal">
          {DEAL_KINDS.map((k) => <Choice key={k.key} name="uw-kind" value={k.key} checked={kind === k.key} onPick={setKind} title={k.label} hint={k.hint} />)}
        </div>

        <h3 style={H3}>Start From</h3>
        <div role="radiogroup" aria-label="Start from">
          {books.map((b) => (
            <Choice key={b.id} name="uw-from" value={`p:${b.id}`} checked={picked === `p:${b.id}`} onPick={setFrom}
              title={`${b.name}${b.isDefault ? ' (default)' : ''}`}
              hint={[b.shared ? 'Shared playbook' : 'Your playbook', b.description || describe('playbook', b.data)].filter(Boolean).join(' - ')} />
          ))}
          {STARTERS.map((s) => <Choice key={s.key} name="uw-from" value={`s:${s.key}`} checked={picked === `s:${s.key}`} onPick={setFrom} title={s.label} hint={s.hint} />)}
        </div>
        {err && <div style={{ ...ERR, marginTop: 12, fontSize: FS.body }} role="alert">{err}</div>}
      </div>
    </Modal>
  );
}
