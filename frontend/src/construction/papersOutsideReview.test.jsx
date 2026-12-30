// Smaller screens of the 12/29/2026 build:
//   * a sub's papers that could not be read show the reason and Try Again,
//     never an empty form whose save would erase what is on file;
//   * the outside punch page takes a photo from the phone's library too, keeps
//     the page when a refresh fails, and shows the jobsite's own days;
//   * an open review card reads the whole log back;
//   * the jobs list: a failed read is never "No jobs yet"; small words.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  api: {
    getVendorCompliance: vi.fn(), saveVendorCompliance: vi.fn(),
    getConstructionReviewQueue: vi.fn(), getConstructionReviewQueueFor: vi.fn(), getConstructionMedia: vi.fn(async () => []),
    reviewConstructionLog: vi.fn(), getConstructionMeta: vi.fn(async () => ({ aiEnabled: false })),
    getConstructionOverview: vi.fn(), getConstructionWeather: vi.fn(async () => ({ sites: [] })), getJobMoneyFlags: vi.fn(async () => ({ flags: {} })),
    getConstructionProject: vi.fn(),
  },
  fetchOutsideLink: vi.fn(), submitOutsideAnswer: vi.fn(), submitOutsideDone: vi.fn(),
}));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'pm@greensglobal.com' }) }));

const { api, fetchOutsideLink, submitOutsideDone } = await import('../api');
const { default: VendorCompliance } = await import('./VendorCompliance');
const { default: PublicOutside } = await import('../views/PublicOutside');
const { default: ReviewQueue } = await import('./ReviewQueue');
const { default: ConstructionDashboard } = await import('./ConstructionDashboard');
const { default: JobsList } = await import('./JobsList');

beforeEach(() => { vi.clearAllMocks(); api.getConstructionMedia.mockResolvedValue([]); });
afterEach(cleanup);

describe("a sub's papers that could not be read", () => {
  it('show the reason and Try Again - no form to save blanks from', async () => {
    api.getVendorCompliance.mockRejectedValueOnce(Object.assign(new Error('The papers could not be read just now.'), { status: 503 }));
    render(<VendorCompliance vendorId="V-100" />);
    expect(await screen.findByText('The papers could not be read just now.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Papers' })).toBeNull();
    expect(screen.queryByLabelText(/License Number/)).toBeNull();
    api.getVendorCompliance.mockResolvedValue({ compliance: { vendorId: 'V-100', vendorName: 'Bright Electric', state: 'ok', issues: [], coiExpiresOn: '2027-06-01', wcExpiresOn: '2027-03-01', licenseNumber: 'C10-555', w9OnFile: true, notes: 'COI on file' } });
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByDisplayValue('C10-555')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Papers' })).toBeDisabled();
  });
});

describe('the outside punch page', () => {
  const link = {
    kind: 'sub', job: { name: 'Sample Build' }, expiresAt: '2026-11-26T04:00:00+00:00', expiresOn: '2026-11-25', sub: { name: 'Acme Plumbing' },
    items: [{ id: 'p-1', title: 'Tighten trap', done: false, notes: '' },
      { id: 'p-2', title: 'Seal the vent', done: true, doneAt: '2026-11-11T03:00:00Z', doneOn: '2026-11-10', photoUrl: '' }],
  };

  it("takes a photo already on the phone, and shows the jobsite's own days", async () => {
    fetchOutsideLink.mockResolvedValue(link);
    submitOutsideDone.mockResolvedValue({ ok: true });
    const { container } = render(<PublicOutside token="tok-sub" />);
    expect(await screen.findByRole('button', { name: 'Choose a Photo' })).toBeInTheDocument();
    const library = container.querySelector('[data-outside-item="p-1"] input[data-outside-library]');
    expect(library).not.toHaveAttribute('capture');
    expect(screen.getByText(/Done 11\/10\/2026/)).toBeInTheDocument();
    expect(screen.getByText(/works until 11\/25\/2026/)).toBeInTheDocument();
    const photo = new File(['png'], 'done.png', { type: 'image/png' });
    fireEvent.change(library, { target: { files: [photo] } });
    await waitFor(() => expect(submitOutsideDone).toHaveBeenCalled());
    expect(submitOutsideDone.mock.calls[0][2].get('photo')).toBe(photo);
  });

  it('keeps the page when the refresh after a send fails, and says so', async () => {
    fetchOutsideLink.mockResolvedValueOnce(link).mockRejectedValueOnce(new Error('Failed to fetch'));
    submitOutsideDone.mockResolvedValue({ ok: true });
    const { container } = render(<PublicOutside token="tok-sub" />);
    await screen.findByText('Acme Plumbing - Punch List');
    fireEvent.change(container.querySelector('[data-outside-item="p-1"] input[type="file"]'), { target: { files: [new File(['png'], 'done.png', { type: 'image/png' })] } });
    expect(await screen.findByText('Marked Done: Tighten trap.')).toBeInTheDocument();
    expect(await screen.findByText(/could not be refreshed just now/)).toBeInTheDocument();
    expect(screen.getByText('Acme Plumbing - Punch List')).toBeInTheDocument();     // the list is still there
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
  });
});

