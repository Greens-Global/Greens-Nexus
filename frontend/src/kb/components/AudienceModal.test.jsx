// 01/01/2027 review: Everyone plus one named person was saved as that one person.
import { it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const api = vi.hoisted(() => new Proxy({}, { get: () => () => Promise.resolve({}) }));
vi.mock('../../api', () => ({ api, default: api }));
const { default: AudienceModal, normalizeAudience } = await import('./AudienceModal');

it('Everyone stays everyone when somebody is also named, and the window is kept', () => {
  const onChange = vi.fn();
  render(<AudienceModal value={normalizeAudience({ everyone: true, people: ['a@example.com'], due_days: 30 })} onChange={onChange} onClose={() => {}} title="Who Must Sign" />);
  fireEvent.click(screen.getByRole('button', { name: 'Save Audience' }));
  expect(onChange.mock.calls[0][0]).toMatchObject({ everyone: true, people: ['a@example.com'], due_days: 30 });
  expect(screen.queryByText(/Renew every|Sign again every/)).toBeNull();
});
