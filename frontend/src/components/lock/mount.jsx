// The lock has a React root of its own, beside the app's: it is there before
// the app is drawn, and a screen that crashes does not take the lock with it.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import RootErrorBoundary from '../RootErrorBoundary';
import { lockState, onLockComputer } from '../../lib/screenLock';
import ScreenLock, { guardKeys } from './ScreenLock';

let root = null;
export function mountScreenLock() {
  if (root || (!onLockComputer() && !lockState().covered)) return;       // a phone, a tablet, no session: nothing is added to the page
  guardKeys();
  const el = document.createElement('div');
  el.id = 'nx-screen-lock';
  document.body.appendChild(el);
  // A press on the lock is not a press "outside" the menu or popup open behind it.
  ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'touchstart', 'focusin'].forEach((t) => el.addEventListener(t, (e) => e.stopPropagation()));
  root = createRoot(el);
  root.render(<StrictMode><RootErrorBoundary><ScreenLock /></RootErrorBoundary></StrictMode>);
}
