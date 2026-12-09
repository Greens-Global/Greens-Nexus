import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { toSections, toQuestions, sectionsProblem, starterSections, groupBySection } from './sectionModel';

// Neil, 12/08/2026: "I should be able to add in as many sections and as many
// questions as I want ... plus, plus, plus" - never "one question per line".

const create = vi.fn(() => Promise.resolve({}));
vi.mock('../../contexts/RoleContext', () => ({ useRole: () => ({ isGlobalAdmin: true }) }));
vi.mock('../../api', () => ({
  api: {
    ivTemplates: () => Promise.resolve([]),
    hiringAllRoles: () => Promise.resolve({ roles: [] }),
    ivTemplateCreate: (...a) => create(...a),
  },
}));
const { QuestionnairesModal } = await import('../Interviews');

describe('the section model', () => {
  it('reads older questionnaires under the three named sections, in order, keeping ids', () => {
    const s = toSections([{ id: 'a', q: 'Start?', group: 'availability' }, { id: 'b', q: 'Last role?' }, { id: 'c', q: 'Hours?', group: 'availability' }]);
    expect(s.map(x => [x.id, x.name, x.rows.map(r => r.id)])).toEqual([['availability', 'Availability', ['a', 'c']], ['competence', 'Competence', ['b']]]);
    expect(toQuestions(s)).toEqual([
      { id: 'a', q: 'Start?', group: 'availability', groupLabel: 'Availability' },
      { id: 'c', q: 'Hours?', group: 'availability', groupLabel: 'Availability' },
      { id: 'b', q: 'Last role?', group: 'competence', groupLabel: 'Competence' },
    ]);
  });

  it('drops blank rows and empty sections, and says what stops a save', () => {
    const s = starterSections();
    expect(sectionsProblem(s)).toBe('Add at least one question.');
    s[1].rows[0].q = 'Walk me through your last role.';
    expect(toQuestions(s)).toHaveLength(1);
    expect(sectionsProblem(s)).toBe('');
    s[1].name = ' ';
    expect(sectionsProblem(s)).toBe('Give every section a name.');
  });

  it('groups an interview\'s answers by the section names they were asked under', () => {
    const g = groupBySection([{ qid: '1', group: 's-x', groupLabel: 'Safety' }, { qid: '2', group: 'character' }, { qid: '3', group: 's-x', groupLabel: 'Safety' }]);
    expect(g.map(x => [x.name, x.items.map(i => i.qid)])).toEqual([['Safety', ['1', '3']], ['Character', ['2']]]);
  });
});

describe('the questionnaire editor', () => {
  it('adds sections and questions one row at a time, removes them, and saves them in order', async () => {
    render(<QuestionnairesModal onClose={() => {}} />);
    fireEvent.click(await screen.findByText('New Questionnaire'));
    expect(screen.queryByText(/one question per line/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/Site Manager/), { target: { value: 'Assistant Site Manager' } });
    // The three sections are there to start with.
    expect(screen.getByLabelText('Section 1 name').value).toBe('Character');
    fireEvent.change(screen.getByLabelText('Section 1 question 1'), { target: { value: 'Tell me about a hard customer' } });
    // Enter adds the next question.
    fireEvent.keyDown(screen.getByLabelText('Section 1 question 1'), { key: 'Enter' });
    fireEvent.change(screen.getByLabelText('Section 1 question 2'), { target: { value: 'Who was your best manager?' } });
    // Remove Availability, add a section of our own with two questions.
    fireEvent.click(screen.getByLabelText('Remove section 3'));
    fireEvent.click(screen.getByText('Add Section'));
    fireEvent.change(screen.getByLabelText('Section 3 name'), { target: { value: 'Site Operations' } });
    fireEvent.change(screen.getByLabelText('Section 3 question 1'), { target: { value: 'Walk me through a move-in' } });
    fireEvent.click(screen.getAllByText('Add Question')[2]);
    fireEvent.change(screen.getByLabelText('Section 3 question 2'), { target: { value: 'How do you audit a unit?' } });
    fireEvent.click(screen.getByText('Save Questionnaire'));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const body = create.mock.calls[0][0];
    expect(body.name).toBe('Assistant Site Manager');
    expect(body.questions.map(q => [q.groupLabel, q.q])).toEqual([
      ['Character', 'Tell me about a hard customer'], ['Character', 'Who was your best manager?'],
      ['Site Operations', 'Walk me through a move-in'], ['Site Operations', 'How do you audit a unit?'],
    ]);
  });

  // 12/08/2026: "we can also save answers also for all question this should be optional".
  it('Expected Answers is off to start with, and an answer typed under a question is saved with it', async () => {
    create.mockClear();
    render(<QuestionnairesModal onClose={() => {}} />);
    fireEvent.click(await screen.findByText('New Questionnaire'));
    fireEvent.change(screen.getByPlaceholderText(/Site Manager/), { target: { value: 'General' } });
    expect(screen.queryByLabelText('Expected answer for section 1 question 1')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Expected Answers' }));
    fireEvent.change(screen.getByLabelText('Section 1 question 1'), { target: { value: 'Why us?' } });
    fireEvent.change(screen.getByLabelText('Expected answer for section 1 question 1'), { target: { value: 'Knows what we do' } });
    fireEvent.change(screen.getByLabelText('Section 2 question 1'), { target: { value: 'Last role?' } });
    fireEvent.click(screen.getByText('Save Questionnaire'));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].questions.map(q => [q.q, q.guide])).toEqual([['Why us?', 'Knows what we do'], ['Last role?', undefined]]);
  });

  it('a saved answer comes back with its question', () => {
    const s = toSections([{ id: 'a', q: 'Why us?', group: 'character', guide: 'Knows what we do' }, { id: 'b', q: 'Last role?' }]);
    expect(s[0].rows[0].guide).toBe('Knows what we do');
    expect(toQuestions(s)[0]).toEqual({ id: 'a', q: 'Why us?', group: 'character', groupLabel: 'Character', guide: 'Knows what we do' });
  });

  it('pasting several lines makes one question each', async () => {
    render(<QuestionnairesModal onClose={() => {}} />);
    fireEvent.click(await screen.findByText('New Questionnaire'));
    fireEvent.paste(screen.getByLabelText('Section 2 question 1'), { clipboardData: { getData: () => 'One?\nTwo?\n\nThree?' } });
    expect(['Section 2 question 1', 'Section 2 question 2', 'Section 2 question 3'].map(l => screen.getByLabelText(l).value)).toEqual(['One?', 'Two?', 'Three?']);
  });
});
