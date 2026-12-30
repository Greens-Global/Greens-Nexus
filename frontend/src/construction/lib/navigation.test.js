// Construction's addresses (12/29/2026): a day's log and a week's report on
// Daily Logs, and the job's History tab.
import { describe, it, expect } from 'vitest';
import { parseConstructionSub, activitySub, projectSub, JOB_TABS } from './navigation';

describe("Construction's addresses", () => {
  it('a day on Daily Logs starts that day, a week opens that report', () => {
    expect(parseConstructionSub('activity:j1:2026-12-28')).toEqual({ tab: 'construction-activity', projectId: 'j1', logDay: '2026-12-28' });
    expect(parseConstructionSub('activity:j1:week:2026-12-21')).toEqual({ tab: 'construction-activity', projectId: 'j1', reportWeek: '2026-12-21' });
    expect(activitySub('j1', { day: '2026-12-28' })).toBe('activity:j1:2026-12-28');
    expect(activitySub('j1', { week: '2026-12-21' })).toBe('activity:j1:week:2026-12-21');
  });

  it('the plain addresses are unchanged', () => {
    expect(parseConstructionSub('activity:j1')).toEqual({ tab: 'construction-activity', projectId: 'j1', jobTab: undefined });
    expect(activitySub('j1')).toBe('activity:j1');
    expect(activitySub('')).toBe('construction-activity');
    expect(parseConstructionSub('activity:j1:not-a-day').tab).toBe('construction-dashboard');
  });

  it('History is a tab of the job', () => {
    expect(JOB_TABS).toContain('history');
    expect(parseConstructionSub('project:j1:history')).toEqual({ tab: 'construction-dashboard', projectId: 'j1', jobTab: 'history' });
    expect(projectSub('j1', 'history')).toBe('project:j1:history');
  });
});
