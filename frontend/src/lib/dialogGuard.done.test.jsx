// Done, Close and the X ask before typed work is lost (Neil, 12/22/2026: "The
// goal window in performance if we click done without save it doesn't ask us if
// we want to discard or keep editing"). And they ask ONLY then: a popup whose
// work is saved, undone or was never work closes without a word.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import DialogGuard from '../components/DialogGuard';
import { Modal, PersonSelect } from '../tasks/components';
import { hasDirtyDialog, installDialogGuard, subscribe } from './dialogGuard';
import { noteWrite } from './dialogEdits';

installDialogGuard();
afterEach(() => { const off = subscribe((p) => p?.resolve(false)); off(); cleanup(); document.body.innerHTML = ''; });

const press = (el) => { fireEvent.mouseDown(el); fireEvent.click(el); };
const type = (el, value) => { act(() => el.focus()); fireEvent.input(el, { target: { value } }); };
const question = () => screen.queryByText('Discard Unsaved Changes?');

function Popup({ onClose, children, ...rest }) {
  return (
    <><DialogGuard />
      <Modal title="Goal" onClose={onClose} footer={<button type="button" onClick={onClose}>Done</button>} {...rest}>
        {children || <textarea aria-label="Note" defaultValue="" />}
      </Modal></>
  );
}

