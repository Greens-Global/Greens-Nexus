import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Neil, 12/08/2026: "built properly, but not yet set up" - one list of what
// hiring still needs, each line opening the place to fix it.

const ctl = { items: [], fail: false };
vi.mock('../../api', () => ({
  api: { hiringSetupCheck: () => (ctl.fail ? Promise.reject(new Error('API error 500')) : Promise.resolve({ items: ctl.items })) },
}));
const { default: HiringSetupCheck } = await import('./HiringSetupCheck');

describe('Hiring Setup', () => {
  it('says what is missing in words and opens the place to fix it', async () => {
    ctl.items = [
      { kind: 'department_head', companyId: 'e1', companyName: 'Greens', department: 'Operations', roles: ['Assistant Site Manager'] },
      { kind: 'offer_letter', companyId: 'e2', companyName: 'Oversite' },
      { kind: 'questionnaire', companyId: 'e1', companyName: 'Greens', roles: ['Site Manager'] },
    ];
    const seen = vi.fn();
    window.addEventListener('nexus:navigate', seen);
    render(<HiringSetupCheck />);
    expect(await screen.findByText('3 things to set up before hiring runs by itself.')).toBeTruthy();
    expect(screen.getByText(/Operations at Greens has no department head, so HR makes the final call on its hires \(Assistant Site Manager\)/)).toBeTruthy();
    fireEvent.click(screen.getByText('Set a Head'));
    fireEvent.click(screen.getByText('Set Up Offer Letter'));
    fireEvent.click(screen.getByText('Open Questionnaires'));
    expect(seen.mock.calls.map(c => c[0].detail.sub)).toEqual(['companies:company-profile@e1', 'hiring:hiring-documents@e2', 'hiring:interview-questionnaires']);
    window.removeEventListener('nexus:navigate', seen);
  });

  // 12/08/2026: a role's NDA with a company signature spot nobody in the packet signs.
  it('names a role document nobody signs for the company, and opens Hiring Documents', async () => {
    ctl.items = [{ kind: 'document_signer', companyId: 'e1', companyName: 'Greens', document: 'NDA - India', packet: 'India Packet', signer: 'company', roles: ['Accounting Associate'] }];
    const seen = vi.fn();
    window.addEventListener('nexus:navigate', seen);
    render(<HiringSetupCheck />);
    expect(await screen.findByText(/"NDA - India" \(Accounting Associate\) has a signature spot for "company", but nobody in the India Packet packet at Greens signs it/)).toBeTruthy();
    fireEvent.click(screen.getByText('Open Hiring Documents'));
    expect(seen.mock.calls[0][0].detail.sub).toBe('hiring:hiring-documents@e1');
    window.removeEventListener('nexus:navigate', seen);
  });

  it('says so when everything is set up, and never looks empty when the check fails', async () => {
    ctl.items = [];
    const { unmount } = render(<HiringSetupCheck />);
    expect(await screen.findByText('Everything hiring needs is set up.')).toBeTruthy();
    unmount();
    ctl.fail = true;
    render(<HiringSetupCheck />);
    expect(await screen.findByText(/Couldn.t check the hiring setup/)).toBeTruthy();
    ctl.fail = false;
  });
});
