// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { trimInk } from './trimInk';

const canvasWith = (width, height, inked) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (const [x, y] of inked) data[(y * width + x) * 4 + 3] = 255;
  return { width, height, getContext: () => ({ getImageData: () => ({ data }) }) };
};

it('keeps the ink and a small margin, and leaves an empty pad alone', () => {
  const drawImage = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => ({ drawImage });
  const out = trimInk(canvasWith(200, 100, [[50, 40], [90, 60]]), 6);
  expect([out.width, out.height]).toEqual([53, 33]);
  expect(drawImage.mock.calls[0].slice(1)).toEqual([-44, -34]);
  const empty = canvasWith(20, 10, []);
  expect(trimInk(empty)).toBe(empty);
});
