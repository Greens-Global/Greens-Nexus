// The dev site's browser tab (Neil, 12/21/2026): "DEV · Nexus" with a blue
// icon, so a dev tab is never taken for production among several Nexus tabs.
// Anything that retitles the page later (Act As, a recorder's flash) gets the
// mark put back. Returns the undo.
import devIcon from '../assets/favicon-dev.png';

const MARK = 'DEV · ';
export const devTitle = (title) => (title.includes(MARK) ? title : MARK + title);

export function markDevTab() {
  const plainTitle = document.title;
  const icon = document.querySelector('link[rel="icon"]');
  const plainIcon = icon?.getAttribute('href');
  icon?.setAttribute('href', devIcon);
  const apply = () => {
    const next = devTitle(document.title);
    if (next !== document.title) document.title = next;
  };
  apply();
  const titleEl = document.querySelector('title');
  const mo = titleEl ? new MutationObserver(apply) : null;
  mo?.observe(titleEl, { childList: true, characterData: true, subtree: true });
  return () => {
    mo?.disconnect();
    document.title = plainTitle;
    if (plainIcon) icon.setAttribute('href', plainIcon);
  };
}
