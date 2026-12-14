import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// "+ New" > Google Post opens over the screen you are on (12/09/2026: it used
// to leave for Business Profile), on the listing of the property picked in
// the filter bar.

const api = { getGbpLocations: vi.fn(), getGbpPhotos: vi.fn(), createGbpPost: vi.fn() }
vi.mock('../../api', () => ({ api: new Proxy({}, { get: (_, k) => (...a) => api[k](...a) }) }))

const { default: NewPostSheet } = await import('./NewPostSheet')

const LOCS = [
  { key: '1', name: 'Greens Fresno', place: 'Greens Fresno', website: 'https://greensstorage.com' },
  { key: '2', name: 'Greens Storage - Valley Center', place: 'Greens Valley Center', website: 'https://greensstorage.com' },
  { key: '3', name: 'Old Listing', place: 'Old Listing', excluded: true },
]

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset())
  api.getGbpLocations.mockResolvedValue(LOCS)
  api.getGbpPhotos.mockResolvedValue([])
  api.createGbpPost.mockResolvedValue({ id: 'p1', summary: 'Hi' })
})

describe('New Google Post sheet', () => {
  it('opens on the picked property and posts there, then offers another', async () => {
    const onClose = vi.fn()
    render(<NewPostSheet property="Greens Valley Center" onClose={onClose} />)
    const pick = await screen.findByLabelText('Location')
    expect(pick.value).toBe('2')
    expect(screen.queryByRole('option', { name: 'Old Listing' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Post text'), { target: { value: '10% off this month' } })
    expect(pick.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Publish to Google' }))
    await waitFor(() => expect(api.createGbpPost).toHaveBeenCalledWith('2', expect.objectContaining({ summary: '10% off this month' })))
    expect(await screen.findByText(/Posted to Greens Storage - Valley Center/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Post Another' }))
    expect((await screen.findByLabelText('Post text')).value).toBe('')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('with every property picked it starts on the first listing', async () => {
    render(<NewPostSheet onClose={() => {}} />)
    expect((await screen.findByLabelText('Location')).value).toBe('1')
  })
})
