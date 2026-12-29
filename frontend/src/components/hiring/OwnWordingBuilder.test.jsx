import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Edit For <name> in the full Documents editor (Neil, 12/18/2026). The editor
// itself is the Documents one (its own tests); here: the offer hears ONCE, on
// Save For <Name>; the X asks when changes are not saved; a wording the offer
// refuses is said in the editor with a way out.
const getOwnWording = vi.fn(() => Promise.resolve({ title: 'Offer Letter', content: { pages: [{ id: 'p1', json: { type: 'doc' } }] }, reworded: false }));
const saveOwnWording = vi.fn(() => Promise.resolve({ documents: [] }));
const getAddedWording = vi.fn(() => Promise.resolve({ title: 'Addendum', content: { pages: [] }, reworded: false }));
const saveAddedWording = vi.fn(() => Promise.resolve({ documents: [] }));
vi.mock('../../api', () => ({ api: { getOwnWording: (...a) => getOwnWording(...a), saveOwnWording: (...a) => saveOwnWording(...a),
  getAddedWording: (...a) => getAddedWording(...a), saveAddedWording: (...a) => saveAddedWording(...a) } }));
let typedContent;
// The editor, reduced to what this screen gives it: where it loads and saves, and Close.
vi.mock('../DocumentBuilder', () => ({ default: ({ kind, kindApi, docId, onClose }) => (
  <div data-kind={kind}>
    <button onClick={() => kindApi.get(docId)}>load</button>
    <button onClick={() => kindApi.update(docId, { content: { pages: ['as opened'] } })}>opening report</button>
    <button onClick={() => kindApi.update(docId, { content: typedContent })}>autosave</button>
    <button onClick={() => kindApi.update(docId, { name: 'x' })}>rename</button>
    <button onClick={kindApi.save}>{kindApi.saveLabel}</button>
    <button onClick={onClose}>close</button>
  </div>) }));
const { default: OwnWordingBuilder } = await import('./OwnWordingBuilder');

const doc = { documentId: 'd1', templateName: 'Offer Letter', title: 'Offer Letter - Jane Doe' };
const mount = (p = {}) => {
  const props = { eventId: 'ev1', doc, firstName: 'Jane', onSaved: vi.fn(), onClose: vi.fn(), toastOk: vi.fn(), toastErr: vi.fn(), ...p };
  render(<OwnWordingBuilder {...props} />);
  return props;
};

