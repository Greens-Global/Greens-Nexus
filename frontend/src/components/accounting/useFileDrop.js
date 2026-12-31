import { useRef, useState } from 'react';

// A file dropped anywhere on a surface (Neil, 12/31/2026: "make it where we
// can drag and drop the pdf and excel in as well"). Spread `props` on the
// surface and `style` over its own: a dashed green edge says it will be taken.
// The browser opens a dropped file in place of the app when nobody takes it,
// so the surface always swallows the drop, even when `on` is false.
export function useFileDrop(onFile, on = true) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);                 // enter and leave also fire on every child passed over
  const has = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const end = () => { depth.current = 0; setOver(false); };
  return {
    over: on && over,
    style: on && over ? { outline: '2px dashed var(--wk-brand, #2b45e1)', outlineOffset: 4, borderRadius: 8 } : null,
    props: {
      onDragEnter: (e) => { if (!has(e)) return; e.preventDefault(); depth.current += 1; setOver(true); },
      onDragOver: (e) => { if (has(e)) { e.preventDefault(); e.dataTransfer.dropEffect = on ? 'copy' : 'none'; } },
      onDragLeave: (e) => { if (!has(e)) return; depth.current -= 1; if (depth.current <= 0) end(); },
      onDrop: (e) => {
        if (!has(e)) return;
        e.preventDefault(); e.stopPropagation();
        end();
        const file = e.dataTransfer.files?.[0];
        if (on && file) onFile(file);
      },
    },
  };
}
