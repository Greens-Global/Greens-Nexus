import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MarketingScope } from '../shared/locationScope';

// Render-smoke for Marketing > Reputation / Business Profile on real Google
// data. Not connected (or no grant, or the status call failed): Neil's call
// of 12/02/2026 reverses his 10/01 one - production shows the connection bar
// and a plain state, never the sample page; dev and local keep the sample
// page under one amber line. Connected -> the Replied / Unreplied split with
// who answered, a reply posted in place, and the listing cards with their
// review link. Google itself is never called - the API is mocked.

// Whether this host may show samples (shared/samples.js), per test.
const flags = vi.hoisted(() => ({ samples: true }));
vi.mock('../shared/samples', async (importOriginal) => ({ ...(await importOriginal()), get SHOW_SAMPLES() { return flags.samples; } }));

vi.mock('../../api', () => ({
  api: {
    getGbpStatus: vi.fn(),
    getGbpLocations: vi.fn(),
    getGbpReviews: vi.fn(),
    getGbpReviewFeed: vi.fn(),
    replyGbpReview: vi.fn(),
    getGbpReviewHistory: vi.fn(),
    deleteGbpReply: vi.fn(),
    updateGbpListing: vi.fn(),
    startGbpConnect: vi.fn(),
    getGbpPerformance: vi.fn(),
    setGbpLocationExcluded: vi.fn(),
    getGbpSummary: vi.fn(),
    getGbpPosts: vi.fn(),
    getGbpPhotos: vi.fn(),
    createGbpPost: vi.fn(),
  },
}));
// HoldButton's click fallback (no press behind the click) asks this confirm.
vi.mock('../../ui/dialog', () => ({ dialog: { confirm: vi.fn(async () => true), undo: vi.fn() } }));
vi.mock('../../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => true, canAccessModule: () => true }),
}));

import { api } from '../../api';
import GbpTab from './GbpTab';
import ReputationPage from '../reputation/ReputationPage';
import { ALL_PROPERTIES } from '../shared/facilities';
import { thisMonth as sampleMonth } from '../shared/utils';

const tabBarProps = { onNavigate: () => {} };
const location = {
  id: 'locations/222', key: '222', title: 'Greens Storage Fresno', address: '100 Main St, Fresno, CA 93721',
  phone: '(559) 555-0100', website: 'https://greensstorage.com', placeId: 'ChIJplace',
  reviewLink: 'https://search.google.com/local/writereview?placeid=ChIJplace', facility: '',
  reviewCount: 2, avgRating: 3.5, syncedAt: '2026-10-06T12:00:00Z', description: 'Self storage',
  regularHours: { periods: [{ openDay: 'MONDAY', openTime: { hours: 9 }, closeDay: 'MONDAY', closeTime: { hours: 17 } }] },
  specialHours: {}, pendingGoogleReview: false,
};
const unreplied = {
  id: 'rv1', locationId: 'locations/222', location: 'Greens Storage Fresno', reviewer: 'Mark T', rating: 2,
  reviewerPhoto: 'https://lh3.googleusercontent.com/a/mark',
  comment: 'The gate was broken.', createdAt: '2026-10-05T10:00:00Z', replied: false, reply: '', repliedBy: '', repliedByName: '', repliedAt: '',
};
const connected = {
  configured: true, connected: true, accountEmail: 'nexus@kadakia.com', accountLabel: 'Greens Storage', locationCount: 1,
  lastSyncAt: '2026-10-06T12:00:00Z', lastError: '', needsReconnect: false, redirectUri: 'https://api/marketing/gbp/oauth/callback',
};

// The word cloud measures words on a canvas, which jsdom does not draw.
HTMLCanvasElement.prototype.getContext = () => ({ font: '', measureText: (w) => ({ width: String(w).length * 7 }) });

