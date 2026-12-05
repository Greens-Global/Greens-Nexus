// The desk's keys, on one sheet (Neil, 12/05/2026). "?" opens it from the
// list or an open ticket. ONE list: a new key is added here and where it is
// handled, never on a second cheat sheet.
import { Modal } from '../tasks/components';
import { NX } from '../tasks/theme';
import { FS } from '../lib/typeScale';

const TICKET_KEYS = [
  { title: 'In a List', keys: [
    [['↑', '↓'], 'Move through the tickets'],
    [['Enter'], 'Open the highlighted ticket'],
    [['R'], 'Open it and reply'],
    [['N'], 'Open it and write an internal note'],
    [['E'], 'Open it and resolve'],
    [['T'], 'Take it (a ticket nobody owns)'],
    [['A'], 'Assign it'],
    [['/'], 'Search tickets'],
    [['Esc'], 'Clear the highlight, or close the side pane'],
  ] },
  { title: 'In a Ticket', keys: [
    [['R'], 'Reply'],
    [['N'], 'Internal note'],
    [['E'], 'Resolve'],
    [['Ctrl', 'Enter'], 'Send - the ticket stays open'],
    [['Ctrl', 'Shift', 'Enter'], 'Send and wait for an answer'],
    [['['], 'Previous ticket'],
    [[']'], 'Next ticket'],
    [['Esc'], 'Close'],
  ] },
];

export default function TicketKeysSheet({ onClose }) {
  return (
    <Modal title="Keyboard Shortcuts" onClose={onClose} placement="center" width={560} minHeight={0}>
      <div className="tk-keys" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '4px 32px' }}>
        {TICKET_KEYS.map((g) => (
          <section key={g.title} aria-label={g.title}>
            <h3 style={{ margin: 0, padding: '6px 0 7px', fontSize: FS.title, fontWeight: 650, color: NX.ink, borderBottom: `1px solid ${NX.border}` }}>{g.title}</h3>
            {g.keys.map(([caps, words]) => (
              <div key={words} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '7px 0', borderBottom: `1px solid ${NX.border2}`, fontSize: FS.body, color: NX.dim }}>
                <span>{words}</span>
                <span style={{ whiteSpace: 'nowrap' }}>{caps.map((c) => <kbd key={c}>{c}</kbd>)}</span>
              </div>
            ))}
          </section>
        ))}
      </div>
    </Modal>
  );
}
