import { Pencil, Megaphone, Tag, CalendarDays } from 'lucide-react'
import NewButton from '../../components/NewButton'
import { formatDateLabel } from '../shared/utils'
import { C } from '../theme'

// The sample posts read like the real list (gbp/GooglePostsTab): one row per
// post, hairlines between, the type and the state as plain words on the post's
// own line - no card per post (Neil, 11/17/2026).
const TYPE_LABEL = { OFFER: 'Offer', EVENT: 'Event', STANDARD: 'Standard' }
const TYPE_ICON = { OFFER: Tag, EVENT: CalendarDays, STANDARD: Megaphone }

const btn = {
  display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 10px', borderRadius: 6,
  border: '1px solid ' + C.gray200, fontSize: 12, fontWeight: 500, color: C.gray600, background: C.white, cursor: 'pointer',
}

function PostRow({ p, showFacility, onEditClick }) {
  const Icon = TYPE_ICON[p.type] || Megaphone
  const live = p.status === 'LIVE'
  return (
    <div style={{ display: 'flex', gap: 12, borderTop: '1px solid ' + C.gray100, padding: '12px 0' }}>
      {p.imageUrl
        ? <img src={p.imageUrl} alt="" style={{ width: 96, height: 72, objectFit: 'cover', borderRadius: 6, flexShrink: 0, background: C.gray100 }} />
        : <div style={{ width: 96, height: 72, borderRadius: 6, flexShrink: 0, background: C.gray100, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.gray400 }}><Icon size={20} /></div>}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 500, color: live ? C.emerald700 : C.gray500 }}>{live ? 'Live' : 'Expired'}</span>
          <span style={{ color: C.gray500 }}>{TYPE_LABEL[p.type]}</span>
          {showFacility && <span style={{ color: C.gray500 }}>{p.facility}</span>}
          <span style={{ color: C.gray400 }}>
            Posted {formatDateLabel(p.createdDate)} - {live ? 'expires' : 'expired'} {formatDateLabel(p.expiresDate)}
          </span>
          {p.ctaLabel && <span style={{ color: C.gray500 }}>&middot; {p.ctaLabel} button</span>}
        </div>
        <p style={{ fontSize: 13, color: C.gray700, margin: 0 }}>{p.text}</p>
        <div style={{ marginTop: 8 }}>
          <button onClick={() => onEditClick(p)} style={btn}><Pencil size={12} />Edit</button>
        </div>
      </div>
    </div>
  )
}

export default function GbpPostsCard({ posts, showFacility, onAddClick, onEditClick }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, gap: 12 }}>
        <p style={{ fontSize: 12, color: C.gray500 }}>Google Posts appear directly on your listing and typically expire after 1-2 weeks.</p>
        <NewButton items={[{ key: 'post', label: 'Post' }]} onPick={onAddClick} />
      </div>
      <div style={{ maxHeight: 520, overflowY: 'auto' }}>
        {posts.map((p) => <PostRow key={p.id} p={p} showFacility={showFacility} onEditClick={onEditClick} />)}
        {posts.length === 0 && <div style={{ color: C.gray400, padding: '16px 0', fontSize: 13 }}>No posts yet.</div>}
      </div>
    </div>
  )
}
