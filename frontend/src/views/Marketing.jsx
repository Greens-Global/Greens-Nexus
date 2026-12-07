import MarketingApp from '../marketing/Marketing';

// The Marketing module is a 1:1 port of the standalone "Marketing Module Nexus"
// app (Ad Performance / Reputation / Insights / Business Profile / Review Bonus).
// It owns its own in-page tab bar, so the Nexus sidebar just opens it. The
// address-bar sub (/marketing/marketing-listings) only picks the tab it opens
// on - the Google sign-in comes back to Business Profile that way. Each tab
// writes its own sub back.
export default function Marketing({ activeSub, onSubChange }) {
  return <MarketingApp activeSub={activeSub} onSubChange={onSubChange} />;
}
