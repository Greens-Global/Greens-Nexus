// The browser tab while acting as someone (Neil, 12/02/2026): the page's
// title with "Acting As <name> - " in front, never twice
// (components/ActAsBar.jsx).
const TITLE_PREFIX = 'Acting As ';

export function titleFor(name, title) {
  const prefix = `${TITLE_PREFIX}${name} - `;
  return title.startsWith(prefix) ? title : `${prefix}${title}`;
}
