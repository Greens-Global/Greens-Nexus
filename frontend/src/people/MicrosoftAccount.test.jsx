import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

// A person's Microsoft 365 account: the one button that is right for them
// (Neil, 12/28/2026). Provision only creates, so it stands only where there is
// no account; an account made outside Nexus is linked, at a person's press,
// after the question says what the link sets in motion. Guests, leavers and
// linked people get no button.
const m = vi.hoisted(() => ({ getM365Account: vi.fn(), linkM365: vi.fn(), confirm: vi.fn(), alert: vi.fn() }));
vi.mock('../api', () => ({ api: m, default: m }));
vi.mock('../ui/dialog', () => ({ dialog: { confirm: m.confirm, alert: m.alert } }));

import MicrosoftAccountButton, { mayNeedAccount, linkQuestion, linkedWords, startLink } from './MicrosoftAccount';

const WES = { id: 'e1', firstName: 'Wes', workEmail: 'wes@greens.example', identityType: 'internal', status: 'active', m365Id: '' };
const FOUND = { state: 'found', email: 'wes@greens.example', reason: '', sync: { fromMicrosoft: ['phone'], toMicrosoft: ['job_title', 'department'] } };

beforeEach(() => { Object.values(m).forEach(f => f.mockReset()); });
afterEach(cleanup);

const draw = (e = WES, props = {}) => {
  const p = { onProvision: vi.fn(), onLinked: vi.fn(), toastOk: vi.fn(), toastErr: vi.fn(), canEdit: true, ...props };
  render(<MicrosoftAccountButton e={e} {...p} />);
  return p;
};

describe('who the button is for', () => {
  it('is staff who are here and not linked', () => {
    expect(mayNeedAccount(WES)).toBe(true);
    expect(mayNeedAccount({ ...WES, identityType: undefined })).toBe(true);
    for (const change of [{ identityType: 'guest' }, { identityType: 'external' }, { status: 'offboarded' }, { m365Id: 'G-1' }]) {
      expect(mayNeedAccount({ ...WES, ...change })).toBe(false);
    }
  });

  it('a guest, a linked person and a viewer who cannot edit get no button and Microsoft is not asked', async () => {
    draw({ ...WES, identityType: 'guest' });
    draw({ ...WES, m365Id: 'G-1' });
    draw(WES, { canEdit: false });
    await Promise.resolve();
    expect(screen.queryByRole('button')).toBeNull();
    expect(m.getM365Account).not.toHaveBeenCalled();
  });
});

