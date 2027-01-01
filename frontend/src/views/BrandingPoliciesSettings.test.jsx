import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react';
import { GroupDirtyContext } from '../lib/groupDirty';

// Settings > Branding & Email (and Security, which holds the Sign-In Policy
// since Oct 23): the subjects render for administrators only, each panel
// loads, and the sign-in policy editor saves drafts without publishing and
// asks before publishing a new version.

const PUBLISHED = { title: 'Company Policies & Monitoring', body: '## Employee monitoring\nScreenshots while clocked in.', version: '2026-07-21', publishedAt: '', publishedBy: '' };
const mockApi = {
  getBrandingConfig: vi.fn(() => Promise.resolve({ accent: 'green' })),
  updateBrandingConfig: vi.fn((c) => Promise.resolve({ ...c, opacity: c.opacity ?? 100 })),
  getEmailTheme: vi.fn(() => Promise.resolve({
    theme: { logoUrl: '', accentColor: '#0f3d2e', footerText: '', companyAddressLine: '', headerText: 'GREENS GLOBAL', headerStyle: 'auto' },
    defaults: { logoUrl: '', accentColor: '#0f3d2e', footerText: '', companyAddressLine: '' },
    samples: [{ id: 'task', label: 'Task Notification' }, { id: 'ticket', label: 'Ticket Notification' }],
  })),
  previewEmailTheme: vi.fn(() => Promise.resolve({ html: '<p>sample email</p>' })),
  updateEmailTheme: vi.fn((t) => Promise.resolve({ theme: t })),
  policyConfig: vi.fn(() => Promise.resolve({ published: PUBLISHED, draft: null })),
  policyReport: vi.fn(() => Promise.resolve({ version: '2026-07-21', total: 3, accepted: 1, pending: [
    { name: 'Zed Roe', email: 'zed@example.com', department: '', company: 'Greens Global' },
    { name: 'Amy Poe', email: 'amy@example.com', department: '', company: 'Greens Global' },
  ], acceptedPeople: [
    { name: 'Cal Doe', email: 'cal@example.com', department: '', company: 'Greens Global', acceptedAt: '2026-09-20T21:30:00Z' },
  ] })),
  policySaveDraft: vi.fn((d) => Promise.resolve({ published: PUBLISHED, draft: { ...d, savedAt: '', savedBy: '' } })),
  policyDiscardDraft: vi.fn(() => Promise.resolve({ published: PUBLISHED, draft: null })),
  policyPublish: vi.fn((d) => Promise.resolve({ published: { ...d, version: '2026-09-26', publishedAt: '2026-09-26T17:00:00Z', publishedBy: 'a@x.com' }, draft: null })),
  policyReportCsv: vi.fn(() => Promise.resolve(new Blob(['x']))),
};
vi.mock('../api', () => ({
  api: new Proxy({}, { get: (_, k) => mockApi[k] || vi.fn(() => Promise.resolve([])) }),
}));
vi.mock('../lib/brandAccent', async (orig) => ({ ...(await orig()), setBrandAccent: vi.fn() }));
vi.mock('../lib/docBuilderUpload', () => ({ uploadToSupabase: vi.fn(), imageFromPaste: () => null }));
// `super`: a Super Administrator - the brand and the email look are every
// company's, theirs alone (Neil, 11/02/2026).
const roleState = { admin: true, super: true };
vi.mock('../contexts/RoleContext', () => ({
  useRole: () => ({ can: (min) => (min === 'administrator' ? roleState.admin : true), isGlobalAdmin: roleState.super, myGrantedModules: new Set(), actingAs: null }),
}));
vi.mock('../components/settings/CompanySetup', () => ({ CompanySetupPage: () => null }));
vi.mock('../components/settings/WorkSites', () => ({ WorkSiteLibrary: () => null }));
vi.mock('../tickets/TicketDeskSettings', () => ({ default: () => null }));
vi.mock('../tickets/TicketNotifySettings', () => ({ default: () => null }));
vi.mock('../tickets/TicketTaxonomySettings', () => ({ default: () => null }));

const AdminConsole = (await import('./AdminConsole')).default;
const { SignInPolicyPanel, EmailAppearancePanel, BrandColorPanel } = await import('./BrandingPoliciesSettings');

