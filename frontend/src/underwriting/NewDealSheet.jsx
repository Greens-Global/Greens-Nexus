// New Deal: the few things that make a working model - what it is called,
// what kind of deal it is, where it is, the price, and what to start from (a
// starter that ships with Nexus, or one of the team's own playbooks from the
// Library). Everything else is changed on the deal itself.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { FS } from '../lib/typeScale';
import { analyze, headline } from './engine/analyze';
import { DEAL_KINDS, blankModel, normalizeModel } from './engine/defaults';
import { STARTERS, buildStarter, starterFor } from './engine/starters';
import { applyOffering, offeringWords } from './engine/market';
import { AiOff } from './ai';
import { applyItem, defaultPlaybook, describe } from './library';
import { Field, Fields, Num, Pick } from './ui';
import { KindMark } from './marks';
import { BODY, ERR, H3, HINT, US_STATES, money, problemOf } from './lib';

function Choice({ name, value, checked, onPick, title, hint, mark }) {
  return (
    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '9px 0', borderTop: '1px solid var(--line)', cursor: 'pointer' }}>
      <input type="radio" name={name} value={value} checked={checked} onChange={() => onPick(value)} style={{ marginTop: mark ? 10 : 3 }} />
      {mark}
      <span style={{ minWidth: 0 }}>
        <span style={{ ...BODY, fontWeight: 600, display: 'block' }}>{title}</span>
        {hint && <span style={{ ...HINT, display: 'block' }}>{hint}</span>}
      </span>
    </label>
  );
}

/**
 * `start`: what a package received already says (name, place, asking price), or one of our own
 * facilities (its name, place, `facilityId` and - when the person may open it - `propertyAssetId`,
 * with `kind` an expansion) - filled in for the person to check.
 */
export default function NewDealSheet({ me, onClose, onCreated, toastErr, start = null, startWords = '' }) {
  const [name, setName] = useState(start?.name || '');
  const [kind, setKind] = useState(DEAL_KINDS.some((k) => k.key === start?.kind) ? start.kind : 'acquisition');
  const [state, setState] = useState(US_STATES.includes(start?.state) ? start.state : '');
  const [city, setCity] = useState(start?.city || '');
  const [address, setAddress] = useState(start?.address || '');
  const [source, setSource] = useState(start?.source || '');
  const [price, setPrice] = useState(start?.price || null);
  const [from, setFrom] = useState('');           // 's:<starter>' | 'p:<playbook id>', '' = follow the kind
  const [books, setBooks] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [tried, setTried] = useState(false);
  // An offering memorandum read by AI (dormant until Nexus AI is on): it fills
  // the boxes above for the person to check, and its figures go into the model.
  const [paste, setPaste] = useState(null);       // null = closed, else the text
  const [reading, setReading] = useState(false);
  const [offer, setOffer] = useState(null);
  const readOffering = async () => {
    setReading(true); setErr('');
    try {
      const x = await api.uwAiOffering(paste);
      setOffer(x); setPaste(null);
      if (x.name && !name.trim()) setName(x.name);
      if (x.city && !city.trim()) setCity(x.city);
      if (x.address && !address.trim()) setAddress(x.address);
      if (x.state && !state) setState(x.state);
      if (x.price && !price) setPrice(x.price);
    } catch (e) { setErr(problemOf(e, 'Could not read that text.')); } finally { setReading(false); }
  };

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
      if (offer) model = normalizeModel(applyOffering(model, offer));
      let results = {};
      try { results = headline(analyze(model)); } catch { /* opens without a headline */ }
      const out = await api.uwCreateDeal({ name: name.trim(), kind, state, city: city.trim(), address: address.trim(), source: source.trim(), model, results,
        facilityId: start?.facilityId || '', propertyAssetId: start?.propertyAssetId || '' });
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
        {startWords && <div style={{ ...BODY, margin: '4px 0 8px' }} data-testid="uw-new-from-package">{startWords}</div>}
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

        {me?.canEdit && !me.ai && <AiOff style={{ marginTop: 10 }}>Filling this in from an offering memorandum with AI</AiOff>}
        {me?.ai && offer && (
          <div style={{ ...HINT, marginTop: 10, color: 'var(--ink)' }} data-testid="uw-offer-read">
            Read from the offering memorandum: {offeringWords(offer, money) || 'nothing it could use'}. It goes into the model when the deal starts - check every figure against the document.{' '}
            <button type="button" className="uw-link" onClick={() => setOffer(null)}>Leave It Out</button>
          </div>
        )}
        {me?.ai && !offer && paste === null && (
          <div style={{ marginTop: 10 }}><button type="button" className="uw-link" style={{ fontSize: FS.body }} onClick={() => setPaste('')}>Fill this in from an offering memorandum...</button></div>
        )}
        {me?.ai && paste !== null && (
          <div style={{ marginTop: 10 }}>
            <div style={HINT}>Paste the memorandum's text. AI pulls out the asking price, the trailing figures and the unit mix for you to check. The text is sent to the AI model to be read.</div>
            <textarea className="form-input" value={paste} onChange={(e) => setPaste(e.target.value)} aria-label="Offering memorandum text" placeholder="Paste the text here"
              style={{ width: '100%', minHeight: 150, resize: 'vertical', lineHeight: 1.5, fontSize: FS.body, marginTop: 6 }} />
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button type="button" className="secondary-btn" onClick={readOffering} disabled={reading || paste.trim().length < 40}>{reading ? 'Reading...' : 'Read It'}</button>
              <button type="button" className="secondary-btn" onClick={() => setPaste(null)} disabled={reading}>Cancel</button>
            </div>
          </div>
        )}

        <h3 style={H3}>Kind of Deal</h3>
        <div role="radiogroup" aria-label="Kind of deal">
          {DEAL_KINDS.map((k) => <Choice key={k.key} name="uw-kind" value={k.key} checked={kind === k.key} onPick={setKind} title={k.label} hint={k.hint} mark={<KindMark kind={k.key} size={32} />} />)}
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