describe('an open review card', () => {
  it('reads the whole log back: delays, subs, weather, who signed, the photos', async () => {
    api.getConstructionReviewQueueFor.mockResolvedValue([{ id: 'l1', projectId: 'p1', projectName: 'Valley Center', logDate: '2026-12-28', status: 'submitted',
      authorName: 'Sam Whitfield', mediaCount: 2, notes: 'Poured footings', weather: 'Rain', temperatureF: 51, crewSize: 6, hoursWorked: 44.5, geofenceOk: true, tags: ['delay'],
      delays: [{ cause: 'weather', hours: 1.5, note: 'Rain until 9' }], subs: [{ name: 'Acme Concrete', headcount: 4, hours: 32 }], signedName: 'Sam Whitfield', signedAt: '2026-12-28T23:10:00Z' }]);
    api.getConstructionMedia.mockResolvedValue([{ id: 'm1', kind: 'photo', url: 'https://s/1.jpg' }]);
    const { container } = render(<ReviewQueue projectId="p1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Valley Center/ }));
    const card = container.querySelector('[data-review-log="l1"]');
    expect(within(card).getByText(/Weather, 1h 30m lost - Rain until 9/)).toBeInTheDocument();
    expect(within(card).getByText(/Acme Concrete, 4 people, 32h/)).toBeInTheDocument();
    expect(within(card).getByText(/Rain, 51°F/)).toBeInTheDocument();
    expect(within(card).getByText(/Sam Whitfield, 12\/28\/2026/)).toBeInTheDocument();
    await waitFor(() => expect(card.querySelector('[data-log-media] img')).toBeTruthy());
    expect(within(card).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });
});

describe('the jobs list', () => {
  it('a read that failed says so and can be tried again - never "No jobs yet"', async () => {
    api.getConstructionOverview.mockRejectedValueOnce(Object.assign(new Error('The server is busy.'), { status: 503 }));
    render(<ConstructionDashboard />);
    expect(await screen.findByText('The server is busy.')).toBeInTheDocument();
    expect(screen.queryByText(/No jobs yet/)).toBeNull();
    api.getConstructionOverview.mockResolvedValue({ projects: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No jobs yet/)).toBeInTheDocument();
  });

  it('says Work Order, one day ago, and who runs the site by the name the server gave', () => {
    render(<JobsList onOpen={() => {}} projects={[{ id: 'j1', name: 'Gate Motor Repair', jobType: 'work_order', status: 'active', address: '1 Main St, Temecula, CA 92590',
      today: '2026-12-29', targetFinishOn: '2026-12-28', percentComplete: 40, health: { state: 'late' }, superintendentName: 'Marco Diaz', attention: [] }]} />);
    expect(screen.getByText(/Work Order/)).toBeInTheDocument();
    expect(screen.getByText('1 day ago')).toBeInTheDocument();
    expect(screen.getByText(/Marco Diaz runs the site/)).toBeInTheDocument();
  });
});
