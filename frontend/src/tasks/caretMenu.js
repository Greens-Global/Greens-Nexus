// Where a list opened by typing (@ a person, [[ a record, / a block) goes:
// beside the caret, in what can be SEEN (the visual viewport), not the window.
// On a phone the keyboard covers the bottom of the window and the list used to
// open under it. Below the caret when it fits there, else on the side with
// more room, never taller than that room. Notes' editor and the task and
// ticket boxes (RichDescription.jsx) share it. Null while there is no caret.
import { readVisualViewport } from '../lib/useVisualViewport';

export function caretMenuPos(editor, from, width, height) {
  try {
    const c = editor.view.coordsAtPos(Math.min(from, editor.state.doc.content.size));
    const vp = readVisualViewport();
    const vTop = vp ? vp.top : 0;
    const vBottom = vp ? vp.top + vp.height - (vp.clear || 0) : window.innerHeight;
    const below = vBottom - c.bottom - 8, above = c.top - vTop - 8;
    const down = height <= below || below >= above;
    const mh = Math.min(height, Math.max(88, down ? below : above));
    return {
      left: Math.max(8, Math.min(c.left, window.innerWidth - width - 8)),
      top: down ? c.bottom + 6 : Math.max(vTop + 8, c.top - mh - 6),
      width, maxHeight: mh < height ? mh : undefined,
    };
  } catch { return null; }
}
