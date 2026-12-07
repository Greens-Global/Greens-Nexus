// The way from a record to its papers (Neil, 12/05/2026 - filing that follows
// the record): Documents, showing only the envelopes, documents and form
// entries about this job, property or person (lib/papersAbout.js). Drawn only
// for someone who has Documents - the library decides, row by row, what of it
// they see.
import { useRole } from '../contexts/RoleContext';
import { openPapers } from '../lib/papersAbout';
import { safeRef } from '../lib/recordKinds';

export default function PapersLink({ refKey, children = 'Open Its Papers in Documents', style }) {
  const { canAccessModule } = useRole() || {};
  const ref = safeRef(refKey || '');
  if (!ref || (canAccessModule && !canAccessModule('documents', 'administrator'))) return null;
  return (
    <button type="button" data-papers-link onClick={() => openPapers(ref)}
      style={{ border: 'none', background: 'none', padding: 0, fontFamily: 'inherit', fontSize: 'inherit', color: 'hsl(var(--color-blue))', cursor: 'pointer', textAlign: 'left', ...style }}>
      {children}
    </button>
  );
}
