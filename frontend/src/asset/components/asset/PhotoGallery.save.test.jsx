import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

const h = vi.hoisted(() => ({ up: [] }));
vi.mock('../../lib/upload.js', () => ({ storeAssetImage: vi.fn(() => new Promise((r) => { h.up.push(r); })) }));
const { PhotoGallery } = await import('./PhotoGallery.jsx');
const { editGuard } = await import('../../lib/editGuard.js');

const A = { id: 'a', name: 'A', images: ['a1.jpg'] };
const open = (onSave) => {
  const r = render(<PhotoGallery p={A} onSave={onSave} />);
  if (!screen.queryByRole('button', { name: 'Edit' })) fireEvent.click(screen.getByRole('button', { name: /^Media/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  return r;
};
const pick = (c) => fireEvent.change(c.querySelector('input[type=file]'), { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } });
beforeEach(() => { h.up = []; });
afterEach(cleanup);

// 01/01/2027: Save pressed while a picture was uploading kept the list without it.
describe('PhotoGallery saving', () => {
  it('waits for a picture that is still uploading', async () => {
    const onSave = vi.fn();
    const { container } = open(onSave);
    pick(container);
    expect(screen.getByRole('button', { name: 'Uploading…' }).disabled).toBe(true);
    await act(async () => h.up[0]('new.jpg'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(['a1.jpg', 'new.jpg'], 'a');
  });

  it('counts as unsaved work only while something changed', async () => {
    const { container } = open(vi.fn());
    expect(editGuard.anyDirty()).toBe(false);
    pick(container);
    expect(editGuard.anyDirty()).toBe(true);
    await act(async () => h.up[0]('new.jpg'));
    expect(editGuard.anyDirty()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(editGuard.anyDirty()).toBe(false);
  });

  it('saved on the way out, a late upload still lands on the asset it was for', async () => {
    const onSave = vi.fn();
    const { container, unmount } = open(onSave);
    pick(container);
    act(() => editGuard.saveAll());
    unmount();
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => h.up[0]('late.jpg'));
    expect(onSave).toHaveBeenCalledWith(['a1.jpg', 'late.jpg'], 'a');
    expect(editGuard.anyDirty()).toBe(false);
  });
});
