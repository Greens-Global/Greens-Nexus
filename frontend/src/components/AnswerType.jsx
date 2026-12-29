import { useState } from 'react';

// How one intake question is answered, and the choices of a dropdown or radio
// buttons (Pranshu, 12/27/2026) - one control for the packet editor's own
// fields, the fields its documents print, and the intake form preview. The
// keys are the server's (hr_packet_docs.FORM_TYPES).
const TYPES = [['text', 'Text And Number'], ['letters', 'Text Only'], ['number', 'Number'], ['date', 'Date'], ['choice', 'Dropdown'],
  ['radio', 'Radio Buttons'], ['yesno', 'Yes / No'], ['longtext', 'Long Text'], ['email', 'Email'], ['phone', 'Phone']];

const choicesIn = (text) => [...new Set(text.split('\n').map(x => x.trim()).filter(Boolean))];

export default function AnswerType({ name, type, options, onChange, selectStyle }) {
  const kind = type || 'text';
  const list = options || [];
  // What is typed stays as typed (a line just started is not a choice yet),
  // until the choices change somewhere else: a moved field, the other place this shows.
  const [typed, setText] = useState('');
  const text = choicesIn(typed).join('\n') === list.join('\n') ? typed : list.join('\n');
  return (<>
    <select className="form-input" aria-label={`${name}: Answer Type`} value={kind} style={{ fontSize: 13, ...selectStyle }}
      onChange={e => onChange({ type: e.target.value, options: list })}>
      {TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
    </select>
    {(kind === 'choice' || kind === 'radio') && (
      <div style={{ flex: '1 1 100%', marginTop: 6 }}>
        <textarea className="form-input" aria-label={`${name}: Choices`} rows={Math.min(8, Math.max(3, text.split('\n').length))} value={text}
          placeholder={'Savings\nCurrent'} style={{ width: '100%', boxSizing: 'border-box', fontSize: 13, resize: 'vertical' }}
          onChange={e => { setText(e.target.value); onChange({ type: kind, options: choicesIn(e.target.value) }); }} />
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>One choice per line{list.length < 2 ? ' - add at least two.' : '.'}</div>
      </div>
    )}
  </>);
}
