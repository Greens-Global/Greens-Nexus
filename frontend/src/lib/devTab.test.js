import { describe, it, expect, afterEach } from 'vitest';
import { devTitle, markDevTab } from './devTab';
import { titleFor } from './actAsTitle';

afterEach(() => { document.head.innerHTML = ''; });

describe('the dev site\'s browser tab', () => {
  it('marks the title and the icon, keeps the mark, and gives both back', async () => {
    document.head.innerHTML = '<title>Nexus</title><link rel="icon" href="/favicon-32.png">';
    const icon = () => document.querySelector('link[rel="icon"]').getAttribute('href');
    const undo = markDevTab();
    expect(document.title).toBe('DEV · Nexus');
    expect(icon()).not.toBe('/favicon-32.png');
    document.title = 'Recording ready';
    await new Promise((r) => { setTimeout(r, 0); });
    expect(document.title).toBe('DEV · Recording ready');
    undo();
    expect(document.title).toBe('Nexus');
    expect(icon()).toBe('/favicon-32.png');
  });
  it('settles with Act As whichever comes first - the two never fight', () => {
    const a = titleFor('Priya', devTitle('Nexus'));
    const b = devTitle(titleFor('Priya', 'Nexus'));
    for (const t of [a, b]) { expect(devTitle(t)).toBe(t); expect(titleFor('Priya', t)).toBe(t); }
  });
});