// The feed is dated by the real calendar: two reviews this month.
const thisMonth = new Date().toISOString().slice(0, 7);
const feed = {
  connected: true,
  reviews: [
    { id: 'rv1', facility: 'Greens Storage Fresno', reviewer: 'Mark T', rating: 2, text: 'The gate was broken.', createdAt: `${thisMonth}-01T10:00:00Z`, replied: false, repliedAt: '' },
    { id: 'rv2', facility: 'Greens Storage Fresno', reviewer: 'Ana B', rating: 5, text: 'Clean units, friendly staff.', createdAt: `${thisMonth}-01T09:00:00Z`, replied: true, repliedAt: `${thisMonth}-01T12:00:00Z` },
    // From long ago and still unanswered; its words join the cloud.
    { id: 'rv3', facility: 'Greens Storage Fresno', reviewer: 'Lee C', rating: 2, text: 'Gate stuck.', createdAt: '2024-02-01T09:00:00Z', replied: false, repliedAt: '' },
    { id: 'rv4', facility: 'Greens Storage Fresno', reviewer: 'Sam D', rating: 5, text: 'Great.', createdAt: '2024-02-02T09:00:00Z', replied: true, repliedAt: '2024-02-02T10:00:00Z' },
  ],
};

const day = (date, n) => ({ date, mapsViews: n, searchViews: n, websiteClicks: 1, callClicks: 2, directionRequests: 0 });
const photo = { id: 'm1', url: 'https://lh3.googleusercontent.com/p/m1', thumbnailUrl: 'https://lh3.googleusercontent.com/p/m1', category: 'EXTERIOR', createdAt: '2026-10-01T10:00:00Z', views: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  flags.samples = true;
  api.getGbpPerformance.mockResolvedValue({
    rows: [day('2026-10-04', 50), day('2026-10-05', 70)], prevRows: [day('2026-10-02', 30), day('2026-10-03', 30)],
    keywords: [{ keyword: 'storage fresno', impressions: 320, belowThreshold: false }, { keyword: 'rv storage', impressions: 15, belowThreshold: true }],
    keywordMonths: ['2026-09'], firstDate: '2025-04-01', syncedAt: '2026-10-06T12:00:00Z', error: '',
  });
  api.getGbpPosts.mockResolvedValue([{ id: 'p1', summary: 'Fall special: first month free', state: 'LIVE', ctaType: 'LEARN_MORE', ctaUrl: 'https://greensstorage.com', createdAt: '2026-10-01T10:00:00Z', imageUrl: '', searchUrl: '' }]);
  api.getGbpPhotos.mockResolvedValue([photo]);
  api.getGbpLocations.mockResolvedValue([location]);
  api.getGbpReviews.mockResolvedValue({ total: 1, counts: { all: 2, unreplied: 1, replied: 1 }, reviews: [unreplied] });
  api.getGbpReviewFeed.mockResolvedValue(feed);
});

