// A name opens the person's card only when People knows the email (12/05/2026).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const { people, openContact } = vi.hoisted(() => ({ people: vi.fn(), openContact: vi.fn() }));
vi.mock('../api', () => ({ api: { getPeopleDirectory: people } }));
vi.mock('../lib/contactNav', () => ({ openContact }));

import PersonLink from './PersonLink';

beforeEach(() => {
  openContact.mockReset();
  people.mockReset().mockResolvedValue([{ email: 'jordan@x.com', name: 'Jordan Avery' }, { email: 'guest@y.com', name: 'Gil Guest', external: true }]);
});

describe('PersonLink', () => {
  it('opens the card of someone in People', async () => {
    render(<PersonLink email="Jordan@x.com">Jordan Avery</PersonLink>);
    fireEvent.click(await screen.findByRole('button', { name: 'Jordan Avery' }));
    expect(openContact).toHaveBeenCalledWith('jordan@x.com');
  });

  it('is plain words for a guest, an outside contact, no email and a list that did not load', async () => {
    const { rerender } = render(<PersonLink email="guest@y.com">Gil Guest</PersonLink>);
    await vi.waitFor(() => expect(people).toHaveBeenCalled());
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<PersonLink email="pm@outside.com">Pat Outside</PersonLink>);
    rerender(<PersonLink email="">Somebody</PersonLink>);
    expect(screen.getByText('Somebody')).toBeTruthy();
    people.mockRejectedValue(new Error('down'));
    rerender(<PersonLink email="jordan@x.com">Jordan Avery</PersonLink>);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Jordan Avery')).toBeTruthy();
  });
});
