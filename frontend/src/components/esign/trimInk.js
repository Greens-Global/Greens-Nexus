// The drawn part of a signature canvas, without the blank pad around it: the
// blank space shrank every signature inside its box (Neil, 12/22/2026).
export function trimInk(canvas, pad = 6) {
  const { width, height } = canvas;
  const px = canvas.getContext('2d')?.getImageData?.(0, 0, width, height)?.data;
  if (!px) return canvas;
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!px[(y * width + x) * 4 + 3]) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return canvas;
  const x = Math.max(0, left - pad), y = Math.max(0, top - pad);
  const out = document.createElement('canvas');
  out.width = Math.min(width, right + 1 + pad) - x;
  out.height = Math.min(height, bottom + 1 + pad) - y;
  out.getContext('2d').drawImage(canvas, -x, -y);
  return out;
}
