// The computer's menus for the phone's one Menu sheet: the SAME items, with a
// check where the bar shows a tick and no keyboard hint a phone cannot use
// (so Help, which is only Keyboard Shortcuts, is left out).
const noKeys = (label) => String(label).replace(/\s*\((?:Ctrl|Cmd|Alt|Shift|⌘|⌥)[^)]*\)$/, '');
export const phoneMenus = (menus) => (menus || []).filter((m) => m && m.label !== 'Help').map((m) => ({
  label: m.label,
  items: (m.items || []).filter(Boolean).map((it) => (it === '-' ? it : { ...it, label: noKeys(it.label), checked: it.checked ?? it.active })),
}));
