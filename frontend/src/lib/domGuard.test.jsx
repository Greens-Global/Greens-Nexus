import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installDomGuard } from './domGuard';

const { insertBefore, removeChild } = Node.prototype;
const restore = () => {
  Object.assign(Node.prototype, { insertBefore, removeChild });
  delete Node.prototype.__nxDomGuard;
};

// What a translator does: every text node replaced by <font><font>words</font></font>.
function translate(root) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (walk.nextNode()) texts.push(walk.currentNode);
  texts.forEach((t) => {
    const outer = document.createElement('font');
    outer.appendChild(document.createElement('font')).textContent = t.nodeValue;
    t.parentNode.replaceChild(outer, t);
  });
}

// A clock card: a warning that comes in before bare text, and bare text that goes.
const Card = ({ out }) => (
  <div>{out && <b>Clocked Out</b>}Punched at {out ? null : 'nine'}<i>end</i></div>
);

describe('a translated page', () => {
  let host, root;
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => root.render(<Card out={false} />));
    translate(host);
  });
  afterEach(() => { try { act(() => root.unmount()); } catch { /* the crash case */ } host.remove(); restore(); vi.restoreAllMocks(); });

  it('breaks React without the guard', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let err = null;
    try { act(() => root.render(<Card out />)); } catch (e) { err = e; }
    // React throws one error, or an AggregateError of them.
    expect((err?.errors || [err]).map((e) => e?.name)).toContain('NotFoundError');
  });

  it('keeps the screen up with it', () => {
    installDomGuard();
    expect(() => act(() => root.render(<Card out />))).not.toThrow();
    expect(host.textContent).toContain('Clocked Out');
    expect(() => act(() => root.render(<Card out={false} />))).not.toThrow();
    expect(host.textContent).not.toContain('Clocked Out');
  });
});

describe('the guard itself', () => {
  beforeEach(() => installDomGuard());
  afterEach(restore);
  it('leaves ordinary calls alone and places a wrapped one beside its wrapper', () => {
    const p = document.createElement('p');
    p.innerHTML = '<a></a><u><s></s></u>';
    const n = document.createElement('i');
    p.insertBefore(n, p.querySelector('s'));
    expect(p.innerHTML).toBe('<a></a><i></i><u><s></s></u>');
    p.removeChild(p.querySelector('s'));
    p.removeChild(n);
    expect(p.innerHTML).toBe('<a></a><u></u>');
    const stranger = document.createElement('b');
    expect(p.removeChild(stranger)).toBe(stranger);
  });
});
