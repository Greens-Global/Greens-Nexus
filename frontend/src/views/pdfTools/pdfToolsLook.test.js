import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

// The PDF Tools engine is plain files in public/, outside the lint's reach. These
// read them as text and hold the house rules the 12/16/2026 review put right, so
// they do not drift back: the 11/17 look (no capitals as decoration, no orange
// button), nothing loaded from outside, no browser-native question, plain words
// in button names.
const dir = resolve(process.cwd(), 'public/pdf-editor-app');
const read = (name) => readFileSync(resolve(dir, name), 'utf8');
const css = read('style.css');
const app = read('app.js');
const ui = read('adobe-ui.js');
const html = read('index.html');
// Code only: a comment may say anything.
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

describe('PDF Tools engine - the look', () => {
  it('uses no capitals as decoration', () => {
    expect(css).not.toMatch(/text-transform:\s*uppercase/i);
    expect(code(app)).not.toMatch(/text-transform:\s*uppercase/i);
    expect(code(ui)).not.toMatch(/text-transform:\s*uppercase/i);
    expect(html).not.toMatch(/text-transform:\s*uppercase/i);
  });

  it('keeps the unsaved Save button green: orange is never a button', () => {
    const rule = css.match(/\.save-pdf-btn\.dirty\s*\{[^}]*\}/);
    expect(rule, 'the unsaved Save rule').toBeTruthy();
    expect(rule[0]).toMatch(/var\(--accent/);
    expect(css).not.toMatch(/#e07300/i);
    expect(code(app)).not.toMatch(/#e07300/i);
  });

  it('names its buttons in words, not arrows', () => {
    const labels = [...code(ui).matchAll(/'([^'\n]{2,60})'/g)].map((m) => m[1]);
    // A caret that marks a submenu stays; an arrow standing in for a word does not.
    const arrows = labels.filter((l) => /[→⇄]/.test(l));
    expect(arrows).toEqual([]);
    expect(html).not.toMatch(/[→⇄]/);
  });
});

describe('PDF Tools engine - nothing from outside, nothing native', () => {
  it('ships every signature font it names, with its license beside it', () => {
    const faces = [...css.matchAll(/@font-face\s*\{[^}]*url\('([^']+)'\)[^}]*\}/g)].map((m) => m[1]);
    expect(faces.length).toBe(6);
    for (const url of faces) {
      expect(url, 'a font from this folder, never a web address').toMatch(/^fonts\/[a-z-]+\.woff2$/);
      expect(existsSync(resolve(dir, url)), url).toBe(true);
      expect(existsSync(resolve(dir, url.replace('.woff2', '-LICENSE.txt'))), url + ' license').toBe(true);
    }
    for (const family of [...css.matchAll(/@font-face\s*\{[^}]*font-family:\s*'([^']+)'/g)].map((m) => m[1])) {
      expect(app, family + ' is one of the signature styles').toContain(family);
    }
  });

  it('never asks with the browser\'s own confirm, alert or prompt', () => {
    for (const src of [code(app), code(ui)]) {
      // confirmRedact keeps a native fallback only for a build without the engine's dialog.
      const lines = src.split('\n').filter((l) => /(^|[^.\w])(window\.)?(confirm|alert|prompt)\(/.test(l) && !/customPrompt|confirmRedact/.test(l));
      expect(lines).toEqual([]);
    }
  });
});
