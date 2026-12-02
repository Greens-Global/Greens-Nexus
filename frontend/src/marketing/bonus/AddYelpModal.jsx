import { useEffect, useState } from 'react'
import { api } from '../../api'
import { DateField } from '../../tasks/components'
import { FS } from '../../lib/typeScale'
import Modal from '../shared/Modal'
import { C } from '../theme'

const label = { display: 'block', fontSize: FS.label, fontWeight: 600, color: C.gray600, margin: '0 0 4px' }
const field = { marginBottom: 14 }

// Yelp has no feed Nexus can read in full, so a review is copied in by hand.
export default function AddYelpModal({ onClose, onSaved }) {
  const [places, setPlaces] = useState([])
  const [f, setF] = useState({ locationId: '', date: '', reviewer: '', text: '', url: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }))
  useEffect(() => { api.getReviewBonusLocations().then(setPlaces).catch((e) => setError(e?.message || 'The locations could not be loaded.')) }, [])

  async function save() {
    setBusy(true)
    setError('')
    try {
      await api.addReviewBonusYelp(f)
      onSaved()
    } catch (e) {
      setError(e?.message || 'The review could not be saved.')
      setBusy(false)
    }
  }
  const ready = f.locationId && f.date && f.text.trim()

  return (
    <Modal title="Yelp Review" onClose={onClose} isDirty={Object.values(f).some(Boolean)} onSave={ready ? save : undefined}>
      <p style={{ fontSize: FS.body, color: C.gray500, margin: '0 0 14px' }}>Only 5-star reviews count. Copy the words exactly as they are on Yelp.</p>
      <div style={field}>
        <label style={label} htmlFor="rb-place">Location</label>
        <select id="rb-place" className="form-input" value={f.locationId} onChange={(e) => set('locationId', e.target.value)}>
          <option value="">Pick a location</option>
          {places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>
      <div style={field}><span style={label}>Review Date</span><DateField value={f.date} onChange={(v) => set('date', v || '')} placeholder="MM/DD/YYYY" title="Review Date" /></div>
      <div style={field}>
        <label style={label} htmlFor="rb-who">Reviewer</label>
        <input id="rb-who" className="form-input" value={f.reviewer} onChange={(e) => set('reviewer', e.target.value)} />
      </div>
      <div className="nx-fill" style={{ ...field, display: 'flex', flexDirection: 'column' }}>
        <label style={label} htmlFor="rb-text">Review</label>
        <textarea id="rb-text" className="form-input" value={f.text} onChange={(e) => set('text', e.target.value)} style={{ flex: 1, minHeight: 120 }} />
      </div>
      <div style={field}>
        <label style={label} htmlFor="rb-url">Link to the Review</label>
        <input id="rb-url" className="form-input" value={f.url} placeholder="https://www.yelp.com/..." onChange={(e) => set('url', e.target.value)} />
      </div>
      {error && <div role="alert" style={{ fontSize: FS.body, color: C.red600 }}>{error}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
        <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="primary-btn" disabled={!ready || busy} onClick={save}>{busy ? 'Saving...' : 'Save Review'}</button>
      </div>
    </Modal>
  )
}
