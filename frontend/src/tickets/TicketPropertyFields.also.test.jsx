// "Also open here" under a ticket's property (the integration pass, 12/05/2026):
// the other open tickets at the same property, from the tickets already in hand.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../api', () => ({ api: { getTicketPropertyUnits: vi.fn().mockResolvedValue([]), getOpsTicketTenant: vi.fn().mockResolvedValue({}) } }));

import { TicketPropertyDetail, alsoOpenHere } from './TicketPropertyFields';

const T = (id, over = {}) => ({ id, code: id.toUpperCase(), subject: `Subject ${id}`, status: 'open', propertyAssetId: 'gst', createdAt: `2026-12-0${id.slice(1)}T10:00:00Z`, ...over });
const ALL = [T('t1'), T('t2'), T('t3', { status: 'resolved' }), T('t4', { propertyAssetId: 'other' }), T('t5', { confidentialDesk: 'hr' }), T('t6'), T('t7'), T('t8')];

describe('alsoOpenHere', () => {
  it('is the other OPEN tickets at the same property, newest first - never an Ask HR ticket', () => {
    expect(alsoOpenHere(T('t1'), ALL).map((x) => x.id)).toEqual(['t8', 't7', 't6', 't2']);
    expect(alsoOpenHere({ id: 'x', propertyAssetId: '' }, ALL)).toEqual([]);
  });
});

describe('TicketPropertyDetail', () => {
  it('names three, counts the rest and opens one', () => {
    const open = vi.fn();
    const v = T('t1', { propertyName: 'Greens Storage Temecula' });
    render(<TicketPropertyDetail v={v} others={alsoOpenHere(v, ALL)} onOpenTicket={open} stage={() => {}} />);
    expect(screen.getByText('Also open here:')).toBeTruthy();
    expect(screen.getByText('and 1 more')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'T8 Subject t8' }));
    expect(open).toHaveBeenCalledWith('t8');
  });

  it('says nothing when nothing else is open there', () => {
    render(<TicketPropertyDetail v={T('t1')} others={[]} stage={() => {}} />);
    expect(screen.queryByText('Also open here:')).toBeNull();
  });
});
