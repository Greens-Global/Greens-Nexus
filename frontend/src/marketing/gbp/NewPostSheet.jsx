import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api'
import { SkeletonBlocks, ErrorBanner } from '../../components/AsyncState'
import { FS } from '../../lib/typeScale'
import Modal from '../shared/Modal'
import { ALL_PROPERTIES } from '../shared/facilities'
import { C } from '../theme'
import { PostForm } from './GooglePostsTab'
import { announceGbpChange, errorText } from './useGbp'

// "+ New" > Google Post from any Marketing screen (12/09/2026: it used to
// leave the screen for Business Profile). A sheet over the page: pick the
// listing - the property picked in the filter bar leads - and write the post
// with Business Profile's own form (PostForm), so there is one way to post.
export default function NewPostSheet({ property = ALL_PROPERTIES, onClose }) {
  const [locations, setLocations] = useState(null)
  const [error, setError] = useState('')
  const [key, setKey] = useState('')
  const [dirty, setDirty] = useState(false)
  const [posted, setPosted] = useState('')
  const [round, setRound] = useState(0)

  useEffect(() => {
    let live = true
    api.getGbpLocations()
      .then((rows) => {
        if (!live) return
        const list = (rows || []).filter((l) => !l.excluded)
        setLocations(list)
        const lead = property !== ALL_PROPERTIES ? list.find((l) => l.place === property || l.facility === property) : null
        setKey((lead || list[0])?.key || '')
      })
      .catch((e) => { if (live) setError(errorText(e, 'The locations could not be loaded.')) })
    return () => { live = false }
  }, [property])

  const location = useMemo(() => (locations || []).find((l) => l.key === key) || null, [locations, key])
  const label = { fontSize: FS.label, fontWeight: 500, color: C.gray600, display: 'block', marginBottom: 4 }

  return (
    <Modal title="New Google Post" onClose={onClose} isDirty={dirty && !posted}>
      {error ? <ErrorBanner message={error} />
        : locations === null ? <SkeletonBlocks count={3} height={44} />
        : locations.length === 0 ? <p style={{ fontSize: FS.body, color: C.gray500 }}>No Google locations have synced yet.</p>
        : posted ? (
          <div>
            <p style={{ fontSize: FS.read, color: C.gray900, margin: '0 0 12px' }}>Posted to {posted}. It shows on the Google profile once Google has checked it.</p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="primary-btn" onClick={() => { setPosted(''); setRound((n) => n + 1) }}>Post Another</button>
              <button data-nx-keeps="" type="button" className="secondary-btn" onClick={onClose}>Done</button>
            </div>
          </div>
        ) : (
          <div>
            <label style={label} htmlFor="nx-new-post-location">Location</label>
            <select id="nx-new-post-location" className="form-select" value={key} onChange={(e) => setKey(e.target.value)}
                    disabled={dirty} title={dirty ? 'Clear the post to pick another location' : undefined}
                    style={{ width: '100%', marginBottom: 12 }}>
              {locations.map((l) => <option key={l.key} value={l.key}>{l.name}</option>)}
            </select>
            {location && (
              <PostForm key={`${location.key}-${round}`} location={location} onCancel={onClose} onDirty={setDirty}
                        onSaved={() => { setDirty(false); setPosted(location.name); announceGbpChange() }} />
            )}
          </div>
        )}
    </Modal>
  )
}
