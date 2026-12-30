import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// One white sheet on the gray page (Neil, 12/28/2026: "the text popped better
// and the gray was reserved for the background kind of to create
// dimensionality"), and Tasks' first tab is named Overview. These read the
// source so the surface and the name cannot quietly go back.
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

describe('the white sheet', () => {
  it('is one shared surface: the card color, a soft shadow, no border', () => {
    const rule = src('style.css').match(/\n\.nx-sheet \{([^}]*)\}/);
    expect(rule).toBeTruthy();
    expect(rule[1]).toContain('background: var(--card)');
    expect(rule[1]).toContain('box-shadow: var(--shadow-md)');
    expect(rule[1]).not.toContain('border:');
  });

  it('carries the People list and a person\'s page', () => {
    expect(src('people/PeopleRegister.jsx')).toContain('className="ppl-reg-wrap nx-sheet is-list"');
    expect(src('people/PersonRecord.jsx')).toContain("page ? 'pr-record is-page nx-sheet' : 'pr-record'");
    // The page no longer strips its own surface.
    expect(src('people/peopleRegister.css')).not.toMatch(/\.pr-record\.is-page \{[^}]*background: none/);
  });

  it('carries the People tabs that are rows or facts, never a phone', () => {
    const hr = src('views/HR.jsx');
    for (const tab of ['ToolsTab', 'HrAnalytics', 'IncidentsPage']) {
      expect(hr).toContain(`<div className={isMobile ? undefined : 'nx-sheet'}><${tab}`);
    }
    expect(hr).toMatch(/<div className=\{isMobile \? undefined : 'nx-sheet'\}>\s*<ChecklistBoard/);
  });

  it('carries the Tasks Overview on a computer, with the page gray behind it', () => {
    const home = src('tasks/HomeView.jsx');
    expect(home).toContain('const onSheet = !isMobile;');
    expect(home).toContain("className={onSheet ? 'nx-sheet' : undefined}");
    expect(home).toContain("background: onSheet ? 'transparent' : NX.surface");
  });
});

describe('Tasks opens on Overview', () => {
  it('names the tab Overview on a computer and a phone, and keeps its address', () => {
    expect(src('views/Tasks.jsx')).toContain("{ key: 'home', label: 'Overview', icon: Home }");
    expect(src('views/Tasks.jsx')).not.toContain("label: 'Home'");
    expect(src('components/MobileNav.jsx')).toMatch(/\{ sub: 'home',\s+label: 'Overview',/);
    expect(src('views/Tasks.jsx')).toContain("const DEFAULT_SUB = 'home';");
  });

  it('says Overview in the tour, the shortcuts and What\'s New', () => {
    expect(src('tasks/taskTourSteps.js')).not.toMatch(/\bHome is\b/);
    expect(src('tasks/taskTourSteps.js')).toContain('Overview is yours to arrange');
    expect(src('lib/shortcutList.js')).toContain('Tasks Overview');
    expect(src('lib/changelogPlaces.js')).toContain("P('home', 'Overview',");
  });
});
