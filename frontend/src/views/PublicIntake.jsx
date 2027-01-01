import { useEffect, useMemo, useState } from 'react';
import { CheckCircle, AlertTriangle, Send, ArrowRight, ArrowUp, ArrowDown, GripVertical } from 'lucide-react';
import { fetchPublicIntake, submitPublicIntake, publicIntake } from '../api';
import { formatDate } from '../lib/datetime';
import { Spinner, LoadingState } from '../components/AsyncState';
import DetailsFormFields from '../components/DetailsFormFields';
import PhoneField from '../components/PhoneField';
import { countryOfZone } from '../lib/phone';
import { LOCAL_TZ } from '../lib/worldClockZones';
import { UsDateInput } from '../ui/DateInput';
import { localTodayISO } from '../tasks/components';
import { GENDERS } from '../lib/genders';
import HireUploads from './HireUploads';
import { dropIntake, keepIntake, keptIntake } from '../lib/intakeDraft';

// ── A new hire's details form - /intake/{token} (Oct 14) ────────────────────
// Neil: "make a Nexus workflow that collects this data ... a massive intake
// where they can do it on their phone quickly ... publicly accessible. They
// don't need a Nexus account to fill it out." Once the offer is signed, the
// hiring packet starts here: the person answers once - their details, then
// every question their documents ask (built from the documents themselves) -
// and every document fills itself in. Renders OUTSIDE the sign-in gate like
// /sign/{token}: the emailed token is the credential (stored hashed, used
// once, dead after its date). Never shows pay.
//
// `preview` (Oct 23): the packet editor's Preview Intake Form renders this
// same page from the packet's computed form (POST /hr/packets/intake-preview)
// - nothing is fetched or sent - so HR sees exactly what the hire sees. With
// `onArrange` (12/24/2026) HR drags the questions into the order they want
// there, or moves them with the up and down buttons; the packet keeps it.
// `answerType(key)` is the control under a question for how it is answered.
//
// `edit` (12/22/2026): Edit My Details, opened from the signing page with the
// signing token - the same form, and saving it makes their documents again.
// `inPacket` (12/24/2026) is that form drawn on the packet's own Employee
// Details page: every answer is an open field, and Save appears on a change.

// The questions, their labels and their sections are the server's
// (hire_details.sections) - one list for this page, its preview and the packet.
export const sectionsOf = (page) => page?.sections || [{ title: 'Your Details',
  keys: [...(page?.fields || []), ...(page?.form || [])].map(f => f.key).filter(Boolean) }];

/** `key` moved to where `onto` stands (after it when coming from above in the
 *  same section, as a dragged row does), or last in the section `title`. */
export function moveQuestion(sections, key, { onto = '', title = '' }) {
  if (key === onto) return sections;
  return sections.map(s => {
    const keys = s.keys.filter(k => k !== key);
    const down = s.keys.includes(key) && s.keys.indexOf(key) < s.keys.indexOf(onto);
    if (onto && keys.includes(onto)) keys.splice(keys.indexOf(onto) + (down ? 1 : 0), 0, key);
    else if (!onto && s.title === title) keys.push(key);
    return { ...s, keys };
  }).filter(s => s.keys.length);
}
/** One step up (-1) or down (1), on into the section above or below. */
export function stepQuestion(sections, key, by) {
  const at = sections.findIndex(s => s.keys.includes(key));
  const { keys } = sections[at];
  const i = keys.indexOf(key) + by;
  if (i >= 0 && i < keys.length) return moveQuestion(sections, key, { onto: keys[i] });
  const next = sections[at + by];
  if (!next) return sections;
  return moveQuestion(sections, key, by < 0 ? { title: next.title } : { onto: next.keys[0] });
}
const WIDE = ['street', 'street2', 'permanent_address'];
// A promotion or separation details page (Oct 23) names its own documents.
const DOCS_FOR = { promotion: 'your promotion letter', separation: 'your separation documents' };
const AUTO = { first_name: 'given-name', last_name: 'family-name', phone: 'tel', street: 'address-line1', street2: 'address-line2',
  city: 'address-level2', state: 'address-level1', zip: 'postal-code', country: 'country-name' };
