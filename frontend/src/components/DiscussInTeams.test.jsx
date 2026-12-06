import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import DiscussInTeams from './DiscussInTeams';

const people = new Map([
  ['ana@x.com', { email: 'ana@x.com', name: 'Ana Diaz' }],
  ['bo@x.com', { email: 'bo@x.com', name: 'Bo Chen' }],
  ['guest@partner.com', { email: 'guest@partner.com', name: 'Guest', external: true }],
  ['me@x.com', { email: 'me@x.com', name: 'Me Myself' }],
]);
const nameOf = (e) => people.get(String(e).toLowerCase())?.name || '';

describe('DiscussInTeams', () => {
  it('is one link into Teams: the people on the record, the chat named after it, its link typed', () => {
    render(<DiscussInTeams emails={['ana@x.com', 'bo@x.com', 'me@x.com']} personById={people} myEmail="me@x.com" nameOf={nameOf}
      topic="Gate Repair" link="https://nexus.example/tasks?task=1" />);
    const a = screen.getByRole('link', { name: 'Discuss in Teams with Ana and Bo' });
    expect(a.textContent.trim()).toBe('Discuss in Teams');
    expect(a.getAttribute('href')).toBe('https://teams.microsoft.com/l/chat/0/0?users=ana%40x.com,bo%40x.com&topicName=Gate%20Repair&message=Gate%20Repair%20-%20https%3A%2F%2Fnexus.example%2Ftasks%3Ftask%3D1');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toContain('noopener');
    expect(a.getAttribute('title')).toBe('Opens a Teams chat with Ana and Bo. Nothing is sent until you press Send.');
  });
  it('is not drawn when there is nobody else to talk to', () => {
    const { container, rerender } = render(<DiscussInTeams emails={['me@x.com']} personById={people} myEmail="me@x.com" nameOf={nameOf} topic="T" />);
    expect(container.firstChild).toBeNull();
    rerender(<DiscussInTeams emails={['guest@partner.com', 'vendor@outside.com']} personById={people} myEmail="me@x.com" nameOf={nameOf} topic="T" />);
    expect(container.firstChild).toBeNull();
    rerender(<DiscussInTeams emails={[]} personById={people} myEmail="me@x.com" nameOf={nameOf} topic="T" />);
    expect(container.firstChild).toBeNull();
  });
  it('shows the icon alone on a phone header and still says what it does', () => {
    render(<DiscussInTeams emails={['ana@x.com']} personById={people} myEmail="me@x.com" nameOf={nameOf} topic="T" iconOnly />);
    const a = screen.getByRole('link', { name: 'Discuss in Teams with Ana' });
    expect(a.textContent.trim()).toBe('');
  });
  it('keeps a click from reaching the row behind it and tells the menu to close', () => {
    const onRow = vi.fn();
    const onOpen = vi.fn();
    render(<div onClick={onRow}><DiscussInTeams emails={['ana@x.com']} personById={people} myEmail="me@x.com" nameOf={nameOf} role="menuitem" onOpen={onOpen} /></div>);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Discuss in Teams with Ana' }));
    expect(onRow).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