beforeEach(() => { Object.values(mockApi).forEach(f => f.mockClear()); });
afterEach(() => { cleanup(); roleState.admin = true; roleState.super = true; });

describe('Branding & Email subject', () => {
  it('renders its groups for administrators, and the old global-branding link lands on it', () => {
    render(<AdminConsole activeSub="global-branding" onSubChange={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Branding & Email' })).toBeInTheDocument();
    for (const t of ['Brand Color', 'Email Appearance', 'Email Signature']) expect(screen.getByRole('region', { name: t })).toBeInTheDocument();
    // The Sign-In Policy is a Security matter now.
    expect(screen.queryByText('Sign-In Policy')).not.toBeInTheDocument();
    cleanup();
    render(<AdminConsole activeSub="security" onSubChange={() => {}} />);
    expect(screen.getByRole('region', { name: 'Sign-In Policy' })).toBeInTheDocument();
  });

  it('keeps Brand Color and Email Appearance from an Administrator who is not a Super Administrator', () => {
    roleState.super = false;
    render(<AdminConsole activeSub="branding" onSubChange={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Branding & Email' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Brand Color' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Email Appearance' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Email Signature' })).toBeInTheDocument();
  });

  it('is hidden from non-administrators', () => {
    roleState.admin = false;
    render(<AdminConsole activeSub="global-branding" onSubChange={() => {}} />);
    expect(screen.queryByRole('button', { name: /Branding & Email/ })).not.toBeInTheDocument();
    // Falls back to the first subject this person may open (the registry
    // gates, Oct 23): a manager with no People grant starts at the emails.
    expect(screen.getByRole('heading', { name: 'Emails & Reminders' })).toBeInTheDocument();
  });

  it('loads its panels without a click', async () => {
    render(<AdminConsole activeSub="branding" onSubChange={() => {}} />);
    expect(await screen.findByRole('radio', { name: /Blue/ }, { timeout: 5000 })).toBeInTheDocument();
  });
});

describe('BrandColorPanel', () => {
  // The default green over a failed load was savable over the company's color.
  it('a failed load is an error with Retry, never the default to save', async () => {
    mockApi.getBrandingConfig.mockImplementationOnce(() => Promise.reject(new Error('down')));
    mockApi.getBrandingConfig.mockImplementationOnce(() => Promise.resolve({ accent: 'custom', customHex: '#123456', opacity: 90 }));
    render(<BrandColorPanel toastOk={() => {}} toastErr={() => {}} />);
    expect(await screen.findByText(/couldn't be loaded/)).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect((await screen.findByLabelText('Hex')).value).toBe('#123456');
  });

  it('saves the picked preset and applies it', async () => {
    const { setBrandAccent } = await import('../lib/brandAccent');
    render(<BrandColorPanel toastOk={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('radio', { name: /Blue/ }));
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(mockApi.updateBrandingConfig).toHaveBeenCalledWith(expect.objectContaining({ accent: 'blue' })));
    await waitFor(() => expect(setBrandAccent).toHaveBeenCalled());
  });

  it('carries the Navigation Motion default (Neil, 11/01/2026): Lively until changed, saved with the color, and told to the open sidebar', async () => {
    const heard = vi.fn();
    window.addEventListener('nexus:rail-motion', heard);
    render(<BrandColorPanel toastOk={() => {}} toastErr={() => {}} />);
    const group = await screen.findByRole('radiogroup', { name: 'Navigation Motion' });
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Off', 'Subtle', 'Lively', 'Bold']);
    expect(within(group).getByRole('radio', { name: 'Lively' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(group).getByRole('radio', { name: 'Subtle' }));
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(mockApi.updateBrandingConfig).toHaveBeenCalledWith(expect.objectContaining({ navMotion: 'subtle' })));
    await waitFor(() => expect(heard).toHaveBeenCalled());
    expect(heard.mock.calls.at(-1)[0].detail).toEqual({ navMotion: 'subtle' });
    window.removeEventListener('nexus:rail-motion', heard);
  });

  it('custom shows the wheel, hex and opacity, previews live and warns on low contrast', async () => {
    render(<BrandColorPanel toastOk={() => {}} toastErr={() => {}} />);
    fireEvent.click(await screen.findByRole('radio', { name: /Custom/ }));
    const handle = await screen.findByRole('slider', { name: 'Hue and saturation' });
    const hex = screen.getByLabelText('Hex');
    expect(hex.value).toBe('#1d4ed8');
    // Arrow keys turn the hue and sync the hex field.
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(hex.value).not.toBe('#1d4ed8');
    // Typing a hex updates the preview button.
    fireEvent.change(hex, { target: { value: '#123456' } });
    expect(screen.getByText('Primary Button').style.background).toBe('rgb(18, 51, 84)');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    // A pale color fails AA with white text.
    fireEvent.change(hex, { target: { value: '#ffe4a0' } });
    expect(screen.getByRole('status')).toHaveTextContent(/hard to read/);
    // Low opacity fails too, and the slider stops at 30%.
    fireEvent.change(hex, { target: { value: '#1d4ed8' } });
    const opacity = screen.getByRole('slider', { name: /Opacity/ });
    expect(opacity).toHaveAttribute('min', '30');
    fireEvent.change(opacity, { target: { value: '30' } });
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.change(opacity, { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(mockApi.updateBrandingConfig).toHaveBeenCalledWith({ accent: 'custom', customHex: '#1d4ed8', opacity: 100, navMotion: 'lively' }));
  });
});

describe('EmailAppearancePanel', () => {
  it('offers the header text and style, and shows a never-chosen style as what it renders', async () => {
    render(<EmailAppearancePanel toastOk={() => {}} toastErr={() => {}} />);
    const style = await screen.findByLabelText('Header Style');
    expect(style.value).toBe('title');   // auto + no logo
    expect(screen.getByLabelText('Header Text').value).toBe('GREENS GLOBAL');
    fireEvent.change(style, { target: { value: 'logo_title' } });
    expect(screen.getByText(/Until a logo is added/)).toBeInTheDocument();
    // The panel previews once on load and keeps Preview disabled until that
    // returns - and while it runs the button's name includes the spinner's
    // label, so it is not yet exactly "Preview". On a slow CI box the load is
    // still running here (CI #1463, Sep 30): wait for the idle button itself.
    const previewBtn = await screen.findByRole('button', { name: /^Preview$/ }, { timeout: 5000 });
    await waitFor(() => expect(previewBtn).toBeEnabled());
    fireEvent.click(previewBtn);
    await waitFor(() => expect(mockApi.previewEmailTheme).toHaveBeenLastCalledWith(expect.objectContaining({ headerStyle: 'logo_title' })));
  });

  it('previews in a sandboxed frame and rejects a bad color', async () => {
    render(<EmailAppearancePanel toastOk={() => {}} toastErr={() => {}} />);
    const frame = await screen.findByTitle('Email preview');
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('srcdoc')).toContain('sample email');
    fireEvent.change(screen.getByLabelText('Accent Color'), { target: { value: 'green' } });
    expect(screen.getByText(/Enter a hex color/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
  });
});

describe('SignInPolicyPanel', () => {
  it('says Out of Date for a saved policy missing a required section and only loads the new default into the editor', async () => {
    mockApi.policyConfig.mockImplementationOnce(() => Promise.resolve({
      published: { ...PUBLISHED, publishedAt: '2026-09-26T17:00:00Z' }, draft: null,
      outOfDate: { missing: ['Location', 'Notice at collection'], defaultVersion: '2026-11-02' },
      default: { title: 'Company Policies & Monitoring', body: '## Notice at collection\nWhat we collect.', version: '2026-11-02' },
      counselReview: true,
    }));
    render(<SignInPolicyPanel toastOk={() => {}} toastErr={() => {}} />);
    expect(await screen.findByText(/missing Location, Notice at collection/)).toBeTruthy();
    expect(screen.getByText(/draft for counsel review/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start a Draft From the New Default' }));
    expect(screen.getByLabelText('Policy Text').value).toContain('## Notice at collection');
    expect(mockApi.policySaveDraft).not.toHaveBeenCalled();
    expect(mockApi.policyPublish).not.toHaveBeenCalled();
  });

  it('saves a draft without publishing', async () => {
    const ok = vi.fn();
    render(<SignInPolicyPanel toastOk={ok} toastErr={() => {}} />);
    const body = await screen.findByLabelText('Policy Text');
    expect(body.value).toContain('Employee monitoring');
    expect(screen.getByText(/Current version: 07\/21\/2026/)).toBeInTheDocument();
    fireEvent.change(body, { target: { value: '## Rules\n- Be kind' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Draft/ }));
    await waitFor(() => expect(mockApi.policySaveDraft).toHaveBeenCalledWith({ title: PUBLISHED.title, body: '## Rules\n- Be kind' }));
    expect(mockApi.policyPublish).not.toHaveBeenCalled();
  });

  it('says it holds unsaved text, and Save and Leave saves the draft', async () => {
    const report = vi.fn();
    render(<GroupDirtyContext.Provider value={report}><SignInPolicyPanel toastOk={() => {}} toastErr={() => {}} /></GroupDirtyContext.Provider>);
    const body = await screen.findByLabelText('Policy Text');
    expect(report.mock.lastCall[0]).toBe(false);
    fireEvent.change(body, { target: { value: 'Typed' } });
    const [dirty, , save] = report.mock.lastCall;
    expect(dirty).toBe(true);
    mockApi.policySaveDraft.mockImplementationOnce(() => Promise.reject(new Error('no')));
    await act(async () => { expect(await save()).toBe(false); });
    expect(body.value).toBe('Typed');
    await act(async () => { expect(await save()).toBe(true); });
    expect(mockApi.policySaveDraft).toHaveBeenLastCalledWith({ title: PUBLISHED.title, body: 'Typed' });
    expect(report.mock.lastCall[0]).toBe(false);
  });

  // Neil, 01/01/2027: every company accepts this one policy.
  it('is read only for an Administrator who is not a Super Administrator', async () => {
    mockApi.policyConfig.mockImplementationOnce(() => Promise.resolve({ published: PUBLISHED, draft: { title: 'T', body: 'B' }, canEdit: false }));
    render(<SignInPolicyPanel toastOk={() => {}} toastErr={() => {}} />);
    expect(await screen.findByText(/Only a Super Administrator can change this policy/)).toBeInTheDocument();
    expect(screen.getByLabelText('Policy Text')).toHaveAttribute('readonly');
    for (const name of [/Save Draft/, /Discard Draft/, /Publish New Version/]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('button', { name: /Preview/ })).toBeInTheDocument();
    expect(await screen.findByText('Zed Roe')).toBeInTheDocument();
  });

  it('confirms before publishing a new version', async () => {
    render(<SignInPolicyPanel toastOk={() => {}} toastErr={() => {}} />);
    fireEvent.change(await screen.findByLabelText('Policy Text'), { target: { value: 'New text' } });
    fireEvent.click(screen.getByRole('button', { name: /Publish New Version/ }));
    expect(screen.getByText(/will have to read and accept this text/)).toBeInTheDocument();
    expect(mockApi.policyPublish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Publish and Ask Everyone/ }));
    await waitFor(() => expect(mockApi.policyPublish).toHaveBeenCalledWith({ title: PUBLISHED.title, body: 'New text' }));
    expect(await screen.findByText(/Current version: 09\/26\/2026/)).toBeInTheDocument();
  });

  it('shows Not Accepted and Accepted tabs, each with its own export', async () => {
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
    render(<SignInPolicyPanel toastOk={() => {}} toastErr={() => {}} />);
    expect(await screen.findByText('Zed Roe')).toBeInTheDocument();
    expect(screen.getByText(/have accepted/).textContent).toMatch(/1 of 3 active employees have accepted\./);
    expect(screen.getByRole('tab', { name: 'Not Accepted (2)' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    await waitFor(() => expect(mockApi.policyReportCsv).toHaveBeenLastCalledWith('not_accepted'));

    fireEvent.click(screen.getByRole('tab', { name: 'Accepted (1)' }));
    expect(screen.getByText('Cal Doe')).toBeInTheDocument();
    expect(screen.queryByText('Zed Roe')).not.toBeInTheDocument();
    expect(screen.getByText(/^09\/2\d\/2026, \d{1,2}:\d\d\s(AM|PM)$/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
    await waitFor(() => expect(mockApi.policyReportCsv).toHaveBeenLastCalledWith('accepted'));
  });
});