const ink = 'var(--ink, #111827)';
const muted = 'var(--muted, #6b7280)';
const lbl = { fontSize: 12, fontWeight: 700, color: muted, display: 'block', margin: '12px 0 5px' };
const input = { width: '100%', boxSizing: 'border-box', border: '1px solid var(--line, #d1d5db)', borderRadius: 10, padding: '11px 12px', fontSize: /* type-ok: iOS zooms a field under 16px */ 16, fontFamily: 'Inter,sans-serif', background: 'var(--card, #fff)', color: ink };
// Not `background`: the shorthand would wipe the arrow the country picker draws with it.
const phoneField = { ...input, background: undefined, backgroundColor: 'var(--card, #fff)' };
// The page has no record to say their country: a phone's code starts where they are.
const HERE = countryOfZone(LOCAL_TZ);
const head = { fontSize: 15, fontWeight: 800, color: ink, margin: '22px 0 2px', paddingTop: 14, borderTop: '1px solid var(--line, #e5e7eb)' };
const moveBtn = { background: 'none', border: 0, padding: 6, cursor: 'pointer', color: muted, display: 'flex' };

export default function PublicIntake({ token, preview, edit, inPacket = false, onChanged, onArrange, answerType }) {
  const [loaded, setPage] = useState(null);
  const page = preview || loaded;
  const [error, setError] = useState('');
  const [v, setV] = useState({});
  const [sameAddress, setSameAddress] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState(false);
  const [back, setBack] = useState(false);           // Back To My Details, from the upload step
  const [changed, setChangedState] = useState(false);
  const setChanged = (on) => { setChangedState(on); onChanged?.(on); };
  const [askAgain, setAskAgain] = useState([]);      // answered before the page loaded again, and never kept (lib/intakeDraft.js)
  const [dragging, setDragging] = useState('');
  const [over, setOver] = useState('');              // the question (or section) a dragged one would land on

  useEffect(() => {
    if (preview) return;
    (edit ? publicIntake.editPage(token) : fetchPublicIntake(token))
      .then(p => {
        setPage(p);
        const known = p.prefill || {};
        // Their own typing from before the phone dropped the page; an edit starts from what was sent.
        if (!edit && (p.state !== 'open' || p.detailsSaved)) dropIntake(token);
        const mine = edit ? null : keptIntake(token);
        setV({ first_name: p.firstName || '', last_name: p.lastName || '', phone: p.phone || '', ...known, ...(mine?.plain || {}),
          dob: known.dob ? formatDate(known.dob, '', undefined, 'MM/DD/YYYY') : '', answers: { ...(p.answers || {}), ...(mine?.answers || {}) } });
        setSameAddress(mine ? mine.sameAddress : !known.permanent_address || known.permanent_address === known.address);
        setAskAgain((mine?.again || []).filter(k => !(k === 'dob' ? known.dob : (p.savedPrivate || []).includes(k))));
        setChanged(false);
      })
      .catch(e => setError(e.message || 'This link is not valid - please contact HR.'));
  }, [token, preview, edit]);

  const required = useMemo(() => new Set((page?.fields || []).filter(f => f.required).map(f => f.key)), [page]);
  const keys = useMemo(() => new Set((page?.fields || []).map(f => f.key)), [page]);
  // The packet's own questions, with a note on the private ones.
  const docForm = useMemo(() => (page?.form || []).map(f => (f.type === 'heading' ? f : {
    ...f, saved: (page?.savedPrivate || []).includes(f.key), help: [f.help, f.sensitive ? 'Private - only the payroll team sees it.' : ''].filter(Boolean).join(' '),
  })), [page]);
  // A permanent address the documents print is required; "same as current" answers it.
  const toAnswer = [...[...keys].filter(k => required.has(k) && !(k === 'permanent_address' && sameAddress)), ...docForm.filter(f => f.type !== 'heading' && f.required && !f.saved).map(f => `a:${f.key}`)];
  const answered = toAnswer.filter(k => (k.startsWith('a:') ? String(v.answers?.[k.slice(2)] || '').trim() : String(v[k] || '').trim())).length;

  useEffect(() => {
    if (changed && !edit && !preview) keepIntake(token, v, sameAddress, docForm);
  }, [changed, edit, preview, token, v, sameAddress, docForm]);

  async function submit(e) {
    e.preventDefault();
    if (preview) return;
    setBusy(true); setProblem('');
    // The printed address is made from its parts by the server.
    const { address: _line, ...typed } = v;
    const values = { ...typed, same_address: sameAddress };
    try {
      const out = edit ? await publicIntake.editSave(token, values) : await submitPublicIntake(token, values);
      if (!edit) { dropIntake(token); setChanged(false); }
      // Submit And Continue (Pranshu, 11/04/2026): the hiring packet opens in the same flow - no second email.
      if (out?.signUrl) { window.location.assign(out.signUrl); return; }
      if (!edit && page.documents?.length) { setPage(await fetchPublicIntake(token)); setBack(false); window.scrollTo?.(0, 0); }
      else setDone(true);
    }
    catch (err) { setProblem(err.message || 'Could not send your details - please try again.'); }
    setBusy(false);
  }

  const shell = (children) => inPacket ? <div style={{ fontFamily: 'Inter,sans-serif', maxWidth: 760, margin: '0 auto', background: 'var(--card, #fff)', padding: '18px 16px 22px' }}>{children}</div> : (
    <div style={{ minHeight: preview ? 0 : '100dvh', background: 'var(--bg, #f3f4f6)', fontFamily: 'Inter,sans-serif', padding: '24px 16px 40px' }}>
      <div style={{ maxWidth: 640, margin: '0 auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <div style={{ width: 36, height: 36, borderRadius: 10, background: '#14532d', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 15 }}>
            {(page?.company || 'G').slice(0, 1)}
          </div>
          <div>
            <div style={{ fontWeight: 800, fontSize: 15, color: ink }}>{page?.company || 'Nexus'}</div>
            <div style={{ fontSize: 12, color: muted }}>Human Resources</div>
          </div>
        </div>
        <div style={{ background: 'var(--card, #fff)', border: '1px solid var(--line, #e5e7eb)', borderRadius: 16, padding: '22px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
          {children}
        </div>
      </div>
    </div>
  );
  const message = (Icon, color, title, text) => shell(
    <div style={{ textAlign: 'center', padding: '18px 4px' }}>
      <Icon size={34} style={{ color }} />
      <div style={{ fontSize: 18, fontWeight: 800, marginTop: 10, color: ink }}>{title}</div>
      <div style={{ fontSize: 14, color: muted, marginTop: 6, lineHeight: 1.6 }}>{text}</div>
    </div>,
  );

  if (error) return message(AlertTriangle, 'hsl(30,80%,48%)', edit ? 'Your Details Cannot Be Changed Here' : 'This Link Is Not Valid', error);
  if (!page) return shell(<LoadingState />);
  if (page.state === 'submitted' && page.signUrl) {
    // Back on this link before signing: carry on where they left off.
    return shell(
      <div style={{ textAlign: 'center', padding: '18px 4px' }}>
        <CheckCircle size={34} style={{ color: 'hsl(142,60%,35%)' }} />
        <div style={{ fontSize: 18, fontWeight: 800, marginTop: 10, color: ink }}>Your Details Are In</div>
        <div style={{ fontSize: 14, color: muted, marginTop: 6, lineHeight: 1.6 }}>Your hiring documents are filled in and waiting for your signature.</div>
        <a href={page.signUrl} style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginTop: 18, borderRadius: 12, padding: '12px 22px', background: '#14532d', color: '#fff', fontSize: 15, fontWeight: 700, textDecoration: 'none' }}>
          Continue To Sign <ArrowRight size={16} />
        </a>
      </div>,
    );
  }
  if (done || page.state === 'submitted') {
    return message(CheckCircle, 'hsl(142,60%,35%)', `Thank You${v.first_name ? `, ${v.first_name}` : ''}`,
      page.afterOffer
        ? `Your details are in. ${page.company || 'HR'} is giving your documents a final check - you will get an email to sign them shortly, no account or password needed.`
        : `Your details are with ${page.company || 'HR'}. You will receive your documents to sign in a separate email once HR has prepared them.`);
  }
  if (page.state === 'expired') return message(AlertTriangle, 'hsl(30,80%,48%)', 'This Link Has Expired', 'Please contact HR for a new one.');
  if (page.state !== 'open') return message(AlertTriangle, 'hsl(30,80%,48%)', 'This Link Is No Longer Active', 'Please contact HR.');

  if (page.detailsSaved && page.documents?.length && !back && !preview && !edit) {
    return shell(<HireUploads token={token} documents={page.documents}
      onBack={() => fetchPublicIntake(token).then(setPage).catch(() => {}).finally(() => setBack(true))}
      onDone={out => { if (out?.signUrl) window.location.assign(out.signUrl); else setDone(true); }} />);
  }

  const std = new Map((page.fields || []).map(f => [f.key, f]));
  const own = new Map(docForm.filter(f => f.key).map(f => [f.key, f]));
  const set = (patch) => { setChanged(true); setV(p => ({ ...p, ...patch })); };
  const label = (key) => std.get(key)?.label || own.get(key)?.label || key;

  const standardField = (key) => {
    const id = `f-${key}`;
    const need = required.has(key);
    if (key === 'permanent_address') {
      return (<>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: ink, margin: '14px 0 2px', cursor: 'pointer' }}>
          <input type="checkbox" checked={sameAddress} onChange={e => { setChanged(true); setSameAddress(e.target.checked); }} style={{ width: 18, height: 18, accentColor: '#15803d' }} />
          My permanent address is the same
        </label>
        {!sameAddress && (<>
          <label style={lbl} htmlFor={id}>{label(key)}{need ? '' : ' (optional)'}</label>
          <textarea id={id} rows={2} style={{ ...input, resize: 'vertical' }} value={v[key] || ''} required={need} autoComplete="off" onChange={e => set({ [key]: e.target.value })} />
        </>)}
      </>);
    }
    return (<>
      <label style={lbl} htmlFor={id}>{label(key)}{need ? '' : ' (optional)'}</label>
      {key === 'dob' ? (
        <UsDateInput id={id} birth className="" style={{ ...input, display: 'flex' }} ariaLabel={label(key)} value={v.dob || ''} required={need} max={localTodayISO()}
          onChange={dob => set({ dob })} />
      ) : key === 'gender' ? (
        <select id={id} style={input} value={v.gender || ''} required={need} autoComplete="sex" onChange={e => set({ gender: e.target.value })}>
          <option value="">Choose...</option>
          {GENDERS.map(g => <option key={g} value={g}>{g}</option>)}
        </select>
      ) : key.endsWith('phone') ? (
        // The one phone box (Neil, 12/29/2026); the code starts where they are.
        <PhoneField id={id} value={v[key] || ''} onChange={x => set({ [key]: x })} fieldStyle={phoneField} defaultCountry={HERE}
          ariaLabel={`${label(key)}${need ? '' : ' (optional)'}`} compact inputProps={{ required: need, autoComplete: AUTO[key] ? 'tel-national' : 'off' }} />
      ) : (
        <input id={id} style={input} value={v[key] || ''} required={need} type="text"
          autoComplete={AUTO[key] || 'off'} onChange={e => set({ [key]: e.target.value })} />
      )}
    </>);
  };
  const stillToType = askAgain.filter(k => (std.has(k) || own.has(k)) && !String((k === 'dob' ? v.dob : v.answers?.[k]) || '').trim());
  const layout = sectionsOf(page);
  const drop = (to) => (e) => {
    e.preventDefault(); e.stopPropagation();
    if (dragging) onArrange(moveQuestion(layout, dragging, to));
    setDragging(''); setOver('');
  };
  const hover = (id) => (e) => { if (dragging) { e.preventDefault(); e.stopPropagation(); if (over !== id) setOver(id); } };
  const question = (key) => {
    const body = std.has(key) ? standardField(key) : own.has(key) ? (
      <DetailsFormFields form={[own.get(key)]} values={v.answers} idPrefix="a" onChange={answers => set({ answers })}
        inputStyle={input} labelStyle={lbl} gridMin={0} phoneCountry={HERE} />
    ) : null;
    if (!body) return null;
    const wide = WIDE.includes(key) || own.get(key)?.type === 'longtext';
    const cell = wide ? { gridColumn: '1 / -1' } : { minWidth: 0 };
    if (!onArrange) return <div key={key} style={cell}>{body}</div>;
    const name = key === 'permanent_address' ? 'Permanent Address' : label(key);
    return (
      <div key={key} data-question={key} draggable onDragStart={e => { setDragging(key); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', key); }}
        onDragEnd={() => { setDragging(''); setOver(''); }} onDragOver={hover(key)} onDrop={drop({ onto: key })}
        style={{ ...cell, display: 'flex', alignItems: 'flex-end', gap: 4, cursor: 'grab', opacity: dragging === key ? 0.45 : 1,
          outline: over === key && dragging !== key ? '2px solid var(--dk-green-ink, #15803d)' : 'none', outlineOffset: 2, borderRadius: 6 }}>
        <GripVertical size={16} aria-hidden="true" style={{ color: muted, flexShrink: 0, marginBottom: 14 }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div inert style={{ pointerEvents: 'none' }}>{body}</div>
          {/* Selecting text in the choices is not dragging the question. */}
          {own.has(key) && answerType && <div draggable onDragStart={e => { e.preventDefault(); e.stopPropagation(); }} style={{ marginTop: 4, cursor: 'auto' }}>{answerType(key, { width: '100%' })}</div>}
        </div>
        <div style={{ display: 'flex', flexShrink: 0, marginBottom: 7 }}>
          <button type="button" style={moveBtn} aria-label={`Move ${name} up`} title="Move Up" onClick={() => onArrange(stepQuestion(layout, key, -1))}><ArrowUp size={14} /></button>
          <button type="button" style={moveBtn} aria-label={`Move ${name} down`} title="Move Down" onClick={() => onArrange(stepQuestion(layout, key, 1))}><ArrowDown size={14} /></button>
        </div>
      </div>
    );
  };

  return shell(
    <form onSubmit={submit} inert={!!preview && !onArrange}>
      <div style={{ fontSize: 18, fontWeight: 800, color: ink }}>{inPacket ? 'Employee Details' : edit ? 'Edit Your Details' : page.afterOffer ? 'Your Onboarding Details' : 'Complete Your Details'}</div>
      <div style={{ fontSize: 14, color: muted, marginTop: 6, lineHeight: 1.6 }}>
        {inPacket ? 'Check your answers and correct anything right here.' : edit ? 'Correct anything that is wrong. Saving makes your documents again, so anything you already typed or signed in them is cleared and you sign from the start. Documents you uploaded stay.' : page.afterOffer
          ? <>Welcome aboard{page.role ? <> as <b>{page.role}</b></> : null}! Answer once - every onboarding document fills itself in from what you enter here. {page.documents?.length ? 'You upload a few documents next, then sign.' : 'You sign them next.'}</>
          : <>HR uses these to prepare {DOCS_FOR[page.kind] || 'your hiring documents'}{page.role ? <> for <b>{page.role}</b></> : null}. You will sign {page.kind === 'promotion' ? 'it' : 'them'} in a separate email.</>}
        {page.expiresOn && !edit ? ` This link works through ${formatDate(page.expiresOn)}.` : ''}
      </div>
      {stillToType.length > 0 && !inPacket && !onArrange && (
        <div role="status" data-ask-again style={{ fontSize: 13, color: ink, marginTop: 10, lineHeight: 1.55 }}>
          Your answers are still here. For your privacy this page does not keep everything - please enter again: {stillToType.map(label).join(', ')}.
        </div>
      )}
      {toAnswer.length > 0 && !inPacket && !onArrange && (
        <div style={{ marginTop: 12 }}>
          <div style={{ height: 6, borderRadius: 3, background: 'var(--mist, #eef0f2)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${Math.round((answered / toAnswer.length) * 100)}%`, background: '#15803d', transition: 'width .2s' }} />
          </div>
          <div style={{ fontSize: 12, color: muted, marginTop: 4 }}>{answered} of {toAnswer.length} required answers</div>
        </div>
      )}

      {layout.map(({ title, keys: list }) => (
        <div key={title} {...(onArrange ? { onDragOver: hover(`s:${title}`), onDrop: drop({ title }) } : {})}>
          <div style={head}>{title}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(230px, 100%), 1fr))', gap: '0 14px', alignItems: 'start' }}>
            {list.map(question)}
          </div>
        </div>
      ))}

      {problem && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', background: 'hsla(30,80%,48%,0.1)', color: 'hsl(30,80%,40%)', borderRadius: 10, padding: '9px 12px', fontSize: 13, marginTop: 14 }}>
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} /><span>{problem}</span>
        </div>
      )}
      {inPacket && changed && (
        <div role="status" style={{ fontSize: 13, color: ink, marginTop: 18, lineHeight: 1.55 }}>
          Saving makes your documents again with these answers, so anything you already typed or signed below is cleared.
        </div>
      )}
      {(!inPacket || changed) && !onArrange && <button type="submit" disabled={busy}
        style={{ marginTop: inPacket ? 10 : 22, width: '100%', border: 'none', borderRadius: 12, padding: '13px 16px', background: '#14532d', color: '#fff', fontSize: 15, fontWeight: 700, cursor: busy ? 'default' : 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8, fontFamily: 'Inter,sans-serif', opacity: busy ? 0.7 : 1 }}>
        {busy ? <Spinner size={16} /> : page.afterOffer ? <ArrowRight size={16} /> : <Send size={16} />} {preview ? 'Preview Only - Nothing Is Sent' : inPacket ? 'Save My Details' : edit ? 'Save And Go Back To Signing' : page.afterOffer ? 'Submit And Continue' : 'Send To HR'}
      </button>}
      {edit && !inPacket && <div style={{ textAlign: 'center', marginTop: 12 }}><a href={`/sign/${encodeURIComponent(token)}`} style={{ fontSize: 13, fontWeight: 600, color: muted }}>Go Back Without Changing Anything</a></div>}
      {!inPacket && !onArrange && <div style={{ fontSize: 12, color: muted, textAlign: 'center', marginTop: 12, lineHeight: 1.5 }}>
        No account or password needed. This link is unique to you - please do not share it.
      </div>}
    </form>,
  );
}
