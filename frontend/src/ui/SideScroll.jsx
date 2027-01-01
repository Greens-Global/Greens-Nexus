// A table wider than a phone scrolls sideways in its own box. Without one it
// is simply cut: the page itself never moves sideways at 900px and under
// (style.css .viewport), so a last column - and the button in it - could not
// be reached at all (phone review, 01/01/2027). On a computer this box is not
// there (display: contents), so nothing about the layout changes.
import { useIsMobile } from '../lib/useIsMobile';
import { PHONE_QUERY } from '../lib/keys';

const scrolls = { overflowX: 'auto', maxWidth: '100%', minWidth: 0, WebkitOverflowScrolling: 'touch', overscrollBehaviorX: 'contain' };

export default function SideScroll({ children }) {
  const phone = useIsMobile(PHONE_QUERY);
  return <div data-side-scroll={phone ? '' : undefined} style={phone ? scrolls : { display: 'contents' }}>{children}</div>;
}
