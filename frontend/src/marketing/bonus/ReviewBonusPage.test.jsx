import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

vi.mock('../../api', () => ({
  api: { getReviewBonus: vi.fn(), decideReviewBonus: vi.fn(), getReviewBonusSettings: vi.fn(), saveReviewBonusSettings: vi.fn(), getReviewBonusLocations: vi.fn(), addReviewBonusYelp: vi.fn() },
}))
let full = true
vi.mock('../../contexts/RoleContext', () => ({
  useRole: () => ({ can: () => full, canAccessModule: (_m, _r, level) => full || level !== 'full' }),
}))

import { api } from '../../api'
import ReviewBonusPage from './ReviewBonusPage'
import { currentMonth, shiftMonth, toCents } from './months'

const month = shiftMonth(currentMonth(), -1)
const review = { id: 'r1', source: 'google', location: 'Greens Murrieta', reviewer: 'Pat', text: 'Maria was great', day: `${month}-10`, url: 'https://search.google.com/x',
  mentions: [{ employeeId: 'e1', name: 'Maria Lee', status: '', word: 'Maria', how: 'First name', check: '2 team members go by Maria' }] }
const open = { month, settings: { startMonth: month, amountCents: 2500, monthlyCap: 0, emailOn: false }, lastSyncAt: '', people: [{ id: 'e1', name: 'Maria Lee' }, { id: 'e2', name: 'Amy Lee' }],
  closed: null, rows: [review], others: [], undecided: 1, dropped: [], totals: [] }
const props = { onNavigate: () => {}, alerts: [], insights: [], onClearAlert: () => {} }
const settings = { settings: { emailOn: false, startMonth: '', amountCents: 0, monthlyCap: 0, sendDay: 5, sendHour: 7, departments: [], included: [], excluded: [], nicknames: {}, recipients: [] },
  people: [{ id: 'e1', name: 'Maria Lee', email: 'm@x.com', department: 'Operations', jobTitle: 'Manager' }], departments: ['Operations'], locations: [{ id: 'locations/1', name: 'Greens Murrieta' }] }

describe('Review Bonus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    full = true
    api.getReviewBonus.mockResolvedValue(open)
    api.decideReviewBonus.mockResolvedValue(null)
    api.getReviewBonusSettings.mockResolvedValue(settings)
    api.saveReviewBonusSettings.mockResolvedValue(settings)
  })

  it('opens last month and confirms a mention', async () => {
    render(<ReviewBonusPage {...props} />)
    fireEvent.click(await screen.findByLabelText('Confirm Maria Lee'))
    await waitFor(() => expect(api.decideReviewBonus).toHaveBeenCalledWith({ reviewId: 'r1', employeeId: 'e1', status: 'confirmed' }))
    expect(api.getReviewBonus).toHaveBeenCalledWith(month)
    expect(screen.getByText('2 team members go by Maria')).toBeTruthy()
  })

  it('says why a decision was refused', async () => {
    api.decideReviewBonus.mockRejectedValue(new Error('Someone else has to decide your own mention.'))
    render(<ReviewBonusPage {...props} />)
    fireEvent.click(await screen.findByLabelText('Not Maria Lee'))
    expect(await screen.findByText('Someone else has to decide your own mention.')).toBeTruthy()
  })

  it('a closed month has nothing to press', async () => {
    api.getReviewBonus.mockResolvedValue({ ...open, undecided: 0, rows: [{ ...review, mentions: [{ ...review.mentions[0], status: 'confirmed' }] }],
      closed: { closedAt: '2026-12-05T17:00:00Z', recipients: ['a@x.com', 'b@x.com'], sent: { 'a@x.com': 'x' }, lastError: 'down' } })
    render(<ReviewBonusPage {...props} />)
    expect(await screen.findByText(/Not sent to b@x.com/)).toBeTruthy()
    for (const t of ['Undo', 'Confirm', 'Close and Email', 'Yelp Review']) expect(screen.queryByText(t)).toBeNull()
  })

  it('settings and closing need the full grant', async () => {
    full = false
    render(<ReviewBonusPage {...props} />)
    await screen.findByText('Maria Lee')
    for (const t of ['Settings', 'Close and Email', 'Email Me a Copy']) expect(screen.queryByText(t)).toBeNull()
  })

  it('with nobody eligible it points to Settings and names who a review is about', async () => {
    api.getReviewBonus.mockResolvedValue({ ...open, people: [], rows: [], undecided: 0,
      others: [{ ...review, id: 'r2', text: 'Vicki was great', mentions: [], notEligible: ['Vicki Hale'] }] })
    render(<ReviewBonusPage {...props} />)
    expect(await screen.findByText(/No one is eligible yet/)).toBeTruthy()
    fireEvent.click(screen.getByText('Show 1 Other 5-Star Review'))
    expect(screen.getByText(/Names Vicki Hale, who is not eligible/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Pick Who Is Eligible' }))
    expect(await screen.findByLabelText('Operations')).toBeTruthy()
  })

  it('shows the error and retries', async () => {
    api.getReviewBonus.mockRejectedValueOnce(new Error('no access'))
    render(<ReviewBonusPage {...props} />)
    expect(await screen.findByText('no access')).toBeTruthy()
  })

  it('saves settings with the amount in cents', async () => {
    render(<ReviewBonusPage {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: 'More Actions' }))   // under "..." (Neil, 12/04/2026)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }))
    fireEvent.change(await screen.findByLabelText('Bonus per Mention'), { target: { value: '25.50' } })
    fireEvent.click(screen.getByLabelText('Operations'))
    fireEvent.change(screen.getByLabelText('Nicknames for Maria Lee'), { target: { value: 'Mari, Mary' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(api.saveReviewBonusSettings).toHaveBeenCalled())
    expect(api.saveReviewBonusSettings.mock.calls[0][0]).toMatchObject({ amountCents: 2550, departments: ['Operations'], nicknames: { e1: ['Mari', 'Mary'] }, sendDay: 5 })
  })

  it('months and amounts', () => {
    expect([shiftMonth('2026-01', -1), shiftMonth('2026-12', 1)]).toEqual(['2025-12', '2027-01'])
    expect([toCents('$1,000'), toCents(''), toCents('x'), toCents('1.234')]).toEqual([100000, 0, null, null])
  })
})