describe('GbpTab', () => {
  it('on dev keeps the sample page under one amber line until Google is connected', async () => {
    api.getGbpStatus.mockResolvedValue({ ...connected, connected: false, locationCount: 0 });
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={(bar) => <div>{bar}<p>SAMPLE PAGE</p></div>} />);
    expect(await screen.findByText('SAMPLE PAGE')).toBeTruthy();
    expect(screen.getByText('Sample figures - Google Business Profile is not connected on this server.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Connect Google/ })).toBeTruthy();
  });

  it('on production shows a plain Not Connected state and never a sample review', async () => {
    flags.samples = false;
    api.getGbpStatus.mockResolvedValue({ ...connected, connected: false, locationCount: 0 });
    const sample = vi.fn(() => <p>Great location, very clean and easy process.</p>);
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={sample} />);
    expect(await screen.findByText('Google Business Profile Is Not Connected')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Connect Google/ })).toBeTruthy();
    expect(screen.queryByText(/Great location/)).toBeNull();
    expect(screen.queryByText(/sample/i)).toBeNull();
    expect(sample).not.toHaveBeenCalled();
  });

  it('on production a failed status call is one error line with Retry, no samples', async () => {
    flags.samples = false;
    api.getGbpStatus.mockRejectedValueOnce(new Error('The server did not answer.')).mockResolvedValue({ ...connected, connected: false });
    const sample = vi.fn(() => <p>SAMPLE PAGE</p>);
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={sample} />);
    expect(await screen.findByText(/The server did not answer\./)).toBeTruthy();
    expect(screen.queryByText('SAMPLE PAGE')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Google Business Profile Is Not Connected')).toBeTruthy();
    expect(sample).not.toHaveBeenCalled();
  });

  it('on production without the Marketing grant says so plainly, no samples', async () => {
    flags.samples = false;
    api.getGbpStatus.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
    const sample = vi.fn(() => <p>SAMPLE PAGE</p>);
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={sample} />);
    expect(await screen.findByText('Google Business Profile needs the Marketing access grant - ask an administrator.')).toBeTruthy();
    expect(screen.queryByText(/sample/i)).toBeNull();
    expect(sample).not.toHaveBeenCalled();
  });

  it('shows real reviews once connected, and a posted reply records who answered', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    api.replyGbpReview.mockImplementation(async (id, text) => ({
      ...unreplied, replied: true, reply: text, repliedBy: 'amy@greensglobal.com', repliedByName: 'Amy Lee', repliedAt: '2026-10-06T13:00:00Z',
    }));
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    expect(await screen.findByText('The gate was broken.')).toBeTruthy();
    expect(screen.queryByText('SAMPLE PAGE')).toBeNull();
    // A working connection draws nothing on the page - it is in Settings > Connections (Neil, 12/04/2026).
    expect(screen.queryByText(/Connected to Google/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Suggest Reply/ }));
    const box = screen.getByPlaceholderText(/Write a reply/);
    expect(box.value).toContain('(559) 555-0100');           // the location's phone, not the template's
    fireEvent.change(box, { target: { value: 'Sorry about the gate - it is fixed.' } });
    fireEvent.click(screen.getByRole('button', { name: /Post Reply/ }));
    await waitFor(() => expect(api.replyGbpReview).toHaveBeenCalledWith('rv1', 'Sorry about the gate - it is fixed.'));
    expect(await screen.findByText(/Replied by Amy Lee/)).toBeTruthy();
  });

  it('a reply posted with an assistant says so, on the review and in its history', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    const done = { ...unreplied, replied: true, reply: 'Fixed.', repliedBy: 'amy@greensglobal.com', repliedByName: 'Amy Lee', repliedVia: 'Claude', repliedAt: '2026-10-06T13:00:00Z' };
    api.replyGbpReview.mockResolvedValue(done);
    api.getGbpReviewHistory.mockResolvedValue([{ action: 'reply', byName: 'Amy Lee', via: 'Claude', at: '2026-10-06T13:00:00Z', ok: true }]);
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    await screen.findByText('The gate was broken.');
    fireEvent.change(screen.getByPlaceholderText(/Write a reply/), { target: { value: 'Fixed.' } });
    fireEvent.click(screen.getByRole('button', { name: /Post Reply/ }));
    expect(await screen.findByText(/Replied by Amy Lee using Claude on/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(await screen.findByText(/replied using Claude/)).toBeTruthy();
  });

  it('charts every real review and a cloud word searches the whole list', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    // One sentence, no tiles: (2 + 5 + 2 + 5) / 4, every review still waiting.
    expect(await screen.findByRole('button', { name: '3.5 stars' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '4 reviews' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '2 waiting for a reply' })).toBeTruthy();
    expect(screen.queryByText('Overall Rating')).toBeNull();
    expect(screen.queryByText('friendly')).toBeNull();            // one review's word is not a topic
    expect(screen.getByText('Sentiment Breakdown')).toBeTruthy();
    expect(screen.getByText('Rating Trend')).toBeTruthy();
    expect(screen.queryByText('fresno')).toBeNull();              // the location's own name is not a topic
    fireEvent.click(await screen.findByText('gate'));
    await waitFor(() => expect(api.getGbpReviews).toHaveBeenLastCalledWith(expect.objectContaining({ replied: '', q: 'gate' })));
    expect(screen.getByLabelText('Search reviews').value).toBe('gate');
    // The word is marked in the reviews the search found, any case.
    await waitFor(() => expect([...document.querySelectorAll('mark')].map((m) => m.textContent)).toContain('gate'));
  });

  it('with one property and the last 30 days picked, the rating still counts every review up to then', async () => {
    // 12/08/2026: the charts were handed only the range's reviews, so "5.0 stars
    // from 2 reviews" was a 30-day window and most single properties read 0.
    api.getGbpStatus.mockResolvedValue(connected);
    const today = new Date().toISOString().slice(0, 10);
    const scope = {
      shared: true, group: '', groups: [], onGroupChange: () => {},
      property: 'Greens Storage Fresno', properties: ['Greens Storage Fresno', 'Greens Storage Clovis'], onPropertyChange: () => {},
      liveRange: { start: `${thisMonth}-01`, end: today }, onLiveRangeChange: () => {},
    };
    render(
      <MarketingScope.Provider value={scope}>
        <GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />
      </MarketingScope.Provider>,
    );
    expect(await screen.findByRole('button', { name: '3.5 stars' })).toBeTruthy();       // 2024's two reviews too
    expect(screen.getByRole('button', { name: '4 reviews' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '2 new in these dates' })).toBeTruthy();    // only this month's
    expect(screen.getByRole('button', { name: '2 waiting for a reply' })).toBeTruthy();
  });

  it('sorts the review list by stars on the server', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    fireEvent.change(await screen.findByLabelText('Sort reviews'), { target: { value: 'lowest' } });
    await waitFor(() => expect(api.getGbpReviews).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'lowest', offset: 0 })));
    expect([...screen.getByLabelText('Sort reviews').options].map((o) => o.textContent)).toEqual(['Newest First', 'Oldest First', 'Highest Rating', 'Lowest Rating']);
  });

  it("shows the reviewer's Google photo, and the initial when it will not load", async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    const { container } = render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    await screen.findByText('The gate was broken.');
    const img = container.querySelector('img[src="https://lh3.googleusercontent.com/a/mark"]');
    expect(img).toBeTruthy();
    fireEvent.error(img);
    await waitFor(() => expect(container.querySelector('img[src="https://lh3.googleusercontent.com/a/mark"]')).toBeNull());
    expect(screen.getByText('M')).toBeTruthy();
  });

  it('filters the review list to one number of stars on the server', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    const pick = await screen.findByLabelText('Filter by rating');
    expect([...pick.options].map((o) => o.textContent)).toEqual(['All Ratings', '5 Stars', '4 Stars', '3 Stars', '2 Stars', '1 Star']);
    fireEvent.change(pick, { target: { value: '1' } });
    await waitFor(() => expect(api.getGbpReviews).toHaveBeenLastCalledWith(expect.objectContaining({ rating: '1', offset: 0 })));
  });

  it('the review sentence opens its sheet, and a waiting review picked there is shown in the list', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    fireEvent.click(await screen.findByRole('button', { name: '2 waiting for a reply' }));
    expect(await screen.findByText('Waiting for a Reply (2)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show the review from Mark T' }));
    await waitFor(() => expect(api.getGbpReviews).toHaveBeenLastCalledWith(expect.objectContaining({ replied: 'no', q: 'Mark T' })));
    expect(screen.getByLabelText('Search reviews').value).toBe('Mark T');
    expect(screen.queryByText('Waiting for a Reply (2)')).toBeNull();
  });

  it('keeps the review list when the charts cannot load, and says so with Retry', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    api.getGbpReviewFeed.mockRejectedValueOnce(new Error('down'));
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    expect(await screen.findByText('The gate was broken.')).toBeTruthy();
    expect(screen.getByText(/The review summary could not be loaded: down/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: '3.5 stars' })).toBeTruthy();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it('deletes a reply from Google only by holding the button on its row', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    const replied = { ...unreplied, id: 'rv2', replied: true, reply: 'Thank you!', repliedBy: 'amy@greensglobal.com', repliedByName: 'Amy Lee', repliedAt: '2026-10-06T13:00:00Z' };
    api.getGbpReviews.mockResolvedValue({ total: 1, counts: { all: 1, unreplied: 0, replied: 1 }, reviews: [replied] });
    render(<GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    expect(await screen.findByText('Thank you!')).toBeTruthy();
    expect(screen.queryByText('Delete From Google')).toBeNull();
    // Refused first: the reason shows under the button and the reply stays.
    api.deleteGbpReply.mockRejectedValueOnce(new Error('Google refused the change.')).mockResolvedValueOnce({});
    fireEvent.click(screen.getByRole('button', { name: 'Delete Reply, press and hold' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Google refused the change.');
    expect(screen.getByText('Thank you!')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Reply, press and hold' }));
    await waitFor(() => expect(api.deleteGbpReply).toHaveBeenCalledTimes(2));
    expect(api.deleteGbpReply).toHaveBeenLastCalledWith('rv2');
    await waitFor(() => expect(screen.queryByText('Thank you!')).toBeNull());
  });

  // The Location is the common filter bar's (Neil, 12/04/2026): a review
  // picked in a sheet clears it back to every location.
  it('a review with no reviewer name picked in a sheet searches nothing and clears the location', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    api.getGbpReviewFeed.mockResolvedValue({ ...feed, reviews: feed.reviews.map((r) => (r.id === 'rv1' ? { ...r, reviewer: '' } : r)) });
    const onPropertyChange = vi.fn();
    const onGroupChange = vi.fn();
    render(
      <MarketingScope.Provider value={{ shared: true, group: '', groups: [], onGroupChange, property: 'All Properties', properties: [], onPropertyChange }}>
        <GbpTab tab="reputation" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />
      </MarketingScope.Provider>,
    );
    await screen.findByText('The gate was broken.');
    fireEvent.click(screen.getByRole('button', { name: '2 waiting for a reply' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the review from Google User' }));
    await waitFor(() => expect(api.getGbpReviews).toHaveBeenLastCalledWith(expect.objectContaining({ replied: 'no', q: '' })));
    expect(onPropertyChange).toHaveBeenCalledWith('All Properties');
    expect(onGroupChange).toHaveBeenCalledWith('');
    expect(screen.getByLabelText('Search reviews').value).toBe('');
  });

  it('shows each listing with its review link on Business Profile', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    expect(await screen.findByText('Greens Storage Fresno', { selector: 'span' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Copy Review Link/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Edit Listing/ })).toBeTruthy();
    expect(screen.getByText('9:00 AM - 5:00 PM')).toBeTruthy();
    // Performance from Google, against the period before: 240 views vs 120.
    expect(await screen.findByText(/240 profile views/)).toBeTruthy();
    expect(screen.getByText('storage fresno')).toBeTruthy();
    expect(screen.getByText('over 15')).toBeTruthy();
  });

  it('leaves a location out of the figures and reloads them', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    api.setGbpLocationExcluded.mockResolvedValue({ ...location, excluded: true });
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    const box = await screen.findByLabelText('Count in Marketing figures');
    expect(box.checked).toBe(true);
    const before = api.getGbpPerformance.mock.calls.length;
    fireEvent.click(box);
    await waitFor(() => expect(api.setGbpLocationExcluded).toHaveBeenCalledWith('222', true));
    await waitFor(() => expect(api.getGbpPerformance.mock.calls.length).toBeGreaterThan(before));
  });

  it('Manage > Google Posts opens ONE card on Posts with its New Post form', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    const second = { ...location, id: 'locations/333', key: '333', title: 'Greens Storage Clovis', facility: 'Greens Clovis' };
    api.getGbpLocations.mockResolvedValue([location, second]);
    const onClearAction = vi.fn();
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} action="google-posts" onClearAction={onClearAction}
                   property="Greens Clovis" />);
    expect(await screen.findByText('Fall special: first month free')).toBeTruthy();
    expect(onClearAction).toHaveBeenCalled();
    expect(api.getGbpPosts).toHaveBeenCalledTimes(1);
    expect(api.getGbpPosts).toHaveBeenCalledWith('333');      // the picked property's card
    expect(screen.getByLabelText('Post text')).toBeTruthy();
    // Used once: Cancel, Photos, back to Posts - no New Post form again.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const clovisTab = (name) => screen.getAllByRole('tab', { name })[1];
    fireEvent.click(clovisTab('Photos'));
    fireEvent.click(clovisTab('Posts'));
    expect(await screen.findByText('Fall special: first month free')).toBeTruthy();
    expect(screen.queryByLabelText('Post text')).toBeNull();
    // A search that hides and re-shows the card does not open it either.
    fireEvent.change(screen.getByLabelText('Find a location'), { target: { value: 'fresno' } });
    fireEvent.change(screen.getByLabelText('Find a location'), { target: { value: '' } });
    expect(screen.getAllByRole('tab', { name: 'Listing' })[1].getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByLabelText('Post text')).toBeNull();
  });

  it('finds a location by name as you type', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    const second = { ...location, id: 'locations/333', key: '333', title: 'Greens Storage Clovis' };
    api.getGbpLocations.mockResolvedValue([location, second]);
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    const box = await screen.findByLabelText('Find a location');
    fireEvent.change(box, { target: { value: 'clovis' } });
    expect(screen.getByText('Greens Storage Clovis', { selector: 'span' })).toBeTruthy();
    expect(screen.queryByText('Greens Storage Fresno', { selector: 'span' })).toBeNull();
    fireEvent.change(box, { target: { value: 'nowhere' } });
    expect(screen.getByText('No locations match.')).toBeTruthy();
  });

  it('edits hours in a 12-hour box and sends Google 24-hour times', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    api.updateGbpListing.mockImplementation(async (key, changes) => ({ ...location, ...changes }));
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    fireEvent.click(await screen.findByRole('button', { name: /Edit Listing/ }));
    const opens = await screen.findByLabelText('Monday opens');
    expect(opens.tagName).toBe('SELECT');
    expect(opens.selectedOptions[0].textContent).toBe('9:00 AM');
    fireEvent.change(opens, { target: { value: '08:30' } });
    fireEvent.change(screen.getByLabelText('Monday closes'), { target: { value: '18:45' } });
    fireEvent.click(screen.getByRole('button', { name: /Save to Google/ }));
    await waitFor(() => expect(api.updateGbpListing).toHaveBeenCalledWith('222', {
      regularHours: { periods: [{ openDay: 'MONDAY', openTime: { hours: 8, minutes: 30 }, closeDay: 'MONDAY', closeTime: { hours: 18, minutes: 45 } }] },
    }));
  });

  it('reads 12:00 AM as midnight and 12:00 PM as noon, and a day can be closed', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    api.updateGbpListing.mockImplementation(async (key, changes) => ({ ...location, ...changes }));
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    fireEvent.click(await screen.findByRole('button', { name: /Edit Listing/ }));
    fireEvent.click(await screen.findByLabelText('Monday closed'));
    expect(screen.queryByLabelText('Monday opens')).toBeNull();
    fireEvent.click(screen.getByLabelText('Tuesday closed'));
    const opens = screen.getByLabelText('Tuesday opens');
    fireEvent.change(opens, { target: { value: '00:00' } });
    expect(opens.selectedOptions[0].textContent).toBe('12:00 AM');
    const closes = screen.getByLabelText('Tuesday closes');
    fireEvent.change(closes, { target: { value: '12:00' } });
    expect(closes.selectedOptions[0].textContent).toBe('12:00 PM');
    fireEvent.click(screen.getByRole('button', { name: /Save to Google/ }));
    await waitFor(() => expect(api.updateGbpListing).toHaveBeenCalledWith('222', {
      regularHours: { periods: [{ openDay: 'TUESDAY', openTime: {}, closeDay: 'TUESDAY', closeTime: { hours: 12 } }] },
    }));
  });

  it('lists posts and publishes a new one with a location photo', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    api.createGbpPost.mockImplementation(async (key, d) => ({ id: 'p2', state: 'PROCESSING', createdAt: '2026-10-06T10:00:00Z', imageUrl: d.photoUrl, ...d }));
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Posts' }));
    expect(await screen.findByText('Fall special: first month free')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /New Post/ }));
    fireEvent.change(screen.getByLabelText('Post text'), { target: { value: 'Holiday hours this week' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Use this photo' }));
    fireEvent.click(screen.getByRole('button', { name: /Publish to Google/ }));
    await waitFor(() => expect(api.createGbpPost).toHaveBeenCalledWith('222', {
      summary: 'Holiday hours this week', ctaType: '', ctaUrl: 'https://greensstorage.com', photoUrl: photo.url,
    }));
    expect(await screen.findByText('Holiday hours this week')).toBeTruthy();
  });

  it('shows the photos with the paste hint for adding one', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Photos' }));
    expect(await screen.findByAltText('Exterior photo')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Photo/ }));
    expect(screen.getByText(/press Ctrl\+V to paste an image/)).toBeTruthy();
    // Ctrl+V anywhere on the page, without clicking into the box first.
    URL.createObjectURL = vi.fn(() => 'blob:pasted');
    URL.revokeObjectURL = vi.fn();
    const file = new File([new Uint8Array(20 * 1024)], 'shot.png', { type: 'image/png' });
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    paste.clipboardData = { items: [{ type: 'image/png', getAsFile: () => file }] };
    document.body.dispatchEvent(paste);
    expect(await screen.findByAltText('Photo to upload')).toBeTruthy();
    expect(screen.getByText(/shot\.png/)).toBeTruthy();
    expect(paste.defaultPrevented).toBe(true);
    // A paste into a text box, or inside a sheet over the page, is left alone.
    const other = new File([new Uint8Array(20 * 1024)], 'other.png', { type: 'image/png' });
    const pasteOn = (el) => {
      const e = new Event('paste', { bubbles: true, cancelable: true });
      e.clipboardData = { items: [{ type: 'image/png', getAsFile: () => other }] };
      el.dispatchEvent(e);
      return e;
    };
    const text = document.createElement('input');
    const sheet = document.createElement('div');
    sheet.setAttribute('role', 'dialog');
    const box = document.createElement('input');
    box.type = 'checkbox';
    sheet.appendChild(box);
    document.body.append(text, sheet);
    expect(pasteOn(text).defaultPrevented).toBe(false);
    expect(pasteOn(box).defaultPrevented).toBe(false);
    expect(screen.queryByText(/other\.png/)).toBeNull();
    text.remove(); sheet.remove();
  });

  it('with two Add Photo areas open, one paste goes only to the newest', async () => {
    api.getGbpStatus.mockResolvedValue(connected);
    const second = { ...location, id: 'locations/333', key: '333', title: 'Greens Storage Clovis' };
    api.getGbpLocations.mockResolvedValue([location, second]);
    render(<GbpTab tab="listings" tabBarProps={tabBarProps} renderSample={() => <p>SAMPLE PAGE</p>} />);
    await screen.findByText('Greens Storage Clovis', { selector: 'span' });
    for (const t of screen.getAllByRole('tab', { name: 'Photos' })) fireEvent.click(t);
    const adds = await screen.findAllByRole('button', { name: /Add Photo/ });
    expect(adds).toHaveLength(2);
    fireEvent.click(adds[0]);
    fireEvent.click(adds[1]);
    URL.createObjectURL = vi.fn(() => 'blob:pasted');
    URL.revokeObjectURL = vi.fn();
    const file = new File([new Uint8Array(20 * 1024)], 'shot.png', { type: 'image/png' });
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    paste.clipboardData = { items: [{ type: 'image/png', getAsFile: () => file }] };
    document.body.dispatchEvent(paste);
    expect(await screen.findAllByAltText('Photo to upload')).toHaveLength(1);
  });

  it('the dev sample Reputation page says its figures in a sentence, with suggested replies and no AI wording', async () => {
    api.getGbpStatus.mockResolvedValue({ ...connected, connected: false });
    render(<ReputationPage range={sampleMonth()} onRangeChange={() => {}} property={ALL_PROPERTIES} onPropertyChange={() => {}} {...tabBarProps} />);
    expect(await screen.findByText('Sample figures - Google Business Profile is not connected on this server.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /stars$/ })).toBeTruthy();
    expect(screen.getAllByText('Suggested Reply').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /Post Reply/ }).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\bAI\b|power of/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /waiting for a reply$/ }));
    expect(await screen.findByText(/^Waiting for a Reply This Month/)).toBeTruthy();
  });
});
