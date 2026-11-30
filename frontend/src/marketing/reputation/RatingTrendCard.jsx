import { useMemo } from 'react'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { formatYearMonthFromDate } from '../shared/utils'
import { ratingTrend } from './aggregate'
import { C } from '../theme'

function tip({ total, count, monthRating }) {
  const month = count ? `${count} that month, ${monthRating.toFixed(1)} avg` : 'none that month'
  return `${total.toLocaleString('en-US')} review${total === 1 ? '' : 's'} (${month})`
}

// `reviews` is every review up to now; `shown` limits the months drawn.
export default function RatingTrendCard({ reviews, shown = null }) {
  const data = useMemo(() => ratingTrend(reviews, shown).map((d) => {
    const [y, m] = d.month.split('-').map(Number)
    return { ...d, label: formatYearMonthFromDate(new Date(Date.UTC(y, m - 1, 1))) }
  }), [reviews, shown])
  const inView = data.reduce((a, d) => a + d.count, 0)
  // 3-5 stars reads best; a lower rating widens it so the line is never cut off.
  const floor = data.length ? Math.min(3, Math.floor(Math.min(...data.map((d) => d.rating)))) : 3
  const ticks = Array.from({ length: 6 - floor }, (_, i) => floor + i)

  return (
    <div style={{ borderRadius: 12, border: '1px solid ' + C.gray200, background: C.white, padding: 16, boxShadow: '0 1px 2px 0 rgba(0,0,0,0.05)', height: '100%' }}>
      <h3 style={{ fontSize: 13, fontWeight: 600, color: C.gray900, marginBottom: 8 }}>Rating Trend</h3>
      {data.length === 0 ? (
        <div style={{ color: C.gray400, fontSize: 13, padding: '32px 0', textAlign: 'center' }}>No reviews in this view.</div>
      ) : (
        <ResponsiveContainer width="100%" height={140}>
          <LineChart data={data} margin={{ top: 6, right: 6, left: -28, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#eef0f3" />
            <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#9ca3af' }} axisLine={false} tickLine={false} />
            <YAxis domain={[floor, 5]} ticks={ticks} tick={{ fontSize: 11, fill: '#9ca3af' }} axisLine={false} tickLine={false} />
            <Tooltip
              formatter={(v, _name, item) => [`${Number(v).toFixed(2)} from ${tip(item.payload)}`, 'Rating']}
              contentStyle={{ fontSize: 12, borderRadius: 8, border: '1px solid #e5e7eb' }}
            />
            <Line type="linear" dataKey="rating" stroke="#f59e0b" strokeWidth={2} dot={{ r: 2.5 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      )}
      {data.length > 0 && <p style={{ fontSize: 11, color: C.gray400, marginTop: 6 }}>Overall rating at each month's end, from every review so far. {inView.toLocaleString('en-US')} new review{inView === 1 ? '' : 's'} in {data.length === 1 ? 'this month' : `these ${data.length} months`}.</p>}
    </div>
  )
}
