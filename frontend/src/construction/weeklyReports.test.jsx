// Weekly Reports, the 12/29/2026 build: once a week has a draft the button
// reads Redraft and asks first (and what was typed is saved before it runs);
// Publish says who receives the report by name, or that nobody is named; a
// photo that could not be left out says so; a link to a week opens it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';

vi.mock('../api', () => ({ api: {
  getConstructionReports: vi.fn(), generateConstructionReport: vi.fn(), updateConstructionReport: vi.fn(),
  publishConstructionReport: vi.fn(), exportConstructionReportPdf: vi.fn(),
  getJobTimeline: vi.fn(async () => ({ photos: [], pairs: [] })), getConstructionMeta: vi.fn(async () => ({ aiEnabled: false })),
} }));

const { api } = await import('../api');
const { dialog } = await import('../ui/dialog');
const { default: WeeklyReports } = await import('./WeeklyReports');

const project = { id: 'p1', name: 'Valley Center Phase 2', today: '2026-12-29', weekStart: '2026-12-28', canEdit: true,
  executiveEmails: ['neil@greensglobal.com', 'priya@greensglobal.com'], names: { 'neil@greensglobal.com': 'Neil Shah', 'priya@greensglobal.com': 'Priya Rao' } };
const draft = (id, weekStart, more = {}) => ({ id, projectId: 'p1', weekStart, weekEnd: weekStart, title: `Week of ${weekStart}`, status: 'draft', version: 1,
  sections: { summary_of_progress: { text: 'As drafted', ai_text: 'As drafted', sources: [] }, cost_exposures: { text: '', ai_text: '', sources: [] } },
  sectionOrder: ['summary_of_progress', 'cost_exposures'], stats: {}, mediaIds: [], pairIds: [], ...more });

let ask;
beforeEach(() => {
  vi.clearAllMocks();
  api.getConstructionReports.mockResolvedValue([draft('r1', '2026-12-28'), draft('r0', '2026-12-21')]);
  api.getJobTimeline.mockResolvedValue({ photos: [], pairs: [] });
  ask = vi.spyOn(dialog, 'confirm');
});
afterEach(() => { cleanup(); ask.mockRestore(); });

describe('Redraft', () => {
  it('the button reads Redraft once the week has a draft, and Draft Report when it has none', async () => {
    render(<WeeklyReports project={project} canReview />);
    expect(await screen.findByRole('button', { name: 'Redraft' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Week'), { target: { value: '2026-12-14' } });
    expect(screen.getByRole('button', { name: 'Draft Report' })).toBeInTheDocument();
  });

  it('asks first; kept as it is, nothing is sent and the typed words stay', async () => {
    ask.mockResolvedValue(false);
    render(<WeeklyReports project={project} canReview />);
    fireEvent.click(await screen.findByRole('button', { name: /Week of 12\/28\/2026/ }));
    fireEvent.change(await screen.findByDisplayValue('As drafted'), { target: { value: 'My words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Redraft' }));
    await waitFor(() => expect(ask).toHaveBeenCalledWith(expect.stringMatching(/already has a draft/), expect.objectContaining({ title: 'Redraft This Week?' })));
    expect(api.generateConstructionReport).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('My words')).toBeInTheDocument();
  });

  it('saves what was typed before it redrafts, so the server keeps it as edited', async () => {
    ask.mockResolvedValue(true);
    const order = [];
    api.updateConstructionReport.mockImplementation(async (id, body) => { order.push(['save', id, body.sections]); return draft('r1', '2026-12-28', { sections: { summary_of_progress: { text: 'My words', edited_at: 'now' } } }); });
    api.generateConstructionReport.mockImplementation(async (pid, body) => { order.push(['draft', body.week_start]); return draft('r1', '2026-12-28', { sections: { summary_of_progress: { text: 'My words', edited_at: 'now' } }, sectionOrder: ['summary_of_progress'] }); });
    render(<WeeklyReports project={project} canReview />);
    fireEvent.click(await screen.findByRole('button', { name: /Week of 12\/28\/2026/ }));
    fireEvent.change(await screen.findByDisplayValue('As drafted'), { target: { value: 'My words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Redraft' }));
    await waitFor(() => expect(order).toEqual([['save', 'r1', { summary_of_progress: 'My words' }], ['draft', '2026-12-28']]));
    expect(await screen.findByDisplayValue('My words')).toBeInTheDocument();
  });
});

describe('Publish', () => {
  it('says who receives it, by name', async () => {
    const { container } = render(<WeeklyReports project={project} canReview />);
    fireEvent.click(await screen.findByRole('button', { name: /Week of 12\/28\/2026/ }));
    await waitFor(() => expect(container.querySelector('[data-report-recipients]').textContent).toBe('Publishing emails it to Neil Shah and Priya Rao.'));
  });

  it('says so when nobody is named to receive it', async () => {
    const { container } = render(<WeeklyReports project={{ ...project, executiveEmails: [] }} canReview />);
    fireEvent.click(await screen.findByRole('button', { name: /Week of 12\/28\/2026/ }));
    await waitFor(() => expect(container.querySelector('[data-report-recipients]').textContent).toMatch(/Nobody is named to receive it/));
  });
});

describe('a photo that could not be left out', () => {
  it('says so instead of failing without a word', async () => {
    api.getConstructionReports.mockResolvedValue([draft('r1', '2026-12-28', { mediaIds: ['m1'] })]);
    api.getJobTimeline.mockResolvedValue({ photos: [{ id: 'm1', kind: 'photo', url: 'https://s/1.jpg' }], pairs: [] });
    api.updateConstructionReport.mockRejectedValue(Object.assign(new Error('A published report is immutable.'), { status: 409 }));
    render(<WeeklyReports project={project} canReview />);
    fireEvent.click(await screen.findByRole('button', { name: /Week of 12\/28\/2026/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave this photo out' }));
    expect(await screen.findByText('A published report is immutable.')).toBeInTheDocument();
  });
});

describe('a link to a week', () => {
  it("opens that week's report", async () => {
    const { container } = render(<WeeklyReports project={project} canReview openWeek="2026-12-21" />);
    await waitFor(() => expect(container.querySelector('[data-report-open="r0"]')).toBeTruthy());
  });
});