describe('the button says what Microsoft holds', () => {
  it('shows nothing while it asks, then Provision when there is no account', async () => {
    let answer;
    m.getM365Account.mockReturnValue(new Promise(r => { answer = r; }));
    const p = draw();
    expect(screen.queryByRole('button')).toBeNull();
    answer({ state: 'none', email: WES.workEmail, reason: '' });
    fireEvent.click(await screen.findByRole('button', { name: 'Provision' }));
    expect(p.onProvision).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Link Microsoft Account' })).toBeNull();
  });

  it('offers the link, never Provision, when the account is already there', async () => {
    m.getM365Account.mockResolvedValue(FOUND);
    draw();
    expect(await screen.findByRole('button', { name: 'Link Microsoft Account' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Provision' })).toBeNull();
  });

  it('falls back to Provision when Microsoft cannot be asked - the server checks again there', async () => {
    m.getM365Account.mockRejectedValue(new Error('Microsoft 365 did not answer.'));
    draw();
    expect(await screen.findByRole('button', { name: 'Provision' })).toBeTruthy();
  });
});

describe('linking is a person\'s press', () => {
  it('asks first, saying what will move, and links only on yes', async () => {
    m.getM365Account.mockResolvedValue(FOUND);
    m.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    m.linkM365.mockResolvedValue({ ...WES, m365Id: 'G-9', m365Result: { pulled: ['phone'], pushed: ['jobTitle', 'department'], error: '', writesEnabled: true } });
    const p = draw();
    const btn = await screen.findByRole('button', { name: 'Link Microsoft Account' });
    fireEvent.click(btn);
    await waitFor(() => expect(m.confirm).toHaveBeenCalledTimes(1));
    const [words, opts] = m.confirm.mock.calls[0];
    expect(opts).toMatchObject({ title: 'Link Their Microsoft Account?', confirmText: 'Link Account' });
    expect(words).toContain('nothing new is created and no license changes');
    expect(words).toContain('Right away: Microsoft 365 fills in their mobile phone here, and Nexus sends their job title and department to Microsoft 365.');
    expect(m.linkM365).not.toHaveBeenCalled();           // Cancel links nothing
    await waitFor(() => expect(btn.disabled).toBe(false));
    fireEvent.click(btn);
    await waitFor(() => expect(m.linkM365).toHaveBeenCalledWith('e1', {}));
    await waitFor(() => expect(p.onLinked).toHaveBeenCalledWith(expect.objectContaining({ m365Id: 'G-9' })));
    expect(p.toastOk).toHaveBeenCalledWith('Linked to their Microsoft 365 account. Updated from Microsoft 365: mobile phone. Sent to Microsoft 365: job title and department.');
  });

  it('says why an account cannot be linked instead of trying', async () => {
    m.getM365Account.mockResolvedValue({ state: 'blocked', email: WES.workEmail, reason: 'That Microsoft 365 account is already linked to Dana Other.' });
    draw();
    fireEvent.click(await screen.findByRole('button', { name: 'Link Microsoft Account' }));
    await waitFor(() => expect(m.alert).toHaveBeenCalledWith('That Microsoft 365 account is already linked to Dana Other.', { title: 'This Account Cannot Be Linked' }));
    expect(m.confirm).not.toHaveBeenCalled();
    expect(m.linkM365).not.toHaveBeenCalled();
  });

  it('from Provision, links on the address typed when the record has none', async () => {
    m.getM365Account.mockResolvedValue({ ...FOUND, sync: { fromMicrosoft: [], toMicrosoft: [] } });
    m.confirm.mockResolvedValue(true);
    m.linkM365.mockResolvedValue({ id: 'e1', m365Result: {} });
    const done = await startLink({ ...WES, workEmail: '' }, { workEmail: 'wes@greens.example', onLinked: vi.fn(), toastOk: vi.fn(), toastErr: vi.fn() });
    expect(done).toBe(true);
    expect(m.getM365Account).toHaveBeenCalledWith('e1', 'wes@greens.example');
    expect(m.linkM365).toHaveBeenCalledWith('e1', { work_email: 'wes@greens.example' });
    expect(m.confirm.mock.calls[0][0]).toContain('Nothing differs today, so nothing moves right away.');
  });

  it('words a link whose first sync failed, and one made where Microsoft is not written to', () => {
    expect(linkedWords({ error: 'Graph 500' })).toBe('Linked. The first sync did not finish (Graph 500) - it is tried again within 15 minutes.');
    expect(linkedWords({ pulled: [], pushed: [], waiting: ['job_title'], writesEnabled: false }))
      .toBe('Linked to their Microsoft 365 account. This environment does not write to Microsoft 365 - production does.');
    expect(linkQuestion(WES, { email: 'w@x.com', sync: { fromMicrosoft: [], toMicrosoft: ['location'] } })).toContain('Right away: Nexus sends their office to Microsoft 365.');
  });
});

describe('the person page around it', () => {
  const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

  it('draws the Microsoft button, never a bare Provision, and offers the link from the Provision form', () => {
    const hr = src('people/PersonRecord.jsx') + src('people/ProvisionModal.jsx') + src('people/recordUi.jsx');
    expect(hr).toContain('<MicrosoftAccountButton e={e} canEdit={canEdit}');
    expect(hr).not.toContain('!e.m365Id && (\n            <button className="primary-btn is-midnight"');
    expect(hr).toContain("if (err?.status === 409) setTaken(");
    expect(hr).toContain('Link Their Microsoft Account');
  });

  it('Actions is the green button on the page (Neil, 12/28/2026)', () => {
    const hr = src('people/PersonRecord.jsx') + src('people/ProvisionModal.jsx') + src('people/recordUi.jsx');
    expect(hr).toContain('<ActionsMenu items={actions} />');
    expect(hr).not.toContain('quiet={page}');
    expect(hr).toContain('<button type="button" className="primary-btn" aria-haspopup="menu"');
  });

  it('the tabs are spaced by the room they have, and close up before they would stop fitting', () => {
    const css = src('style.css');
    expect(css).toContain('.pr-tab { padding-inline: clamp(7px, calc((100cqw - 690px) / 18), 14px); }');
    expect(css).toContain('.pr-tabs { container-type: inline-size; }');
    expect(css).toContain('.pr-tab:first-child { padding-left: 0; }');
  });
});
