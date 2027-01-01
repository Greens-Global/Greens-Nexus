// Pending Approvals and Who Has What, the two tiles that act (code review,
// 01/01/2027): approving a purchase names its buyer, and an overdue alert goes
// to the borrower's EMAIL and says "Alert Sent" only when it was.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({
  api: { getInventoryAllocators: vi.fn(), pushNotification: vi.fn() },
  approve: vi.fn(), alert: vi.fn(), reqs: [], checkouts: [],
}));
vi.mock('../api', () => ({ api: m.api }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ accounts: [{ name: 'Erin Manager' }] }) }));
const can = () => true;
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'erin@greensglobal.com', can }) }));
vi.mock('../contexts/RequisitionContext', () => ({ useRequisitions: () => ({ requisitions: m.reqs, hwAssets: [], approveRequisition: m.approve, rejectRequisition: vi.fn() }) }));
vi.mock('../contexts/InventoryContext', () => ({ useInventory: () => ({ requests: m.checkouts, approveRequest: vi.fn(), rejectRequest: vi.fn() }) }));
vi.mock('../contexts/NotificationContext', () => ({ useNotifications: () => ({ sendOverdueAlert: m.alert }) }));
vi.mock('../components/TimeAdmin', () => ({ default: () => null }));
vi.mock('./widgets.jsx', () => ({ navigate: vi.fn() }));

import { ApprovalsPanel, WhoHasWhatPanel } from './panels.jsx';

beforeEach(() => {
  m.approve.mockReset().mockResolvedValue(undefined);
  m.alert.mockReset().mockResolvedValue({ id: 'n1' });
  m.api.getInventoryAllocators.mockResolvedValue([{ email: 'sam@greensglobal.com', name: 'Sam Buyer' }]);
  m.reqs = [{ id: 'REQ-1', item: 'Laptop', quantity: 1, status: 'pending_manager', employeeName: 'Pat', employeeEmail: 'pat@greensglobal.com' }];
  m.checkouts = [{ id: 'CO-1', status: 'allocated', requestedBy: 'Jane Doe', requestedByEmail: 'Jane@greensglobal.com', itemName: 'Drill', department: 'IT', handedOverAt: '2026-01-02T16:00:00', dueDate: '2026-01-05' }];
});

describe('Pending Approvals', () => {
  it('asks who buys it before a purchase is approved', async () => {
    render(<ApprovalsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(m.approve).not.toHaveBeenCalled();
    const pick = await screen.findByLabelText('Who should purchase and fulfill this?');
    expect(screen.getByRole('button', { name: /Confirm Approval/ }).disabled).toBe(true);
    await screen.findByText('Sam Buyer');
    fireEvent.change(pick, { target: { value: 'sam@greensglobal.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Confirm Approval/ }));
    await waitFor(() => expect(m.approve).toHaveBeenCalledWith('REQ-1', 'Erin Manager', { email: 'sam@greensglobal.com', name: 'Sam Buyer' }));
  });

  it('says why when the server refuses', async () => {
    m.approve.mockRejectedValue(new Error('Cannot move this request.'));
    render(<ApprovalsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByText('Sam Buyer');
    fireEvent.change(screen.getByLabelText('Who should purchase and fulfill this?'), { target: { value: 'sam@greensglobal.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Confirm Approval/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('Cannot move this request.');
  });
});

describe('Who Has What', () => {
  it('sends the alert to the borrower\'s email, and says so once it went', async () => {
    render(<WhoHasWhatPanel />);
    fireEvent.click(screen.getByRole('button', { name: /Send Alert/ }));
    expect(m.alert).toHaveBeenCalledWith('CO-1', 'Jane@greensglobal.com', 'Drill');
    expect(await screen.findByText('Alert Sent')).toBeTruthy();
  });

  it('never says Alert Sent when it was not', async () => {
    m.alert.mockRejectedValue(new Error('offline'));
    render(<WhoHasWhatPanel />);
    fireEvent.click(screen.getByRole('button', { name: /Send Alert/ }));
    expect(await screen.findByRole('button', { name: /Not Sent - Try Again/ })).toBeTruthy();
    expect(screen.queryByText('Alert Sent')).toBeNull();
  });
});