describe('Done with typed work', () => {
  it('asks; Keep Editing stays with the words, Discard closes', async () => {
    const onClose = vi.fn();
    render(<Popup onClose={onClose} />);
    type(screen.getByLabelText('Note'), 'Halfway there');
    press(screen.getByRole('button', { name: 'Done' }));
    expect(question()).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    press(screen.getByRole('button', { name: 'Keep Editing' }));
    await waitFor(() => expect(question()).toBeNull());
    expect(screen.getByLabelText('Note').value).toBe('Halfway there');
    press(screen.getByRole('button', { name: 'Done' }));
    press(screen.getByRole('button', { name: 'Discard Changes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(question()).toBeNull();
  });

  it('the X asks the same', async () => {
    const onClose = vi.fn();
    render(<Popup onClose={onClose} />);
    type(screen.getByLabelText('Note'), 'Halfway there');
    press(screen.getByRole('button', { name: 'Close' }));
    expect(question()).toBeInTheDocument();
    press(screen.getByRole('button', { name: 'Discard Changes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('Cancel is not asked about: it says what it does', () => {
    const onClose = vi.fn();
    render(<Popup onClose={onClose} footer={<button type="button" onClick={onClose}>Cancel</button>} />);
    type(screen.getByLabelText('Note'), 'Halfway there');
    press(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('work only the screen knows of (isDirty) asks on Done too', () => {
    render(<Popup onClose={() => {}} isDirty><p>A KPI was picked</p></Popup>);
    press(screen.getByRole('button', { name: 'Done' }));
    expect(question()).toBeInTheDocument();
  });

  it('a person picked from the shared picker is a change', async () => {
    function Pick() { const [v, setV] = useState(''); return <PersonSelect value={v} onChange={setV} people={[{ email: 'a@x.com', name: 'Ana Test' }]} ariaLabel="Owner" />; }
    render(<Popup onClose={() => {}}><Pick /></Popup>);
    press(screen.getByRole('button', { name: /Owner/ }));
    fireEvent.click((await screen.findAllByText('Ana Test'))[0]);
    press(screen.getByRole('button', { name: 'Done' }));
    expect(question()).toBeInTheDocument();
  });
});

describe('nothing to lose, nothing asked', () => {
  const closes = (ui) => { const onClose = vi.fn(); render(<Popup onClose={onClose}>{ui}</Popup>); return () => { press(screen.getByRole('button', { name: 'Done' })); expect(question()).toBeNull(); expect(onClose).toHaveBeenCalledTimes(1); }; };

  it('an untouched popup', () => { closes()(); });

  it('typed, then taken back out', () => {
    const done = closes();
    type(screen.getByLabelText('Note'), 'x');
    expect(hasDirtyDialog()).toBe(true);
    type(screen.getByLabelText('Note'), '');
    done();
  });

  it('saved: the write carried what was typed', () => {
    const done = closes();
    type(screen.getByLabelText('Note'), 'Halfway there');
    noteWrite('/performance/goals/g1/checkins', JSON.stringify({ value: 40, note: 'Halfway there' }))();
    done();
  });

  it('saved by its own Save, whatever the server was sent', () => {
    const done = closes(<><input aria-label="Amount" /><button type="button">Save Update</button></>);
    type(screen.getByLabelText('Amount'), '12.5');
    press(screen.getByRole('button', { name: 'Save Update' }));
    noteWrite('/x', JSON.stringify({ cents: 'converted' }))();
    done();
  });

  // 12/30/2026: a loan's rate saved with Enter; the box is told "change" once more
  // as it goes, and the sheet asked about a rate that was saved.
  it('saved on Enter, then told "change" again with the same words', () => {
    const close = closes();
    const box = screen.getByLabelText('Note');
    type(box, 'Halfway there');
    const landed = noteWrite('/goals/1', JSON.stringify({ note: 'Halfway there' }));
    fireEvent.change(box);
    box.dispatchEvent(new Event('change', { bubbles: true }));
    landed();
    close();
  });
  it('a box that saves as it loses the focus: its words are already on their way', () => {
    let landed;
    const done = closes(<input aria-label="Title" onBlur={(e) => { landed = noteWrite('/x', JSON.stringify({ title: e.target.value })); }} />);
    type(screen.getByLabelText('Title'), 'New title');
    act(() => screen.getByLabelText('Title').blur());
    done();
    landed.failed();
    expect(hasDirtyDialog()).toBe(true);   // and owed again when the server refused it
  });

  it('a search box is a way of looking', () => {
    const done = closes(<input type="search" aria-label="Find" />);
    type(screen.getByLabelText('Find'), 'gate');
    done();
  });

  it('a row changed in place and canceled', async () => {
    function Row() { const [on, setOn] = useState(true); return on ? <><input aria-label="Row" defaultValue="a" /><button type="button" onClick={() => setOn(false)}>Cancel</button></> : <p>a</p>; }
    const done = closes(<Row />);
    type(screen.getByLabelText('Row'), 'abc');
    press(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(hasDirtyDialog()).toBe(false));
    done();
  });

  it('a Done that says it loses nothing (a picker, a finished step)', () => {
    const onClose = vi.fn();
    render(<Popup onClose={onClose} footer={<button type="button" data-nx-keeps="" onClick={onClose}>Done</button>} />);
    type(screen.getByLabelText('Note'), 'Halfway there');
    press(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('still unsaved', () => {
  it.each([
    ['another field of the popup was saved', '/x', { on: true }],
    ['the words only went out to be looked up', '/kb/search', { q: 'Halfway there' }],
  ])('%s', (_, path, body) => {
    render(<Popup onClose={() => {}} />);
    type(screen.getByLabelText('Note'), 'Halfway there');
    noteWrite(path, JSON.stringify(body))();
    expect(hasDirtyDialog()).toBe(true);
  });

  it('more was typed while the save was on its way', () => {
    render(<Popup onClose={() => {}} />);
    type(screen.getByLabelText('Note'), 'Halfway');
    const landed = noteWrite('/x', JSON.stringify({ note: 'Halfway' }));
    type(screen.getByLabelText('Note'), 'Halfway there');
    landed();
    expect(hasDirtyDialog()).toBe(true);
  });

  it('the save was refused', () => {
    render(<Popup onClose={() => {}} />);
    type(screen.getByLabelText('Note'), 'Halfway there');
    noteWrite('/x', JSON.stringify({ note: 'Halfway there' })).failed();
    expect(hasDirtyDialog()).toBe(true);
  });

  it('a chip box that emptied itself holds its chip until a save', () => {
    function Chips() { const [v, setV] = useState(''); return <input aria-label="Tag" value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') setV(''); }} />; }
    render(<Popup onClose={() => {}}><Chips /></Popup>);
    const box = screen.getByLabelText('Tag');
    act(() => box.focus());
    fireEvent.change(box, { target: { value: 'gate' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('');
    expect(hasDirtyDialog()).toBe(true);
  });
});

describe('the "Save your changes?" card', () => {
  it('offers Save only where the screen can save', () => {
    const onSave = vi.fn();
    const { unmount } = render(<Popup onClose={() => {}} isDirty />);
    press(screen.getByRole('button', { name: 'Close' }));
    expect(question()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull();
    unmount();
    render(<Popup onClose={() => {}} isDirty onSave={onSave} />);
    press(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});

it('a popup that closes on the press itself asks before it goes', async () => {
  const onClose = vi.fn();
  render(<><DialogGuard /><div data-testid="bd" className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><input aria-label="Name" /></div></>);
  type(screen.getByLabelText('Name'), 'Ana');
  press(screen.getByTestId('bd'));
  expect(onClose).not.toHaveBeenCalled();
  press(screen.getByRole('button', { name: 'Discard Changes' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});
