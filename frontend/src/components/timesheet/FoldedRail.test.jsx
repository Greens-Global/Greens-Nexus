import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import FoldedRail from './FoldedRail';
import { readRailFolded, saveRailFolded, railTip } from './railFold';

// People > Time's folded list (Neil, 12/10/2026): pictures only, a click swaps
// the Time Sheet, Show Names opens the list again.

const people = [
  { email: 'a@x.com', name: 'Avery Lane', missing: 2 },
  { email: 'b@x.com', name: 'Blake Rivera', missing: 0, exceptions: 1 },
];
const avatar = (p) => <span data-testid={`av-${p.email}`}>{p.name[0]}</span>;

describe('FoldedRail', () => {
  it('shows one picture a person, marks the one on screen and a missing punch', () => {
    const { container } = render(<FoldedRail people={people} email="b@x.com" onPick={() => {}} onExpand={() => {}} avatar={avatar} />);
    expect(screen.getByTestId('av-a@x.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Blake Rivera/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: 'Avery Lane, 2 missing punches' })).toBeTruthy();
    expect(container.querySelectorAll('.ts-rail-dot')).toHaveLength(1);
  });

  it('a click picks the person; Show Names opens the list', () => {
    const onPick = vi.fn(); const onExpand = vi.fn();
    render(<FoldedRail people={people} email="b@x.com" onPick={onPick} onExpand={onExpand} avatar={avatar} />);
    fireEvent.click(screen.getByRole('button', { name: /^Avery Lane/ }));
    expect(onPick).toHaveBeenCalledWith(people[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Show Names' }));
    expect(onExpand).toHaveBeenCalled();
  });

  it('names the person on hover', () => {
    render(<FoldedRail people={people} email="" onPick={() => {}} onExpand={() => {}} avatar={avatar} />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: /^Blake Rivera/ }));
    expect(screen.getByRole('tooltip').textContent).toMatch(/Blake Rivera/);
  });
});

describe('FoldedRail on a narrow window', () => {
  it('draws no Show Names when there is no room for the names', () => {
    render(<FoldedRail people={people} email="b@x.com" onPick={() => {}} onExpand={null} avatar={avatar} />);
    expect(screen.queryByRole('button', { name: 'Show Names' })).toBeNull();
    expect(screen.getAllByRole('listitem').length).toBe(people.length);
  });
});

describe('railFold', () => {
  beforeEach(() => localStorage.clear());
  it('remembers folded in this browser', () => {
    expect(readRailFolded()).toBe(false);
    saveRailFolded(true);
    expect(readRailFolded()).toBe(true);
    saveRailFolded(false);
    expect(readRailFolded()).toBe(false);
  });
  it('words the tip', () => {
    expect(railTip({ missing: 1, exceptions: 2 })).toBe('1 missing punch - 2 exceptions');
    expect(railTip({})).toBe('');
  });
});
