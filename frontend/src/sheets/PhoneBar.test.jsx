// Sheets on a phone (Neil, 12/01/2026): one header row, the grid, a bar on the
// keyboard, and ONE Menu sheet that draws the computer's own menus.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import SheetPhoneBar from './PhoneBar.jsx';
import { phoneMenus } from './phoneMenus.js';
import { SheetEditor, seedSheetDoc, newSheetContent, snapshotOf } from './index.js';
import { writeCells } from './model.js';

const cmds = () => ({
  undo: vi.fn(), redo: vi.fn(), toggle: vi.fn(), numberFormat: vi.fn(), style: vi.fn(), decimals: vi.fn(),
  sum: vi.fn(), row: vi.fn(), column: vi.fn(), format: vi.fn(), blur: vi.fn(),
});
const tap = (name) => fireEvent.mouseDown(screen.getByRole('button', { name }));

describe('the phone bar', () => {
  it('runs the editor\'s own commands and owns none', () => {
    const run = cmds();
    render(<SheetPhoneBar canEdit canUndo canRedo={false} s={{ b: true }} colors={['#ffff00']} run={run} />);
    tap('Undo'); expect(run.undo).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Redo' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Bold' }).getAttribute('aria-pressed')).toBe('true');
    tap('Bold'); expect(run.toggle).toHaveBeenCalledWith('b');
    tap('Currency'); expect(run.numberFormat).toHaveBeenCalledWith('currency');
    tap('Percent'); expect(run.numberFormat).toHaveBeenCalledWith('percent');
    tap('Sum'); expect(run.sum).toHaveBeenCalled();
    tap('Insert a Row Below'); expect(run.row).toHaveBeenCalled();
  });

  it('turns a number format off when it is already on', () => {
    const run = cmds();
    render(<SheetPhoneBar canEdit s={{ nf: 'currency' }} run={run} />);
    tap('Currency');
    expect(run.numberFormat).toHaveBeenCalledWith('');
  });

  it('opens one extra row at a time: fill colors, or the rest of the formatting', () => {
    const run = cmds();
    render(<SheetPhoneBar canEdit s={{}} colors={['#ffff00', '#00b050']} run={run} />);
    expect(screen.queryByRole('button', { name: 'Italic' })).toBeNull();
    tap('Fill Color');
    tap('Fill #ffff00');
    expect(run.style).toHaveBeenCalledWith({ bg: '#ffff00' });
    expect(screen.queryByRole('button', { name: 'Fill #ffff00' })).toBeNull();   // picked: the row closes
    tap('More Formatting');
    tap('Italic'); expect(run.toggle).toHaveBeenCalledWith('i');
    tap('Align Center'); expect(run.style).toHaveBeenCalledWith({ ha: 'center' });
    tap('More Decimal Places'); expect(run.decimals).toHaveBeenCalledWith(1);
    tap('Insert a Column to the Right'); expect(run.column).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'No Fill' })).toBeNull();
    tap('Format Cells - fonts, sizes, colors and borders');
    expect(run.format).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Italic' })).toBeNull();
  });

  it('is all switched off for someone who cannot edit', () => {
    const run = cmds();
    render(<SheetPhoneBar canEdit={false} canUndo canRedo s={{}} run={run} />);
    for (const name of ['Undo', 'Bold', 'Currency', 'Fill Color', 'Sum', 'Insert a Row Below']) {
      expect(screen.getByRole('button', { name }).disabled).toBe(true);
    }
    tap('Bold');
    expect(run.toggle).not.toHaveBeenCalled();
  });
});

describe('phoneMenus', () => {
  it('is the computer\'s list: same commands, no keyboard hints, no Help', () => {
    const undo = vi.fn();
    const out = phoneMenus([
      { label: 'Edit', items: [{ label: 'Undo (Ctrl+Z)', onClick: undo }, '-', { label: 'Group Rows (Alt+Shift+Right)' }, { label: 'Zoom 100%', active: true }, { label: 'Print...' }] },
      { label: 'Help', items: [{ label: 'Keyboard Shortcuts (Ctrl+/)' }] },
      null,
    ]);
    expect(out.map((m) => m.label)).toEqual(['Edit']);
    expect(out[0].items.map((it) => (it === '-' ? '-' : it.label))).toEqual(['Undo', '-', 'Group Rows', 'Zoom 100%', 'Print...']);
    expect(out[0].items[0].onClick).toBe(undo);
    expect(out[0].items[3].checked).toBe(true);
  });
});

