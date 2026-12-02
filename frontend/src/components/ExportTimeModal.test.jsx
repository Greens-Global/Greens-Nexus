import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import ExportTimeModal from './ExportTimeModal';

afterEach(cleanup);
const open = () => {
  const onExport = vi.fn();
  render(<ExportTimeModal name="Ann Here" email="ann@x.com" start="2026-11-15" end="2026-11-28" onClose={() => {}} onExport={onExport} />);
  return { onExport, save: () => fireEvent.click(screen.getByRole('button', { name: 'Download CSV' })) };
};

describe('Export Time', () => {
  it('exports the person and the period on screen unless told otherwise', () => {
    const { onExport, save } = open();
    save();
    expect(onExport).toHaveBeenCalledWith({ who: 'one', layout: 'shifts', email: 'ann@x.com', start: '2026-11-15', end: '2026-11-28' });
  });

  it('everyone, all time, every punch', () => {
    const { onExport, save } = open();
    fireEvent.click(screen.getByLabelText(/All Employees, Including Inactive/));
    fireEvent.click(screen.getByLabelText('All Time'));
    fireEvent.click(screen.getByLabelText(/Every Punch/));
    save();
    expect(onExport).toHaveBeenCalledWith({ who: 'all', layout: 'punches' });
  });
});
