import { useState } from 'react'
import { ArrowRight } from 'lucide-react'
import CampaignTable from './CampaignTable'
import Modal from '../shared/Modal'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'

export default function TopCampaignsCard({ campaigns, onToggleStatus, onOpen }) {
  const [showAll, setShowAll] = useState(false)
  const top5 = [...campaigns].sort((a, b) => b.spend - a.spend).slice(0, 5)

  return (
    <div className="mktg-card" style={{ paddingTop: 16, height: '100%', display: 'flex', flexDirection: 'column' }}>
      <h3 style={{ fontSize: FS.title, fontWeight: 600, color: C.gray900, margin: '0 0 12px' }}>Top Campaigns</h3>
      <div style={{ flex: 1 }}>
        <CampaignTable campaigns={top5} onToggleStatus={onToggleStatus} onOpen={onOpen} showStatus={false} />
      </div>
      <button
        onClick={() => setShowAll(true)}
        style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13, fontWeight: 500, color: C.emerald600, marginTop: 12 }}
        onMouseEnter={(e) => (e.currentTarget.style.color = C.emerald700)}
        onMouseLeave={(e) => (e.currentTarget.style.color = C.emerald600)}
      >
        View All Campaigns
        <ArrowRight size={13} />
      </button>

      {showAll && (
        <Modal title={`All Campaigns (${campaigns.length})`} onClose={() => setShowAll(false)} width="max-w-4xl">
          <CampaignTable campaigns={campaigns} onToggleStatus={onToggleStatus} onOpen={onOpen} searchable />
        </Modal>
      )}
    </div>
  )
}
