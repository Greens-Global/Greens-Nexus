// The red "Service is reconnecting" bar's extra words - see outsideFeed.js.
import { useOutsideStatus } from './outsideFeed';

/** Inline in the red bar: nothing at all when there is nothing to say. */
export default function OutsideStatus({ active }) {
  const words = useOutsideStatus(active);
  if (!active || !words) return null;
  return <span style={{ fontWeight: 600, marginLeft: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{words}</span>;
}
