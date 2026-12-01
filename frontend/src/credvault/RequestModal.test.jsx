// Request Access (12/01/2026): picking "Until a Date" before a day leaves no
// length yet - it used to read `null.label` and take the whole Passwords tab
// down to the error screen. Now Send waits for a day.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../api', () => ({ api: new Proxy({}, { get: () => () => Promise.resolve({}) }) }));
vi.mock('../tasks/components', () => ({
  Modal: ({ children, footer }) => <div>{children}{footer}</div>,
  PersonSelect: () => null,
  PersonMultiSelect: () => null,
  ChipMultiSelect: () => null,
  DateField: ({ value, onChange }) => <input aria-label="Last day of access" value={value || ''} onChange={(e) => onChange(e.target.value)} />,
}));

import { RequestModal } from './CredentialForm';

describe('Request Access', () => {
  it('"Until a Date" with no day picked waits instead of crashing', () => {
    const onSubmit = vi.fn();
    render(<RequestModal cred={{ name: 'Stripe', dept: 'Accounting', owner: 'olive@x.com' }} nameOf={(e) => e} onClose={vi.fn()} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole('button', { name: 'Until a Date' }));
    const send = screen.getByRole('button', { name: /Send Request/ });
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
