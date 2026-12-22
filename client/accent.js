// The main vivid colour of a picture, or null for grey ones. Pixels vote by hue, as in Echo's color.js (MIT).
const SIZE = 24;
export function accentOf(img) {
  try {
    const c = new OffscreenCanvas(SIZE, SIZE).getContext('2d', { willReadFrequently: true });
    c.drawImage(img, 0, 0, SIZE, SIZE);
    return vivid(c.getImageData(0, 0, SIZE, SIZE).data);
  } catch { return null; }
}
export function vivid(px) {
  const bins = {};
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2], M = Math.max(r, g, b), d = M - Math.min(r, g, b);
    if (!d) continue;
    const h = M === r ? ((g - b) / d + 6) % 6 : M === g ? (b - r) / d + 2 : (r - g) / d + 4;
    const w = (d / M) * (d / 255), e = (bins[Math.floor(h * 2)] ??= [0, 0, 0, 0]);
    e[0] += r * w; e[1] += g * w; e[2] += b * w; e[3] += w;
  }
  const top = Object.values(bins).sort((a, b) => b[3] - a[3])[0];
  if (!top || top[3] < 4) return null;
  const [r, g, b] = top.map((v) => Math.round(v / top[3]));
  return (r << 16) | (g << 8) | b;
}
