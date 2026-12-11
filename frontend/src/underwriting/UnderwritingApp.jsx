// Underwriting (Neil, 12/08/2026, docs/Underwriting.md): where an
// acquisition or a change to a property is planned first. Three places in
// the module's header - Deals, Compare and the Library - and an open deal,
// whose own tabs take the header while it is open.
//
// The address is the place: `uw-deals` | `uw-compare` | `uw-library`, or
// `d:<dealId>:<tab>` for an open deal, so a deal's tab can be linked to.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Briefcase, Columns3, Library, X } from 'lucide-react';
import { api } from '../api';
import ModuleTabs from '../components/ModuleTabs';
import { LoadingState } from '../components/AsyncState';
import { FS } from '../lib/typeScale';
import DealsPage from './DealsPage';
import DealWorkspace from './DealWorkspace';
import ComparePage from './ComparePage';
import LibraryPage from './LibraryPage';
import { BODY, ERR, dealSub, parseSub, problemOf } from './lib';
import './uw.css';

const TABS = [
  { key: 'uw-deals', label: 'Deals', Icon: Briefcase },
  { key: 'uw-compare', label: 'Compare', Icon: Columns3 },
  { key: 'uw-library', label: 'Library', Icon: Library },
];

function Toast({ toast, onClose }) {
  if (!toast) return null;
  return (
    <div role={toast.kind === 'error' ? 'alert' : 'status'}
      style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', zIndex: 4600, display: 'flex', alignItems: 'center', gap: 10,
        background: toast.kind === 'error' ? 'hsl(var(--color-red-solid))' : 'hsl(var(--color-green-solid))', color: '#fff', borderRadius: 10,
        padding: '10px 10px 10px 18px', fontSize: FS.body, fontWeight: 600, boxShadow: 'var(--shadow-menu)', maxWidth: 'min(560px, calc(100vw - 32px))' }}>
      <span style={{ flex: 1 }}>{toast.msg}</span>
      <button type="button" aria-label="Dismiss" onClick={onClose}
        style={{ background: 'rgba(255,255,255,0.18)', border: 0, color: '#fff', borderRadius: 6, width: 22, height: 22, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}>
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

export default function UnderwritingApp({ activeSub, onSubChange }) {
  const [me, setMe] = useState(null);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState(null);
  const timer = useRef(null);
  const show = useCallback((msg, kind) => {
    clearTimeout(timer.current);
    setToast({ msg, kind });
    timer.current = setTimeout(() => setToast(null), kind === 'error' ? Math.max(9000, String(msg || '').length * 70) : 4000);
  }, []);
  const toastOk = useCallback((msg) => show(msg, 'ok'), [show]);
  const toastErr = useCallback((msg) => show(msg, 'error'), [show]);
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    let on = true;
    api.uwMe().then((d) => { if (on) setMe(d); }).catch((e) => { if (on) setErr(problemOf(e, 'Could not open Underwriting.')); });
    return () => { on = false; };
  }, []);

  const at = parseSub(activeSub);
  const go = useCallback((sub) => onSubChange?.(sub), [onSubChange]);
  const openDeal = useCallback((id, tab) => go(dealSub(id, tab)), [go]);

  if (err) return <div className="uw-page" style={{ ...ERR, padding: '24px 4px' }}>{err}</div>;
  if (!me) return <div className="uw-page"><ModuleTabs tabs={TABS} active={at.page || 'uw-deals'} onChange={go} /><LoadingState label="Opening Underwriting" /></div>;

  return (
    <div className="uw-page" style={BODY}>
      {at.dealId ? (
        <DealWorkspace key={at.dealId} dealId={at.dealId} tab={at.tab} me={me} toastOk={toastOk} toastErr={toastErr}
          onTab={(tab) => go(dealSub(at.dealId, tab))} onClose={() => go('uw-deals')} onOpenLibrary={() => go('uw-library')} />
      ) : (
        <>
          <ModuleTabs tabs={TABS} active={at.page} onChange={go} />
          {at.page === 'uw-deals' && <DealsPage me={me} onOpen={openDeal} toastOk={toastOk} toastErr={toastErr} startNew={!!at.fresh} onStarted={() => go('uw-deals')} />}
          {at.page === 'uw-compare' && <ComparePage onOpen={openDeal} />}
          {at.page === 'uw-library' && <LibraryPage me={me} toastOk={toastOk} toastErr={toastErr} />}
        </>
      )}
      <Toast toast={toast} onClose={() => setToast(null)} />
    </div>
  );
}