describe('OwnWordingBuilder', () => {
  beforeEach(() => { typedContent = { pages: ['typed'] }; });
  beforeEach(() => { getOwnWording.mockClear(); saveOwnWording.mockClear(); saveOwnWording.mockImplementation(() => Promise.resolve({ documents: [] })); });

  it('opens the offer\'s own copy in the Documents editor; nothing changed closes with nothing saved', async () => {
    const p = mount();
    expect(screen.getByRole('dialog', { name: 'Edit for Jane' }).querySelector('[data-kind="wording"]')).toBeTruthy();
    fireEvent.click(screen.getByText('load'));
    expect(getOwnWording).toHaveBeenCalledWith('ev1', 'd1');
    fireEvent.click(screen.getByText('rename'));          // not a wording: never sent anywhere
    fireEvent.click(screen.getByText('opening report'));  // the editor's own first autosave, nothing typed
    fireEvent.click(screen.getByText('close'));
    expect(saveOwnWording).not.toHaveBeenCalled();
    expect(p.onClose).toHaveBeenCalled();
  });

  it('Save For Jane, at the top, keeps it - once, however often the editor autosaved', async () => {
    const p = mount();
    fireEvent.click(screen.getByText('opening report'));
    fireEvent.click(screen.getByText('autosave'));
    fireEvent.click(screen.getByText('autosave'));
    expect(saveOwnWording).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Save For Jane'));
    await waitFor(() => expect(p.onSaved).toHaveBeenCalledWith({ documents: [] }));
    expect(saveOwnWording).toHaveBeenCalledTimes(1);
    expect(saveOwnWording).toHaveBeenCalledWith('ev1', 'd1', { pages: ['typed'] });
    expect(p.toastOk).toHaveBeenCalledWith('Saved - changed for Jane only.');
  });

  it('the X with changes not saved asks: save them, or close without saving', async () => {
    const p = mount();
    fireEvent.click(screen.getByText('opening report'));
    fireEvent.click(screen.getByText('autosave'));
    fireEvent.click(screen.getByText('close'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Your changes for Jane are not saved yet.');
    expect(p.onClose).not.toHaveBeenCalled();
    expect(saveOwnWording).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Close Without Saving'));
    expect(p.onClose).toHaveBeenCalled();
    expect(saveOwnWording).not.toHaveBeenCalled();
  });

  it('a wording the offer refuses is said in the editor, which stays open, with a way out', async () => {
    saveOwnWording.mockImplementation(() => Promise.reject(new Error('Keep the signature spot as it is.')));
    const p = mount();
    fireEvent.click(screen.getByText('opening report'));
    fireEvent.click(screen.getByText('autosave'));
    fireEvent.click(screen.getByText('Save For Jane'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Not saved - Keep the signature spot as it is.');
    expect(p.onSaved).not.toHaveBeenCalled();
    expect(p.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Close Without Saving'));
    expect(p.onClose).toHaveBeenCalled();
  });

  it('typed before the editor ever reported: it still counts as a change, and undone back to how it opened does not', async () => {
    const p = mount();
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Edit for Jane' }), { key: 'a' });
    fireEvent.click(screen.getByText('autosave'));         // the first report already holds the typing
    fireEvent.click(screen.getByText('close'));
    expect((await screen.findByRole('alert')).textContent).toContain('not saved yet');
    expect(p.onClose).not.toHaveBeenCalled();
  });

  it('a change undone back to how it opened is no change', async () => {
    const p = mount();
    fireEvent.click(screen.getByText('opening report'));
    fireEvent.click(screen.getByText('autosave'));
    fireEvent.click(screen.getByText('opening report'));   // Ctrl+Z: the document as it opened again
    fireEvent.click(screen.getByText('close'));
    expect(p.onClose).toHaveBeenCalled();
    expect(saveOwnWording).not.toHaveBeenCalled();
  });

  it('a document added for this hire is read and kept through its own route, by its template', async () => {
    const p = mount({ doc: { documentId: 't-add', templateName: 'Accommodation Addendum', title: 'Accommodation Addendum', added: true } });
    fireEvent.click(screen.getByText('load'));
    expect(getAddedWording).toHaveBeenCalledWith('ev1', 't-add');
    fireEvent.click(screen.getByText('opening report'));
    fireEvent.click(screen.getByText('autosave'));
    fireEvent.click(screen.getByText('Save For Jane'));
    await waitFor(() => expect(p.onSaved).toHaveBeenCalled());
    expect(saveAddedWording).toHaveBeenCalledWith('ev1', 't-add', { pages: ['typed'] });
    expect(saveOwnWording).not.toHaveBeenCalled();
  });
// Edit Letter (12/29/2026): the same editor on the letter itself.
  const page = (...content) => ({ pages: [{ id: 'p', json: { type: 'doc', content: [{ type: 'paragraph', content }] } }] });
  const PAY = { type: 'mergeField', attrs: { token: 'salary' } };
  const openLetter = async () => {
    const read = vi.fn(() => Promise.resolve({ name: 'Raise Letter', content: page({ type: 'text', text: 'New pay ' }, PAY), version: 3, parts: [{ label: 'pay', tokens: ['salary'] }] }));
    const write = vi.fn(() => Promise.resolve({ version: 4 }));
    const p = mount({ letter: { read, write } });
    fireEvent.click(screen.getByText('load'));
    await waitFor(() => expect(read).toHaveBeenCalled());
    await Promise.resolve();
    fireEvent.click(screen.getByText('opening report'));
    return { p, write };
  };

  it('Edit Letter says at once when the pay was taken out, and never saves it that way', async () => {
    const { write } = await openLetter();
    fireEvent.click(screen.getByText('autosave'));                 // "typed": no pay in it
    expect((await screen.findByRole('alert')).textContent).toContain('The pay was taken out.');
    fireEvent.click(screen.getByText('Save Letter'));
    expect(write).not.toHaveBeenCalled();
  });

  it('Edit Letter asks once about an amount typed by hand, then saves it', async () => {
    const { p, write } = await openLetter();
    typedContent = page({ type: 'text', text: 'New pay ' }, PAY, { type: 'text', text: ' and a $500 bonus.' });
    fireEvent.click(screen.getByText('autosave'));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByText('Save Letter'));
    expect((await screen.findByRole('alert')).textContent).toContain('You typed "$500". It prints exactly as typed for everyone and does not change the profile.');
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Save Anyway'));
    await waitFor(() => expect(p.onSaved).toHaveBeenCalled());
    expect(write).toHaveBeenCalledTimes(1);
  });
});
