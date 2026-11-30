import { useContext, useEffect, useRef, useState } from 'react'
import { Settings2, ChevronDown, Megaphone, PenSquare, Wallet, Target, MapPin, Share2, Camera } from 'lucide-react'
import { MarketingLive } from './liveContext'
import { tabAvailable } from './samples'
import { C, FONT } from '../theme'

const QUICK_ACTIONS = [
  { key: 'create-campaign', label: 'Create Campaign', icon: Megaphone, tab: 'google-ads', action: 'create-campaign' },
  { key: 'edit-campaign', label: 'Edit Campaign', icon: PenSquare, tab: 'google-ads', action: 'edit-campaign' },
  { key: 'set-budget', label: 'Set Budget', icon: Wallet, tab: 'google-ads', action: 'set-budget' },
  { key: 'set-goals', label: 'Set Goals', icon: Target, tab: 'insights', action: 'set-goals' },
  { key: 'google-posts', label: 'Google Posts', icon: MapPin, tab: 'listings', action: 'google-posts' },
  { key: 'facebook-posts', label: 'Facebook Posts', icon: Share2, tab: 'listings', action: 'facebook-posts', sampleOnly: true },
  { key: 'instagram-posts', label: 'Instagram Posts', icon: Camera, tab: 'listings', action: 'instagram-posts', sampleOnly: true },
].filter((a) => tabAvailable(a.tab))

export default function ManageButton({ onNavigate }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  // Facebook and Instagram exist only on the sample Business Profile page.
  const live = useContext(MarketingLive)
  const actions = QUICK_ACTIONS.filter((a) => !(live.gbp && a.sampleOnly))

  useEffect(() => {
    function onClick(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [])

  return (
    <div style={{ position: 'relative', fontFamily: FONT }} ref={ref}>
      {/* The one Manage button Nexus uses everywhere (Neil, Sep 22): the
          Links page's green primary button with the sliders-cog icon. */}
      <button className="primary-btn" onClick={() => setOpen((o) => !o)}>
        <Settings2 size={14} />
        Manage
        <ChevronDown
          size={13}
          style={{ opacity: 0.75, transition: 'transform .15s', transform: open ? 'rotate(180deg)' : 'none' }}
        />
      </button>

      {open && (
        <div
          style={{
            position: 'absolute',
            right: 0,
            marginTop: 8,
            width: 240,
            borderRadius: 12,
            border: '1px solid ' + C.gray200,
            background: C.white,
            boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -4px rgba(0,0,0,0.1)',
            zIndex: 30,
            padding: 6,
          }}
        >
          <div
            style={{
              padding: '6px 10px',
              fontSize: 11,
              fontWeight: 600,
              textTransform: 'uppercase',
              letterSpacing: '0.025em',
              color: C.gray400,
            }}
          >
            Quick Actions
          </div>
          {actions.map((a) => {
            const Icon = a.icon
            return (
              <button
                key={a.key}
                onClick={() => {
                  onNavigate(a.tab, a.action)
                  setOpen(false)
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  textAlign: 'left',
                  padding: '8px 10px',
                  borderRadius: 8,
                  fontSize: 13,
                  color: C.gray600,
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                }}
              >
                <Icon size={15} color={C.gray400} />
                {a.label}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
