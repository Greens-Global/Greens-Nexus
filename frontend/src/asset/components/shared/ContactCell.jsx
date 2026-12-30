import { ChevronUp, ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { normLabel } from '../../lib/format.js';
import { findPeople, matchPerson, personByEmail, personLine } from '../../lib/managerPeople.js';
import { openContact } from '../../../lib/contactNav';
import { PhoneBox } from '../../../components/PhoneField';
import { telHref } from '../../../lib/phone';

const INPUT_STYLE = {
  width: '100%',
  padding: '6px 9px',
  fontSize: 13,
  border: '1px solid var(--border-color)',
  borderRadius: 7,
  background: 'var(--bg-secondary)',
  color: 'var(--text-primary)',
  marginTop: 6,
  boxSizing: 'border-box',
};

const ACTION_LINK_STYLE = {
  flex: 1,
  textAlign: 'center',
  padding: '7px 10px',
  borderRadius: 8,
  fontSize: 13,
  fontWeight: 600,
  textDecoration: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 5,
  border: '1px solid var(--border-color)',
};

const QUIET = { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.45 };
const LINK = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-blue))', cursor: 'pointer', textAlign: 'left' };

/** Contact name that expands into an editable popover with email/phone (mailto/tel quick actions).
 *  `contacts` is a map keyed by `normLabel(fieldLabel)` -> {email, phone}. Used by Project Team fields.
 *
 *  `people` (the Nexus People list) is passed for the asset's MANAGER field only (One Person, Neil,
 *  12/05/2026): the popover then says who this is in People, offers the one person of exactly this
 *  name for confirmation - nothing is linked until someone presses Confirm - and lets someone else be
 *  picked from People (`onSave(label, info, name)` then carries the new name too). */
export function ContactCell({ name, label, contacts, onSave, people = null }) {
  const current = (contacts && contacts[normLabel(label)]) || {};
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState(current.email || '');
  const [phone, setPhone] = useState(current.phone || '');
  const [find, setFind] = useState(null);          // null = the finder is closed
  const linked = people ? personByEmail(current.email, people) : null;
  const guess = people && !linked ? matchPerson(name, people) : null;
  const link = (person, withName) => {
    setEmail(person.email);
    setFind(null);
    onSave && onSave(label, { email: person.email, phone: phone.trim() }, withName ? person.name : undefined);
  };

  const handleSave = () => {
    onSave && onSave(label, { email: email.trim(), phone: phone.trim() });
    setOpen(false);
  };

  return (
    <div style={{ position: 'relative' }}>
      <button
        onClick={() => setOpen((o) => !o)}
        title="Contact details"
        style={{
          border: 'none',
          background: 'transparent',
          padding: 0,
          cursor: 'pointer',
          fontSize: 13,
          fontWeight: 600,
          color: 'hsl(var(--color-blue))',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          textAlign: 'left',
        }}
      >
        {name}
        {open ? <ChevronUp size={12} style={{ opacity: 0.65 }} /> : <ChevronDown size={12} style={{ opacity: 0.65 }} />}
      </button>

      {open && (
        <div
          style={{
            marginTop: 8,
            width: 280,
            maxWidth: '100%',
            padding: 13,
            border: '1px solid var(--border-color)',
            borderRadius: 11,
            background: 'var(--bg-card)',
            boxShadow: '0 8px 28px rgba(0,0,0,0.16)',
          }}
        >
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 1 }}>{name}</div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>
            {label}
          </div>

          {people && (
            <div data-manager-person="" style={{ marginTop: 9 }}>
              {linked ? (
                <div style={QUIET}>
                  In People: <button type="button" style={LINK} onClick={() => openContact(linked.email)}>{linked.name}</button>
                  {personLine(linked) ? ` - ${personLine(linked)}` : ''}
                </div>
              ) : guess ? (
                <div style={QUIET}>
                  {guess.name} is in People{personLine(guess) ? ` - ${personLine(guess)}` : ''}.{' '}
                  <button type="button" style={LINK} onClick={() => link(guess, false)}>Confirm It Is Them</button>
                </div>
              ) : (
                <div style={QUIET}>Not matched to anyone in People yet - reminders for this asset have nobody to go to.</div>
              )}
              {find === null ? (
                <button type="button" style={{ ...LINK, marginTop: 4 }} onClick={() => setFind('')}>{linked || guess ? 'Pick Someone Else From People' : 'Pick From People'}</button>
              ) : (
                <div>
                  <input autoFocus value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search People" aria-label="Search People" style={INPUT_STYLE} />
                  {findPeople(find, people).map((p) => (
                    <button key={p.email} type="button" onClick={() => link(p, true)}
                      style={{ ...LINK, display: 'block', width: '100%', padding: '6px 2px', borderBottom: '1px solid var(--border-color)', color: 'var(--text-primary)', fontWeight: 500 }}>
                      {p.name}{personLine(p) ? <span style={{ color: 'var(--text-secondary)', fontWeight: 400 }}> - {personLine(p)}</span> : null}
                    </button>
                  ))}
                  {find.trim().length >= 2 && findPeople(find, people).length === 0 && <div style={{ ...QUIET, marginTop: 5 }}>Nobody in People by that name.</div>}
                </div>
              )}
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginTop: 11 }}>
            <a
              href={email ? `mailto:${email}` : undefined}
              className="secondary-btn"
              style={{ ...ACTION_LINK_STYLE, opacity: email ? 1 : 0.4, pointerEvents: email ? 'auto' : 'none', color: 'hsl(var(--color-blue))' }}
            >
              ✉ Email
            </a>
            <a
              href={phone ? telHref(phone) : undefined}
              className="secondary-btn"
              style={{ ...ACTION_LINK_STYLE, opacity: phone ? 1 : 0.4, pointerEvents: phone ? 'auto' : 'none', color: 'hsl(var(--color-green))' }}
            >
              ✆ Call
            </a>
          </div>

          <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email address" style={INPUT_STYLE} />
          {/* A small popover in a table cell: the one self-formatting box (Neil, 12/29/2026). */}
          <PhoneBox value={phone} onChange={setPhone} placeholder="Phone number" ariaLabel="Phone number" className="" fieldStyle={INPUT_STYLE} />

          <div style={{ display: 'flex', gap: 8, marginTop: 11, justifyContent: 'flex-end' }}>
            <button className="secondary-btn" onClick={() => setOpen(false)} style={{ fontSize: 12, padding: '5px 13px' }}>
              Close
            </button>
            <button className="primary-btn" onClick={handleSave} style={{ fontSize: 12, padding: '5px 13px' }}>
              Save
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
