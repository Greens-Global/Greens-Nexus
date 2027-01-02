// The lock has a React root of its own, beside the app's: it is there before
// the app is drawn, and a screen that crashes does not take the lock with it.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import RootErrorBoundary from '../RootErrorBoundary';
import { lockState } from '../../lib/screenLock';
import ScreenLock from './ScreenLock';

let root = null;
export function mountScreenLock() {
  const { usable, covered } = lockState();
  if (root || (!usable && !covered)) return;       // a phone, a tablet, no session: nothing is added to the page
  const el = document.createElement('div');
  el.id = 'nx-screen-lock';
  document.body.appendChild(el);
  root = createRoot(el);
  root.render(<StrictMode><RootErrorBoundary><ScreenLock /></RootErrorBoundary></StrictMode>);
}
