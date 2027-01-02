// The installed app on an iPhone, held upright, uses the whole screen.
//
// Without `viewport-fit=cover` iOS keeps the page above the home bar and every
// env(safe-area-inset-*) in the CSS reads 0: the bottom bar stood on an empty
// strip, and the room the sheets and bars already leave was never used (phone
// review, 01/01/2027). Upright only: sideways, the notch is at the side, and
// iOS's own margins there are what keeps popups and tables out from under it.
// In a browser tab, and on everything that is not an iPhone, nothing changes.
const BASE = 'width=device-width, initial-scale=1.0';

export function viewportContent({ installed, portrait }) {
  return installed && portrait ? `${BASE}, viewport-fit=cover` : BASE;
}

export function watchViewportFit() {
  const meta = document.querySelector('meta[name="viewport"]');
  // navigator.standalone exists only in iOS, and is true only for the installed app.
  if (!meta || window.navigator.standalone !== true) return () => {};
  const upright = window.matchMedia('(orientation: portrait)');
  const set = () => { meta.content = viewportContent({ installed: true, portrait: upright.matches }); };
  set();
  upright.addEventListener('change', set);
  return () => upright.removeEventListener('change', set);
}
