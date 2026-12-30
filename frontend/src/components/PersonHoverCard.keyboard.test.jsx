import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// The hover card (People review, 12/29/2026): a lookup that failed for any
// reason but "no such person" is asked again; Email opens Outlook in a new
// tab; and the card's actions are reachable from the keyboard by everyone.

const personCard = vi.fn();
vi.mock('../api', () => ({ api: { personCard: (q) => personCard(q) } }));
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ can: () => false, myGrantedModules: new Map(), myEmail: 'me@x.com' }),   // cannot open People
}));

const PersonHover = (await import('./PersonHoverCard')).default;

const CARD = (email, name) => ({ name, jobTitle: 'Controller', department: 'Accounting', photoUrl: '', workEmail: email, tier: '' });
const fail = (status) => Object.assign(new Error('nope'), status ? { status } : {});
const mount = (email, name) => {
  render(<><PersonHover email={email} name={name}><span data-testid="av">av</span></PersonHover><button type="button">Elsewhere</button></>);
  return screen.getByTestId('av').parentElement;
};
const wait = (ms) => act(() => new Promise((r) => setTimeout(r, ms)));

afterEach(() => { cleanup(); personCard.mockReset(); });

describe('PersonHoverCard - lookups', () => {
  it('asks again after a lookup that failed, instead of keeping a bare name for the session', async () => {
    personCard.mockRejectedValueOnce(fail(503)).mockResolvedValueOnce(CARD('flo@x.com', 'Flo Fail'));
    const anchor = mount('flo@x.com', 'Flo Fail');
    act(() => anchor.focus());
    expect(await screen.findByText('Flo Fail', {}, { timeout: 2000 })).toBeTruthy();   // the name alone: the lookup failed
    expect(screen.queryByText('Controller')).toBeNull();
    act(() => screen.getByText('Elsewhere').focus());
    await waitFor(() => expect(screen.queryByText('Flo Fail')).toBeNull());
    act(() => anchor.focus());
    expect(await screen.findByText('Controller', {}, { timeout: 2000 })).toBeTruthy();  // the next look got the card
    expect(personCard).toHaveBeenCalledTimes(2);
  });

  it('a failure with no answer at all (the network) is asked again too', async () => {
    personCard.mockRejectedValueOnce(fail()).mockResolvedValueOnce(CARD('net@x.com', 'Ned Net'));
    const anchor = mount('net@x.com', 'Ned Net');
    act(() => anchor.focus());
    await screen.findByText('Ned Net', {}, { timeout: 2000 });
    act(() => screen.getByText('Elsewhere').focus());
    await waitFor(() => expect(screen.queryByText('Ned Net')).toBeNull());
    act(() => anchor.focus());
    expect(await screen.findByText('Controller', {}, { timeout: 2000 })).toBeTruthy();
  });

  it('"no such person" (404) is remembered: one request, however often they are hovered', async () => {
    personCard.mockRejectedValue(fail(404));
    const anchor = mount('guest@outside.com', 'Gus Guest');
    act(() => anchor.focus());
    await screen.findByText('Gus Guest', {}, { timeout: 2000 });
    act(() => screen.getByText('Elsewhere').focus());
    await waitFor(() => expect(screen.queryByText('Gus Guest')).toBeNull());
    act(() => anchor.focus());
    await screen.findByText('Gus Guest', {}, { timeout: 2000 });
    expect(personCard).toHaveBeenCalledTimes(1);
  });
});

describe('PersonHoverCard - Email and the keyboard', () => {
  const open = async () => {
    personCard.mockResolvedValue(CARD('bo@x.com', 'Bo Boss'));
    const anchor = mount('bo@x.com', 'Bo Boss');
    act(() => anchor.focus());
    await screen.findByText('Controller', {}, { timeout: 2000 });
    return anchor;
  };

  it('Email opens Outlook on the web in a new tab, never a mailto: in this one', async () => {
    await open();
    const email = screen.getByText('Email').closest('a');
    expect(email.getAttribute('href')).toBe('https://outlook.office.com/mail/deeplink/compose?to=bo%40x.com');
    expect(email.getAttribute('target')).toBe('_blank');
    expect(email.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('the avatar is a tab stop for someone who cannot open People, and Tab steps into the card', async () => {
    const anchor = await open();
    expect(anchor.getAttribute('tabindex')).toBe('0');
    expect(anchor.getAttribute('role')).toBeNull();                 // nothing to press: it is not a button for them
    const email = screen.getByText('Email').closest('a');
    fireEvent.keyDown(anchor, { key: 'Tab' });
    expect(document.activeElement).toBe(email);
    await wait(300);                                                // past the close delay: focus is in the card, so it stays
    expect(screen.getByText('Controller')).toBeTruthy();
    // Back out the way it came in.
    fireEvent.keyDown(email, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(anchor);
    await wait(300);
    expect(screen.getByText('Controller')).toBeTruthy();
  });

  it('Tab past the last action goes on from the avatar, and the card closes once focus has left both', async () => {
    const anchor = await open();
    fireEvent.keyDown(anchor, { key: 'Tab' });
    const call = screen.getByRole('link', { name: 'Call Bo Boss on Teams' });   // the last action for someone without People
    act(() => call.focus());
    fireEvent.keyDown(call, { key: 'Tab' });
    expect(document.activeElement).toBe(anchor);                    // the browser's own Tab moves on from here
    act(() => screen.getByText('Elsewhere').focus());
    await waitFor(() => expect(screen.queryByText('Controller')).toBeNull());
  });

  it('Escape inside the card closes it and hands focus back to the avatar without opening it again', async () => {
    const anchor = await open();
    fireEvent.keyDown(anchor, { key: 'Tab' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.activeElement).toBe(anchor);
    await wait(500);
    expect(screen.queryByText('Controller')).toBeNull();
  });

  it('a key pressed in the card does not reach the row behind it', async () => {
    personCard.mockResolvedValue(CARD('bo@x.com', 'Bo Boss'));
    const onRowKey = vi.fn();
    render(<div onKeyDown={onRowKey}><PersonHover email="bo@x.com" name="Bo Boss"><span data-testid="av">av</span></PersonHover></div>);
    act(() => screen.getByTestId('av').parentElement.focus());
    await screen.findByText('Controller', {}, { timeout: 2000 });
    fireEvent.keyDown(screen.getByText('Email').closest('a'), { key: 'Enter' });
    expect(onRowKey).not.toHaveBeenCalled();
  });

  it('a press that leaves focus on the avatar opens nothing for someone who cannot open People', async () => {
    personCard.mockResolvedValue(CARD('zed@x.com', 'Zed Zee'));
    const anchor = mount('zed@x.com', 'Zed Zee');
    fireEvent.focus(anchor);                                        // a focus event with no keyboard behind it
    await wait(500);
    expect(screen.queryByText('Controller')).toBeNull();
    expect(personCard).not.toHaveBeenCalled();
  });
});
