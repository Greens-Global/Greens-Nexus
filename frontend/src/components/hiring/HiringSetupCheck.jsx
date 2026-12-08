// Hiring Setup (Neil, 12/08/2026: "there's a lot of stuff that's been built,
// but not correctly set up"). What hiring needs and does not have yet, read by
// hiring's own rules on the server (hiring_readiness.py): a department with no
// head (the final call falls to HR), a hiring company with no offer letter,
// roles with no interview questionnaire, and a role's own document (its NDA)
// that nobody in the packet signs for the company. Each line opens the place to fix it.
// One quiet sentence and hairline rows - no boxes, no counts in pills.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { SkeletonBlocks } from '../AsyncState';

const go = (sub) => window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'admin-console', sub } }));

function line(it) {
  const at = it.companyName ? ` at ${it.companyName}` : '';
  const roles = it.roles?.length ? ` (${it.roles.join(', ')})` : '';
  if (it.kind === 'department_head') {
    return {
      text: `${it.department || 'A role with no department'}${at} has no department head, so HR makes the final call on its hires${roles}.`,
      fix: 'Set a Head', sub: `companies:company-profile@${it.companyId}`,
    };
  }
  if (it.kind === 'document_signer') {
    return {
      text: `"${it.document}"${roles} has a signature spot for "${it.signer}", but nobody in the ${it.packet} packet${at} signs it - hires would wait until someone is added.`,
      fix: 'Open Hiring Documents', sub: `hiring:hiring-documents@${it.companyId}`,
    };
  }
  if (it.kind === 'offer_letter') {
    return { text: `${it.companyName || 'A company'} is hiring but has no offer letter to send.`, fix: 'Set Up Offer Letter', sub: `hiring:hiring-documents@${it.companyId}` };
  }
  return { text: `No interview questionnaire for these roles${at}${roles}, and there is no General one.`, fix: 'Open Questionnaires', sub: 'hiring:interview-questionnaires' };
}

export default function HiringSetupCheck() {
  const [items, setItems] = useState(null);
  const [failed, setFailed] = useState(false);
  const load = () => { setFailed(false); api.hiringSetupCheck().then(r => setItems(r.items || [])).catch(() => setFailed(true)); };
  useEffect(load, []);

  if (failed) {
    return (
      <div style={{ fontSize: 13, color: 'hsl(var(--color-red))' }}>
        Couldn&apos;t check the hiring setup. <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '2px 10px', marginLeft: 6 }} onClick={load}>Try Again</button>
      </div>
    );
  }
  if (items === null) return <SkeletonBlocks count={1} height={90} />;
  if (!items.length) return <div style={{ fontSize: 13, color: 'var(--muted)' }}>Everything hiring needs is set up.</div>;
  return (
    <div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        {items.length === 1 ? 'One thing' : `${items.length} things`} to set up before hiring runs by itself.
      </div>
      {items.map((it, i) => {
        const l = line(it);
        return (
          <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderTop: '1px solid var(--line)' }}>
            <span style={{ flex: 1, minWidth: 0, fontSize: 13 }}>{l.text}</span>
            <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '4px 12px', flexShrink: 0 }} onClick={() => go(l.sub)}>{l.fix}</button>
          </div>
        );
      })}
    </div>
  );
}
