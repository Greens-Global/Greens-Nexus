import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// Offboard (Neil, 11/14/2026): the Last Day starts EMPTY - today is one tap
// ("Today - Access Ends Now") with the red warning, judged by the server's
// own today; Review waits for the date and, when they have direct reports,
// for who takes them over; Offboard Now is held and a click with no press
// falls back to the ordinary confirm (no clickRuns).

const context = vi.fn();
const preview = vi.fn();
vi.mock('../api', () => ({
  api: {
    offboardContext: (...a) => context(...a),
    previewOffboard: (...a) => preview(...a),
    offboard: vi.fn(),
    changeLastDay: vi.fn(),
  },
}));
vi.mock('../lib/queries', () => ({
  usePeopleDirectory: () => ({ data: [{ email: 'next@x.com', name: 'Nia Next' }, { email: 'erin@x.com', name: 'Erin Lee' }] }),
}));
vi.mock('./PersonSearchSelect', () => ({
  default: ({ placeholder, onPick }) => <button type="button" onClick={() => onPick('next@x.com')}>{placeholder}</button>,
}));
vi.mock('./ESign', () => ({ SignModal: () => null, AttachmentPlacer: () => null, MERGE_FIELDS: [] }));

const { OffboardModal, ChangeLastDayModal } = await import('./HrPersonActions');
const erin = { id: 'e1', firstName: 'Erin', lastName: 'Lee', company: 'c1', jobTitle: 'Analyst', workEmail: 'erin@x.com', personalEmail: 'erin@home.com', managerEmail: 'boss@x.com' };

beforeEach(() => {
  context.mockReset().mockResolvedValue({ reports: [], rolesHeld: [], today: '2026-11-14', scheduled: null });
  preview.mockReset().mockResolvedValue({ immediate: true, lastDay: '2026-11-14', package: false, unresolved: [], recipients: [], documents: [] });
});

const pickType = () => fireEvent.change(screen.getByDisplayValue('- pick one -'), { target: { value: 'resignation' } });

describe('OffboardModal', () => {
  it('starts with no last day, and today is one tap with the warning', async () => {
    render(<OffboardModal employee={erin} companyName="Greens" onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await waitFor(() => expect(context).toHaveBeenCalledWith('e1'));
    pickType();
    const reviewBtn = screen.getByRole('button', { name: /Review/ });
    expect(reviewBtn.disabled).toBe(true);                         // no date yet
    expect(screen.getByText(/Pick their last day/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Today - Access Ends Now/ }));
    expect(screen.getByText(/their access ends as soon as you confirm/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: /Review/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    await waitFor(() => expect(preview).toHaveBeenCalled());
    expect(preview.mock.calls[0][1].inputs.last_day).toBe('2026-11-14');   // the server's today
    // Offboard Now is held; no click-to-run.
    expect(await screen.findByRole('button', { name: /Offboard Now/ })).toBeTruthy();
  });

  // 12/22/2026: "when we type in everything and click review nothing happens" -
  // no company had a separation package, the box was ticked anyway, and the
  // refusal was a toast drawn behind the sheet.
  const fillAndReview = async () => {
    fireEvent.click(screen.getByRole('button', { name: /Today - Access Ends Now/ }));
    pickType();
    await waitFor(() => expect(screen.getByRole('button', { name: /Review/ }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
  };

  it('no separation package set up: the box says so and Review goes ahead without paperwork', async () => {
    context.mockResolvedValue({ reports: [], rolesHeld: [], today: '2026-11-14', packageReady: false });
    render(<OffboardModal employee={erin} companyName="Greens" onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    expect(await screen.findByText(/No separation package is set up for Greens yet/)).toBeTruthy();
    const box = screen.getByRole('checkbox', { name: /Send the separation package/ });
    expect([box.checked, box.disabled]).toEqual([false, true]);
    await fillAndReview();
    expect(screen.queryByText(/paperwork goes to their/)).toBeNull();
    expect(await screen.findByRole('button', { name: /Offboard Now/ })).toBeTruthy();
    expect(preview.mock.calls[0][1].inputs.send_package).toBe(false);
  });

  it('a refused Review says why in the sheet, until something is changed', async () => {
    preview.mockRejectedValue(new Error("Add Erin's personal email first."));
    render(<OffboardModal employee={erin} companyName="Greens" onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    await fillAndReview();
    expect((await screen.findByRole('alert')).textContent).toBe("Add Erin's personal email first.");
    fireEvent.click(screen.getByRole('checkbox', { name: /Send the separation package/ }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('needs who takes over their direct reports', async () => {
    context.mockResolvedValue({ reports: [{ id: 'r1', email: 'rae@x.com', name: 'Rae Port', kind: 'manager' },
      { id: 'r2', email: 'cov@x.com', name: 'Cova Red', kind: 'backup' }], rolesHeld: [], today: '2026-11-14' });
    render(<OffboardModal employee={erin} companyName="Greens" onClose={() => {}} onSent={() => {}} toastErr={() => {}} />);
    expect(await screen.findByText(/1 direct report: Rae Port/)).toBeTruthy();
    expect(screen.getByText(/Backup Manager for Cova Red/)).toBeTruthy();
    pickType();
    fireEvent.click(screen.getByRole('button', { name: /Today - Access Ends Now/ }));
    expect(screen.getByRole('button', { name: /Review/ }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Who they report to from now on' }));
    expect(screen.getByText('Nia Next')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Review/ }).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    await waitFor(() => expect(preview).toHaveBeenCalled());
    expect(preview.mock.calls[0][1].inputs.offboarding.reportsTo).toBe('next@x.com');
  });
});

describe('ChangeLastDayModal', () => {
  it('shows the current day and ends access now only behind a hold', async () => {
    render(<ChangeLastDayModal employee={erin} current="2026-11-21" onClose={() => {}} onDone={() => {}} toastErr={() => {}} />);
    expect(screen.getByText('11/21/2026')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Save Last Day/ }).disabled).toBe(true);
    await waitFor(() => expect(context).toHaveBeenCalled());
    // Let the server's today (11/14) land before Today is tapped - tapped first,
    // the device's own date is picked and reads as a future day once it lands.
    await act(async () => { await context.mock.results[0].value; });
    fireEvent.click(screen.getByRole('button', { name: /Today - Access Ends Now/ }));
    expect(screen.getByRole('button', { name: /End Access Now/ })).toBeTruthy();
  });
});
