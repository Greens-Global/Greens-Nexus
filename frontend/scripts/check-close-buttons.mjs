// Every X that closes something is NAMED Close (Neil, 12/22/2026: a popup
// closed with typed work in it and nothing asked). The app-wide guard
// (src/lib/dialogGuard.js) knows a close button by its name, and so does a
// screen reader; an X with no aria-label is invisible to both, and closing with
// it loses work without a word.
//
// Fails on an icon-only <button> that draws an <X> and whose onClick closes
// (onClose, onCancel, requestClose, guard.requestClose, setOpen(false) ...).
import { parse } from '@babel/parser';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const CLOSES = /^(onClose|onCancel|requestClose|\w+\.requestClose|close|tryClose|\(\) => \(?(onClose|onCancel|close|requestClose)\b.*|\(\) => set(Open|Show|Editing)\w*\((null|false)\))$/;

function* files(dir) {
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) yield* files(p);
    else if (/\.jsx$/.test(f.name) && !/\.(test|testkit)\.jsx$/.test(f.name)) yield p;
  }
}

const bad = [];
for (const path of files(SRC)) {
  const src = readFileSync(path, 'utf8');
  if (!src.includes('<X')) continue;
  const walk = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'JSXElement' && node.openingElement.name.name === 'button') {
      const at = Object.fromEntries(node.openingElement.attributes.filter((a) => a.type === 'JSXAttribute').map((a) => [a.name.name, a.value]));
      const kids = node.children.filter((c) => !(c.type === 'JSXText' && !c.value.trim()));
      const click = at.onClick?.expression ? src.slice(at.onClick.expression.start, at.onClick.expression.end).replace(/\s+/g, ' ') : '';
      if (kids.length === 1 && kids[0].type === 'JSXElement' && kids[0].openingElement.name.name === 'X' && !at['aria-label'] && !at.title && CLOSES.test(click)) {
        bad.push(`${relative(SRC, path)}:${node.loc.start.line}`);
      }
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object' && k !== 'loc') walk(v);
    }
  };
  walk(parse(src, { sourceType: 'module', plugins: ['jsx'] }).program);
}

if (bad.length) {
  console.error('A close button with no name - add aria-label="Close" (lib/dialogGuard.js asks about unsaved work only on a button it can read):');
  bad.forEach((b) => console.error(`  ${b}`));
  process.exit(1);
}
console.log('Close buttons: every X that closes is named.');
