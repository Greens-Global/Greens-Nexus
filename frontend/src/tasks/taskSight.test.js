// Who can really open a task (01/01/2027): the sheet said "only you can see
// it" of a task everyone in the company could open. The rule is the server's,
// task_util.task_visible_to.
import { describe, it, expect } from 'vitest';
import { taskSight } from './shareRules';
import { taskSentence } from './taskSheet/taskSentence';

const ME = 'me@x.com';
const t = (o = {}) => ({ id: 't', title: 'T', assigneeIds: [ME], followerIds: [], projectId: null, parentTaskId: null, accessLevel: 'restricted', createdBy: ME, ...o });
const projects = [{ id: 'open', accessLevel: 'org' }, { id: 'shut', accessLevel: 'restricted', ownerId: ME }];
const sight = (task, more = []) => taskSight(task, { projects, email: ME, taskById: Object.fromEntries([task, ...more].map((x) => [x.id, x])) });

describe('taskSight', () => {
  it('a task with no project is open to the company unless it is made private', () => {
    expect(sight(t({ accessLevel: 'org' }))).toBe('company');
    expect(sight(t({ accessLevel: undefined }))).toBe('company');
    expect(sight(t())).toBe('me');
  });
  it('anybody else on a private one - assignee, owner, creator, collaborator - is not "only me"', () => {
    for (const o of [{ assigneeIds: [ME, 'a@x.com'] }, { ownerId: 'a@x.com' }, { createdBy: 'a@x.com' }, { followerIds: ['a@x.com'] }]) expect(sight(t(o))).toBe('people');
    expect(sight(t({ assigneeIds: ['Me@X.com'], ownerId: ME }))).toBe('me');
  });
  it('a private task in an open project is open; in a private one it is the project\'s, extra projects too', () => {
    expect(sight(t({ projectId: 'open' }))).toBe('company');
    expect(sight(t({ projectId: 'shut' }))).toBe('project');
    expect(sight(t({ projectId: 'shut', projectIds: ['open'] }))).toBe('company');
    expect(sight(t({ projectId: 'not-loaded' }))).toBe('project');
  });
  it('a subtask: its main task\'s project, and its main task\'s people only when private because of it', () => {
    const main = t({ id: 'm', followerIds: ['a@x.com'] });
    expect(sight(t({ parentTaskId: 'm' }), [main])).toBe('me');
    expect(sight(t({ parentTaskId: 'm', narrowedBy: 'm' }), [main])).toBe('people');
    expect(sight(t({ parentTaskId: 'm', narrowedBy: 'm' }))).toBe('people');
    expect(sight(t({ parentTaskId: 'm', narrowedBy: 'm' }), [t({ id: 'm', accessLevel: 'org', createdBy: 'a@x.com' })])).toBe('me');
    expect(sight(t({ parentTaskId: 'm' }), [t({ id: 'm', projectId: 'open' })])).toBe('company');
  });
});

it('the sentence claims privacy only for a private task', () => {
  const say = (s) => taskSentence(t(), { myEmail: ME, sight: s }).text;
  expect(say('company')).toBe('You have this, no due date.');
  expect(say('project')).toBe('You have this, no due date.');
  expect(say('people')).toBe('You have this, no due date, only the people on it and managers can see it.');
  expect(say('me')).toBe('You have this, no due date, only you and managers can see it.');
});
