import { useState } from 'react'
import { ArrowRight, ArrowUpDown, Search } from 'lucide-react'
import { formatNumber, formatPercent } from '../shared/utils'
import { FS } from '../../lib/typeScale'
import { useMoney } from './format'
import { useSortable } from '../shared/useSortable'
import Modal from '../shared/Modal'
import { C } from '../theme'

function ctr(r) {
  return r.impressions > 0 ? (r.clicks / r.impressions) * 100 : 0
}
function costPerConv(r) {
  return r.conversions > 0 ? r.spend / r.conversions : 0
}

function getValue(r, key) {
  switch (key) {
    case 'keyword':
      return r.keyword
    case 'clicks':
      return r.clicks
    case 'ctr':
      return ctr(r)
    case 'conversions':
      return r.conversions
    case 'costPerConv':
      return costPerConv(r)
  }
}

const columns = [
  { key: 'keyword', label: 'Keyword' },
  { key: 'clicks', label: 'Clicks' },
  { key: 'ctr', label: 'CTR' },
  { key: 'conversions', label: 'Conv.' },
  { key: 'costPerConv', label: 'Cost/Conv' },
]

const td = { padding: '10px', color: C.gray700, whiteSpace: 'nowrap' }

function KeywordTable({ rows, searchable }) {
  const money = useMoney()
  const [query, setQuery] = useState('')
  const { sorted, sortKey, sortDir, toggleSort } = useSortable(rows, getValue, 'clicks')
  const filtered = searchable && query.trim()
    ? sorted.filter((r) => r.keyword.toLowerCase().includes(query.trim().toLowerCase()))
    : sorted

  return (
    <div>
      {searchable && (
        <div style={{ position: 'relative', marginBottom: 12 }}>
          <Search size={14} color={C.gray400} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)' }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search keywords..."
            style={{ width: '100%', padding: '8px 12px 8px 36px', borderRadius: 8, border: '1px solid ' + C.gray200, fontSize: 13 }}
          />
        </div>
      )}
      <div className="mktg-hscroll" style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid ' + C.gray100, color: C.gray500, fontSize: FS.label }}>
              {columns.map((col, i) => (
                <th key={col.key} style={{ textAlign: 'left', fontWeight: 400, padding: '8px 10px', paddingLeft: i === 0 ? 0 : 10, whiteSpace: 'nowrap' }}>
                  <button
                    onClick={() => toggleSort(col.key)}
                    style={{ display: 'flex', alignItems: 'center', gap: 4, color: sortKey === col.key ? C.gray700 : 'inherit' }}
                  >
                    {col.label}
                    <ArrowUpDown
                      size={10}
                      style={{
                        transition: 'transform .15s',
                        opacity: sortKey === col.key ? 1 : 0.3,
                        transform: sortKey === col.key && sortDir === 'asc' ? 'rotate(180deg)' : 'none',
                      }}
                    />
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((r) => (
              <tr
                key={r.keyword}
                style={{ borderBottom: '1px solid ' + C.gray100 }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(249,250,251,0.6)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <td style={{ ...td, paddingLeft: 0, fontWeight: 500, color: C.gray900 }}>{r.keyword}</td>
                <td style={td}>{formatNumber(r.clicks)}</td>
                <td style={td}>{formatPercent(ctr(r))}</td>
                <td style={{ ...td, color: C.emerald600, fontWeight: 500 }}>{formatNumber(r.conversions)}</td>
                <td style={td}>{money(costPerConv(r))}</td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={columns.length} style={{ textAlign: 'center', color: C.gray400, padding: '24px 0' }}>
                  No keywords match your search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export default function KeywordPerformanceCard({ rows }) {
  const [showAll, setShowAll] = useState(false)
  const top5 = [...rows].sort((a, b) => b.clicks - a.clicks).slice(0, 5)

  return (
    <div className="mktg-card" style={{ paddingTop: 16, height: '100%', display: 'flex', flexDirection: 'column' }}>
      <h3 style={{ fontSize: FS.title, fontWeight: 600, color: C.gray900, margin: '0 0 4px' }}>Keyword Performance (Top 5)</h3>
      {/* keyword_view has no Performance Max or Display rows (12/09/2026). */}
      <p style={{ fontSize: FS.label, color: C.gray500, margin: '0 0 12px' }}>
        Search campaigns only - Performance Max and Display campaigns have no keywords, so these total less than the campaigns do.
      </p>
      <div style={{ flex: 1 }}>
        <KeywordTable rows={top5} />
      </div>
      <button
        onClick={() => setShowAll(true)}
        style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13, fontWeight: 500, color: C.emerald600, marginTop: 12 }}
        onMouseEnter={(e) => (e.currentTarget.style.color = C.emerald700)}
        onMouseLeave={(e) => (e.currentTarget.style.color = C.emerald600)}
      >
        View All Keywords
        <ArrowRight size={13} />
      </button>

      {showAll && (
        <Modal title={`All Keywords (${rows.length})`} onClose={() => setShowAll(false)} width="max-w-3xl">
          <KeywordTable rows={rows} searchable />
        </Modal>
      )}
    </div>
  )
}
