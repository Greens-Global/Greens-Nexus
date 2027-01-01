// New Task on a phone (01/01/2027): turning it on its side makes it wider than
// the phone breakpoint, and the form was swapped for an empty one. What is
// typed, scanned or recorded stays.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

const store = { createTask: vi.fn(), updateTask: vi.fn(), tasks: [], taskById: {}, projects: [], teams: [], myEmail: 'me@x.com', customFields: [], statusMeta: { not_started: { label: 'Not Started' } }, statusOrder: ['not_started'] };
vi.mock('./TasksContext', () => ({ useTasks: () => store }));
const scan = vi.hoisted(() => ({ done: null }));
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, k) => (k === 'ocrImage' ? () => new Promise((r) => { scan.done = r; }) : () => Promise.resolve([])) }) }));
vi.mock('./frequentPeople', async (orig) => ({ ...(await orig()), useFrequentCollaborators: () => [] }));
vi.mock('./SayIt', () => ({ default: () => null }));
vi.mock('./RichDescription', () => ({ default: () => <div />, isEmptyDoc: () => true, isBlankDoc: () => true }));
vi.mock('../components/VoiceNoteButton', () => ({ default: ({ onRecordingChange }) => <button type="button" onClick={() => onRecordingChange(true)}>Record</button> }));

import TaskCreate from './TaskCreate';

let phone; const listeners = new Set();
beforeEach(() => {
  phone = true; listeners.clear();
  window.matchMedia = globalThis.matchMedia = (q) => ({
    get matches() { return /max-width: 640/.test(q) && phone; }, media: q,
    addEventListener: (_e, f) => { if (/max-width: 640/.test(q)) listeners.add(f); }, removeEventListener: (_e, f) => listeners.delete(f),
  });
});
const turn = (upright) => act(async () => { phone = upright; [...listeners].forEach((f) => f({ matches: upright })); });
const NONE = {};
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('turning the phone', () => {
  it('keeps the name and the note, both ways', async () => {
    render(<TaskCreate defaults={NONE} onClose={() => {}} />);
    type('Task name', 'Call the roofer'); type('Note', 'The north side');
    await turn(false);
    expect(screen.getByLabelText('Task name').value).toBe('Call the roofer');
    await turn(true);
    expect(screen.getByLabelText('Note').value).toBe('The north side');
  });

  it('keeps Full Details as it is', async () => {
    render(<TaskCreate defaults={NONE} onClose={() => {}} />);
    type('Task name', 'Call the roofer');
    fireEvent.click(screen.getByLabelText('Full Details'));
    type('Title', 'Call the roofer on Monday');
    fireEvent.click(screen.getByText('Subtasks, Labels and Files'));
    const box = screen.getByPlaceholderText('Add a subtask');
    await turn(false);
    expect(screen.getByLabelText('Title').value).toBe('Call the roofer on Monday');
    expect(screen.getByPlaceholderText('Add a subtask')).toBe(box);   // the same form, not one built again
  });
});

it('Scan Text in Full Details adds to what is typed while it reads', async () => {
  render(<TaskCreate defaults={NONE} onClose={() => {}} />);
  fireEvent.click(screen.getByLabelText('Full Details'));
  const scanInput = [...document.querySelectorAll('input[type="file"][capture]')][1];
  await act(async () => { fireEvent.change(scanInput, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } }); });
  type('Title', 'Serial number');
  await act(async () => { scan.done({ text: 'AB 1234' }); });
  expect(screen.getByLabelText('Title').value).toBe('Serial number AB 1234');
});

describe('while a voice note records', () => {
  it('the chips wait for Stop - a picker would take the recorder away', () => {
    render(<TaskCreate defaults={NONE} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Record'));
    for (const chip of [/^Due Date/, /^Assignee/, /^Project/, /^Priority/]) expect(screen.getByRole('button', { name: chip })).toBeDisabled();
  });

  it('so does folding the files away in Full Details', () => {
    render(<TaskCreate defaults={NONE} onClose={() => {}} />);
    fireEvent.click(screen.getByLabelText('Full Details'));
    const head = () => screen.getByRole('button', { name: /Subtasks, Labels and Files/ });
    fireEvent.click(head());
    fireEvent.click(screen.getByText('Record'));
    expect(head()).toBeDisabled();
    expect(screen.getByRole('button', { name: /^People/ })).toBeEnabled();
  });
});
