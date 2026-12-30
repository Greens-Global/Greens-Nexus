import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { daysFromToday } from '../components/HrChecklists';

// The other People tabs, round 3 (Neil, 12/28/2026). The screens have their
// own tests (OffboardingTab, PerformanceTab); these pin the shared pieces.
const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

describe('one switch across the People tabs', () => {
  it('Hiring and Reports use the segmented switch Offboarding, Analytics and Tools use', () => {
    expect(src('components/hiring/HiringTab.jsx')).toContain('<div className="wk-seg" role="tablist" aria-label="Hiring">');
    expect(src('components/PeopleReports.jsx')).toContain('<div className="wk-seg" role="group" aria-label="Report">');
    expect(src('components/OffboardingTab.jsx')).toContain('className="wk-seg"');
    // No green-button or outlined-pill switch left behind.
    expect(src('components/hiring/HiringTab.jsx')).not.toContain("className={hView === k ? 'primary-btn' : 'secondary-btn'}");
    expect(src('components/PeopleReports.jsx')).not.toContain('borderRadius: 20');
  });

  it('Reports has plain headings: no capitals, no gray band, no box round the table', () => {
    const reports = src('components/PeopleReports.jsx');
    expect(reports).not.toContain("textTransform: 'uppercase'");
    expect(reports).not.toContain("background: 'var(--mist)'");
    expect(reports).not.toContain("border: '1px solid var(--line)', borderRadius: 12, overflow: 'auto'");
  });

  it('Incidents says its sentence and + New on one line under the tabs', () => {
    const page = src('incidents/IncidentsPage.jsx');
    const bar = page.slice(page.indexOf('<ModuleActions>'), page.indexOf('</ModuleActions>'));
    expect(bar).toContain('nx-inc-lead');
    expect(bar).toContain('<NewButton');
  });

  it('Performance and Reports stand on the white sheet, never on a phone', () => {
    const hr = src('views/HR.jsx');
    for (const tab of ['PerformanceAdmin', 'PeopleReports']) expect(hr).toContain(`<div className={isMobile ? undefined : 'nx-sheet'}><${tab}`);
  });

  it('the Analytics note is a quiet line, not a boxed strip', () => {
    const rule = src('style.css').match(/\n\.hra-note \{([^}]*)\}/)[1];
    expect(rule).not.toContain('border');
    expect(rule).not.toContain('background');
  });
});

describe("a checklist's day is the company's, not the viewer's", () => {
  it('counts days on the Pacific day the server counts Overdue by', () => {
    // 03:00 UTC on 12/29 is still 12/28 in California (and already 12/29 in India).
    const now = new Date('2026-12-29T03:00:00Z');
    expect(daysFromToday('2026-12-28', now)).toBe(0);
    expect(daysFromToday('2026-12-27', now)).toBe(-1);
    expect(daysFromToday('2026-12-31', now)).toBe(3);
    expect(daysFromToday('', now)).toBeNull();
  });
});
