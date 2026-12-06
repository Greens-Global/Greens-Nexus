// Ctrl+V on the job's picture boxes (the house rule: every image upload takes
// a pasted picture; the 12/05/2026 integration pass closed these two gaps).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../../api', () => ({ api: { getJobTimeline: vi.fn(), getFieldTicketLabor: vi.fn() } }));
const addJobPhoto = vi.fn(async () => ({}));
vi.mock('../constructionOffline', () => ({ addJobPhoto: (...a) => addJobPhoto(...a), loadTimeline: async (id) => (await import('../../api')).api.getJobTimeline(id), sendFieldTicket: vi.fn() }));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'mgr@greensglobal.com' }) }));

const { api } = await import('../../api');
const { default: PhotosTab } = await import('./PhotosTab');
const { default: FieldTicketSheet } = await import('./FieldTicketSheet');

const project = { id: 'j1', name: 'Gate Motor Repair', jobType: 'project', canEdit: true, today: '2026-12-05', managerEmails: [], workerEmails: [], names: {} };
const picture = () => new File(['x'], 'shot.png', { type: 'image/png' });
const paste = (target, file) => fireEvent.paste(target, { clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] } });

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('Photos tab', () => {
  it('a pasted picture is added like a chosen one, and a text field keeps its own paste', async () => {
    api.getJobTimeline.mockResolvedValue({ photos: [], pairs: [], tags: [], logs: [], canAdd: true, canReview: true });
    render(<PhotosTab project={project} />);
    expect(await screen.findByText('Or press Ctrl+V to paste a picture.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Where'), { target: { value: 'North wall' } });
    paste(screen.getByLabelText('Where'), picture());
    expect(addJobPhoto).not.toHaveBeenCalled();
    paste(document.body, picture());
    await waitFor(() => expect(addJobPhoto).toHaveBeenCalledTimes(1));
    expect(addJobPhoto.mock.calls[0][1].name).toBe('shot.png');
    expect(addJobPhoto.mock.calls[0][2]).toEqual({ tags: [], location_text: 'North wall' });
  });

  it('someone who may not add photos pastes nothing', async () => {
    api.getJobTimeline.mockResolvedValue({ photos: [], pairs: [], tags: [], logs: [], canAdd: false });
    render(<PhotosTab project={project} />);
    await waitFor(() => expect(api.getJobTimeline).toHaveBeenCalled());
    paste(document.body, picture());
    expect(addJobPhoto).not.toHaveBeenCalled();
    expect(screen.queryByText('Or press Ctrl+V to paste a picture.')).toBeNull();
  });
});

describe('Field ticket sheet', () => {
  it('a pasted picture joins the photos', async () => {
    globalThis.URL.createObjectURL = vi.fn(() => 'blob:x');
    render(<FieldTicketSheet project={project} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByText('Or press Ctrl+V to paste a picture.')).toBeTruthy();
    paste(document.body, picture());
    expect(await screen.findByAltText('Photo 1')).toBeTruthy();
  });
});