describe('the sheet on a phone', () => {
  const book = () => {
    const doc = seedSheetDoc(newSheetContent());
    const tab = snapshotOf(doc).tabs[0].id;
    writeCells(doc, tab, [{ r: 0, c: 0, v: 5 }]);
    return { doc, tab };
  };

  it('a computer keeps its toolbar and menus and gets no phone bar', () => {
    const { doc } = book();
    render(<SheetEditor doc={doc} canEdit title="Budget" />);
    const bar = screen.getByRole('toolbar', { name: 'Sheet tools' });
    for (const name of ['File', 'Edit', 'Insert', 'Format', 'Data', 'View', 'Help']) expect(within(bar).getByRole('button', { name })).toBeTruthy();
    expect(within(bar).getByLabelText('Number Format')).toBeTruthy();
    expect(document.querySelector('.nxs-pb')).toBeNull();
  });

  it('a phone gets the bar in place of the toolbar, and the bar changes the cell', () => {
    const { doc } = book();
    render(<SheetEditor doc={doc} canEdit title="Budget" phone />);
    expect(document.querySelector('.nxs-toolbar')).toBeNull();
    expect(document.querySelector('.nxs-pb')).toBeTruthy();
    expect(screen.queryByLabelText('Number Format')).toBeNull();
    tap('Bold');
    tap('Currency');
    expect(Object.values(snapshotOf(doc).tabs[0].cells)).toEqual([{ v: 5, s: { b: true, nf: 'currency' } }]);
    tap('Undo');
    expect(Object.values(snapshotOf(doc).tabs[0].cells)[0].s?.nf).toBeUndefined();
  });

  it('a viewer on a phone gets the grid and no bar', () => {
    const { doc } = book();
    render(<SheetEditor doc={doc} canEdit={false} title="Budget" phone />);
    expect(screen.getByRole('grid')).toBeTruthy();
    expect(document.querySelector('.nxs-pb')).toBeNull();
    expect(document.querySelector('.nxs-toolbar')).toBeNull();
  });

  it('the Menu sheet draws the computer\'s menus, with the page\'s own first, and runs a command', () => {
    const { doc } = book();
    const onClose = vi.fn();
    const history = vi.fn();
    render(<SheetEditor doc={doc} canEdit title="Budget" phone phoneMenuOpen onPhoneMenuClose={onClose}
      phoneMenuExtra={[{ label: 'Sheet', items: [{ label: 'Version History', onClick: history }] }]} />);
    const menu = screen.getByRole('menu', { name: 'Menu' });
    expect(within(menu).getAllByRole('menuitem').map((b) => b.textContent)).toEqual(['Sheet', 'File', 'Edit', 'Insert', 'Format', 'Data', 'View']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'File' }));
    const file = screen.getByRole('menu', { name: 'File' });
    for (const name of ['Download as .xlsx', 'Download as PDF', 'Print...']) expect(within(file).getByRole('menuitem', { name })).toBeTruthy();
    fireEvent.click(within(file).getByRole('button', { name: /Menu/ }));
    fireEvent.click(within(screen.getByRole('menu', { name: 'Menu' })).getByRole('menuitem', { name: 'Edit' }));
    expect(within(screen.getByRole('menu', { name: 'Edit' })).getByRole('menuitem', { name: 'Fill Down' })).toBeTruthy();   // no "(Ctrl+D)"
  });

  it('a second tap on the selected cell opens it for typing', () => {
    const { doc } = book();
    render(<SheetEditor doc={doc} canEdit title="Budget" phone />);
    const cell = document.querySelector('[data-r="0"][data-c="0"]');
    fireEvent.mouseDown(cell); fireEvent.mouseUp(cell);
    expect(document.querySelector('.nxs-cell-input')).toBeTruthy();   // A1 is selected when the sheet opens
  });

  it('on a computer one click only selects', () => {
    const { doc } = book();
    render(<SheetEditor doc={doc} canEdit title="Budget" />);
    const cell = document.querySelector('[data-r="0"][data-c="0"]');
    fireEvent.mouseDown(cell); fireEvent.mouseUp(cell);
    expect(document.querySelector('.nxs-cell-input')).toBeNull();
  });
});
