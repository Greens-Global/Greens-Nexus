import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Mail, Settings2 } from 'lucide-react'
import { api } from '../../api'
import { SkeletonBlocks, ErrorBanner } from '../../components/AsyncState'
import { dialog } from '../../ui/dialog'
import HoldButton from '../../ui/HoldButton'
import NewButton from '../../components/NewButton'
import { formatDate, formatPacificDateTime } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import { useIsMobile } from '../../lib/useIsMobile'
import MarketingTabBar from '../shared/MarketingTabBar'
import { useOnMarketingRefresh } from '../shared/marketingSync'
import { useGbpPermissions } from '../gbp/useGbp'
import { C } from '../theme'
import AddYelpModal from './AddYelpModal'
import ReviewBonusSettings from './ReviewBonusSettings'
import { currentMonth, monthText, money, shiftMonth } from './months'

const btn = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: FS.body }
const line = { borderTop: '1px solid ' + C.gray100 }
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

// One review: its words, then each person it may name with Confirm / Not
// Them. `closed` months show who was credited and nothing to press.
function ReviewRow({ review, people, closed, busy, onDecide, onRemove }) {
  const taken = new Set(review.mentions.map((m) => m.employeeId))
  const free = people.filter((p) => !taken.has(p.id))
  return (
    <div style={{ ...line, padding: '14px 0' }}>
      <div style={{ fontSize: FS.label, color: C.gray500 }}>
        {[review.source === 'yelp' ? 'Yelp' : 'Google', review.location, formatDate(review.day), review.reviewer].filter(Boolean).join(' - ')}
        {review.url && <> - <a href={review.url} target="_blank" rel="noreferrer" style={{ color: C.emerald700 }}>{review.source === 'yelp' ? 'Open on Yelp' : 'Open on Google'}</a></>}
      </div>
      <p style={{ fontSize: FS.read, color: C.gray900, margin: '4px 0 8px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{review.text}</p>
      {review.notEligible?.length > 0 && (
        <p style={{ fontSize: FS.body, color: C.amber700, margin: '0 0 8px' }}>
          Names {review.notEligible.join(' and ')}, who {review.notEligible.length === 1 ? 'is' : 'are'} not eligible - add them in Settings to count it.
        </p>
      )}
      {review.mentions.map((m) => (
        <div key={m.employeeId} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '4px 0', fontSize: FS.body }}>
          <span style={{ fontWeight: 600, color: C.gray900 }}>{m.name}</span>
          <span style={{ color: C.gray500 }}>
            {[m.how && (m.word ? `${m.how}: "${m.word}"` : m.how), m.status === 'confirmed' && !closed && 'Confirmed', m.status === 'rejected' && 'Not Them'].filter(Boolean).join(' - ')}
          </span>
          {m.check && <span style={{ color: C.amber700 }}>{m.check}</span>}
          {!closed && (
            <span style={{ display: 'inline-flex', gap: 8, marginLeft: 'auto' }}>
              {m.status
                ? <button type="button" className="secondary-btn" disabled={busy} onClick={() => onDecide(review, m, '')}>Undo</button>
                : <>
                    <button type="button" className="primary-btn" disabled={busy} aria-label={`Confirm ${m.name}`} onClick={() => onDecide(review, m, 'confirmed')}>Confirm</button>
                    <button type="button" className="secondary-btn" disabled={busy} aria-label={`Not ${m.name}`} onClick={() => onDecide(review, m, 'rejected')}>Not Them</button>
                  </>}
            </span>
          )}
        </div>
      ))}
      {!closed && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
          {free.length > 0 && (
            <select className="form-input" value="" disabled={busy} aria-label="Add someone this review names"
                    style={{ width: 'auto', maxWidth: '100%', fontSize: FS.label }}
                    onChange={(e) => { const p = free.find((x) => x.id === e.target.value); if (p) onDecide(review, { employeeId: p.id, name: p.name }, 'confirmed') }}>
              <option value="">Add a Person...</option>
              {free.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          {review.source === 'yelp' && (
            <HoldButton label="Remove Review" doneLabel="Removed" size="sm" disabled={busy}
                        fallbackMessage="Remove this Yelp review and any decision on it?" onConfirm={() => onRemove(review)} />
          )}
        </div>
      )}
    </div>
  )
}

function summaryLine(d) {
  const n = d.totals.reduce((a, t) => a + t.mentions, 0)
  const cents = d.totals.reduce((a, t) => a + t.cents, 0)
  const parts = [plural(n, 'confirmed mention')]
  if (cents) parts.push(`${money(cents)} in bonuses`)
  if (!d.closed) parts.push(d.undecided ? `${d.undecided} to decide` : 'nothing left to decide')
  return parts.join(' - ')
}

export default function ReviewBonusPage({ onNavigate }) {
  const perms = useGbpPermissions()
  const phone = useIsMobile()
  const [month, setMonth] = useState(() => shiftMonth(currentMonth(), -1))
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [showOthers, setShowOthers] = useState(false)
  const [sheet, setSheet] = useState('')
  const asked = useRef('')   // the month on screen: a slow answer for another one is dropped

  const load = useCallback(async () => {
    asked.current = month
    setError('')
    try {
      const d = await api.getReviewBonus(month)
      if (asked.current === month) setData(d)
    } catch (e) {
      if (asked.current === month) setError(e?.message || 'The reviews could not be loaded.')
    }
  }, [month])
  useEffect(() => { setData(null); setNote(''); setShowOthers(false); load() }, [load])
  useOnMarketingRefresh(load)   // a quiet re-read: the month on screen stays

  async function run(fn, done = '') {
    setBusy(true)
    setNote('')
    try {
      const out = await fn()
      setNote(typeof done === 'function' ? done(out) : done)
      return true
    } catch (e) {
      setNote(e?.message || 'That did not work - please try again.')
      return false
    } finally {
      await load()
      setBusy(false)
    }
  }

  const decide = (review, m, status) => run(() => api.decideReviewBonus({ reviewId: review.id, employeeId: m.employeeId, status }))
  // Held on the row (one record); a refusal shows under the button.
  const remove = async (review) => {
    await api.deleteReviewBonusYelp(review.id)
    await load()
  }
  const sentText = (out) => (out?.lastError ? `Closed, but some emails did not go: ${out.lastError}` : 'The report was emailed.')
  const closeMonth = () => dialog.confirm(
    `Close ${monthText(month)} and email the report? A closed month cannot be reopened.${data?.undecided ? ` ${plural(data.undecided, 'mention')} not decided yet will wait for the next report.` : ''}`,
    { hold: true, confirmText: 'Close and Email', doneText: 'Closed', onConfirm: async () => { const out = await api.closeReviewBonus(month); setNote(sentText(out)); await load() } },
  )
  async function download() {
    await run(async () => {
      const blob = await api.exportReviewBonus(month)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `Review Bonus ${monthText(month).replace('/', '-')}.xlsx`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    })
  }

  const closed = data?.closed
  const unsent = closed ? closed.recipients.filter((e) => !closed.sent[e]) : []
  const canClose = perms.canEditListing && data && !closed && data.settings.startMonth && month >= data.settings.startMonth && month < currentMonth()

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <MarketingTabBar active="review-bonus" onNavigate={onNavigate} />
        <p style={{ fontSize: FS.body, color: C.gray500, marginTop: 16 }}>
          5-star Google and Yelp reviews that name a team member. Names are found by rules, and only the ones a person confirms count.
        </p>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <button type="button" className="secondary-btn" aria-label="Previous Month" onClick={() => setMonth(shiftMonth(month, -1))}><ChevronLeft size={14} /></button>
        <span style={{ fontSize: FS.title, fontWeight: 600, color: C.gray900, minWidth: 72, textAlign: 'center' }}>{monthText(month)}</span>
        <button type="button" className="secondary-btn" aria-label="Next Month" disabled={month >= currentMonth()} onClick={() => setMonth(shiftMonth(month, 1))}><ChevronRight size={14} /></button>
        <span style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap', marginLeft: phone ? 0 : 'auto' }}>
          {!closed && <NewButton items={[{ key: 'yelp', label: 'Yelp Review' }]} onPick={() => setSheet('yelp')} />}
          <button type="button" className="secondary-btn" style={btn} disabled={busy || !data} onClick={download}><Download size={14} />Download</button>
          {perms.canEditListing && <button type="button" className="secondary-btn" style={btn} disabled={busy || !data} onClick={() => run(() => api.sendMeReviewBonus(month), 'A copy was emailed to you.')}><Mail size={14} />Email Me a Copy</button>}
          {perms.canEditListing && <button type="button" className="secondary-btn" style={btn} onClick={() => setSheet('settings')}><Settings2 size={14} />Settings</button>}
          {canClose && <button type="button" className="primary-btn" style={btn} disabled={busy} onClick={closeMonth}>Close and Email</button>}
        </span>
      </div>

      {note && <div role="status" style={{ fontSize: FS.body, color: C.gray700, marginBottom: 12 }}>{note}</div>}
      {error && <ErrorBanner message={error} onRetry={load} />}
      {!data && !error && <SkeletonBlocks count={4} height={64} />}

      {data && (
        <>
          <p style={{ fontSize: FS.body, color: C.gray700, margin: '0 0 4px' }}>{summaryLine(data)}</p>
          <p style={{ fontSize: FS.body, color: C.gray500, margin: '0 0 4px' }}>
            Confirming a mention adds {money(data.settings.amountCents)} to that person's Time Sheet for the pay period of the review, at whichever location it was left. Undoing it takes the bonus back off.
          </p>
          {data.totals.length > 0 && (
            <p style={{ fontSize: FS.body, color: C.gray500, margin: '0 0 4px' }}>
              {data.totals.map((t) => `${t.name} ${t.mentions}${t.cents ? ` (${money(t.cents)})` : ''}`).join(', ')}
            </p>
          )}
          {closed && (
            <p style={{ fontSize: FS.body, color: C.gray500, margin: '0 0 4px' }}>
              Closed {formatPacificDateTime(closed.closedAt)}. Emailed to {plural(closed.recipients.length - unsent.length, 'person').replace('persons', 'people')}.
              {unsent.length > 0 && <span style={{ color: C.red600 }}> Not sent to {unsent.join(', ')}. </span>}
              {unsent.length > 0 && perms.canEditListing && <button type="button" className="secondary-btn" disabled={busy} onClick={() => run(() => api.sendReviewBonus(month), sentText)}>Send to Them</button>}
            </p>
          )}
          {!closed && !data.settings.startMonth && (
            <p style={{ fontSize: FS.body, color: C.amber700, margin: '0 0 4px' }}>
              Not started yet. {perms.canEditListing ? 'Set the first month, who is eligible and who gets the report in Settings.' : 'Someone with full Marketing access has to set it up.'}
            </p>
          )}
          {!closed && data.settings.startMonth && month < data.settings.startMonth && (
            <p style={{ fontSize: FS.body, color: C.gray500, margin: '0 0 4px' }}>The bonus starts {monthText(data.settings.startMonth)}.</p>
          )}
          {data.dropped.length > 0 && (
            <p style={{ fontSize: FS.body, color: C.red600, margin: '0 0 4px' }}>
              Left out, because the review is gone, changed to fewer stars, or its location no longer counts: {data.dropped.join('; ')}.
            </p>
          )}
          {data.lastSyncAt && !closed && <p style={{ fontSize: FS.label, color: C.gray500, margin: '0 0 12px' }}>Google reviews last synced {formatPacificDateTime(data.lastSyncAt)}.</p>}

          {data.rows.map((r) => <ReviewRow key={r.id} review={r} people={data.people} closed={closed} busy={busy} onDecide={decide} onRemove={remove} />)}
          {data.rows.length === 0 && (
            <p style={{ ...line, fontSize: FS.body, color: C.gray500, padding: '20px 0' }}>
              {closed ? 'No mentions were confirmed for this month.'
                : data.people.length ? 'No 5-star review names a team member in this month.'
                : perms.canEditListing ? 'No one is eligible yet, so there are no names to look for. Pick the departments or people who earn the bonus in Settings.'
                : 'No one is eligible yet, so there are no names to look for. Someone with full Marketing access picks who earns the bonus.'}
              {!closed && !data.people.length && perms.canEditListing && (
                <button type="button" className="secondary-btn" style={{ marginLeft: 12 }} onClick={() => setSheet('settings')}>Pick Who Is Eligible</button>
              )}
            </p>
          )}
          {data.others.length > 0 && (
            <div style={{ ...line, paddingTop: 12 }}>
              <button type="button" className="secondary-btn" onClick={() => setShowOthers((v) => !v)} aria-expanded={showOthers}>
                {showOthers ? 'Hide' : 'Show'} {plural(data.others.length, 'Other 5-Star Review')}
              </button>
              {showOthers && data.others.map((r) => <ReviewRow key={r.id} review={r} people={data.people} busy={busy} onDecide={decide} onRemove={remove} />)}
            </div>
          )}
        </>
      )}

      {sheet === 'yelp' && <AddYelpModal onClose={() => setSheet('')} onSaved={() => { setSheet(''); load() }} />}
      {sheet === 'settings' && <ReviewBonusSettings onClose={() => setSheet('')} onSaved={() => { setSheet(''); load() }} />}
    </div>
  )
}
