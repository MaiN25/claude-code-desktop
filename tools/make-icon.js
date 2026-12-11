'use strict';
/*
 * Build a black Claude mark icon set from the installed Claude.app artwork.
 * Runs under Electron so a real canvas does the pixel work and the resampling.
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const SRC = '/tmp/ccd-icon/claude.iconset/icon_512x512@2x.png';
const OUT = process.argv[2] || '/tmp/ccd-icon/out';

const SIZES = [
  ['icon_16x16.png', 16], ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32], ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128], ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256], ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512], ['icon_512x512@2x.png', 1024],
];

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 64, height: 64 });
  await win.loadURL('data:text/html,<html><body></body></html>');
  const dataUrl = 'data:image/png;base64,' + fs.readFileSync(SRC).toString('base64');

  const out = await win.webContents.executeJavaScript(`(async () => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = ${JSON.stringify(dataUrl)}; });
    const W = img.width, H = img.height;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, W, H).data;

    // The mark is cream, the plate behind it terracotta. Projecting each pixel
    // onto the line between those two colours gives a soft 0..1 "how much mark"
    // value, which keeps the original anti-aliasing instead of hard edges.
    const MARK = [245, 230, 219], PLATE = [217, 119, 87];
    const d = [MARK[0]-PLATE[0], MARK[1]-PLATE[1], MARK[2]-PLATE[2]];
    const dd = d[0]*d[0] + d[1]*d[1] + d[2]*d[2];
    const soft = new Float32Array(W * H);
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      if (px[p+3] < 24) continue;
      const t = ((px[p]-PLATE[0])*d[0] + (px[p+1]-PLATE[1])*d[1] + (px[p+2]-PLATE[2])*d[2]) / dd;
      soft[i] = t <= 0 ? 0 : t >= 1 ? 1 : t;
    }

    // The plate carries a fine speckle texture that also reads as cream, so keep
    // only the largest connected blob: every ray meets at the centre, so the
    // mark is a single component and the specks are not part of it.
    const solid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) solid[i] = soft[i] > 0.45 ? 1 : 0;
    const seen = new Uint8Array(W * H);
    let best = null, bestSize = 0;
    const stack = new Int32Array(W * H);
    for (let start = 0; start < W * H; start++) {
      if (!solid[start] || seen[start]) continue;
      let top = 0, size = 0;
      const members = [];
      stack[top++] = start; seen[start] = 1;
      while (top) {
        const at = stack[--top];
        members.push(at); size++;
        const x = at % W, y = (at - x) / W;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const n = ny * W + nx;
          if (solid[n] && !seen[n]) { seen[n] = 1; stack[top++] = n; }
        }
      }
      if (size > bestSize) { bestSize = size; best = members; }
    }
    const keep = new Uint8Array(W * H);
    for (const i of best) {
      const x = i % W, y = (i - x) / W;
      // Grow by 2px so the soft anti-aliased rim is kept, not clipped.
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < W && ny < H) keep[ny * W + nx] = 1;
      }
    }

    // Repaint in place: the plate becomes black, the mark keeps its light tone,
    // and the source alpha is carried over untouched so the rounded-square
    // silhouette and its shadow stay exactly as Apple's icon grid expects.
    const INK = [0, 0, 0];
    const plated = ctx.createImageData(W, H);
    let markPixels = 0;
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      const t = keep[i] ? soft[i] : 0;
      if (t > 0.5) markPixels++;
      plated.data[p]   = Math.round(INK[0] + (MARK[0] - INK[0]) * t);
      plated.data[p+1] = Math.round(INK[1] + (MARK[1] - INK[1]) * t);
      plated.data[p+2] = Math.round(INK[2] + (MARK[2] - INK[2]) * t);
      plated.data[p+3] = px[p+3];
    }
    const flat = document.createElement('canvas'); flat.width = W; flat.height = H;
    flat.getContext('2d').putImageData(plated, 0, 0);

    // Also keep a bare glyph, light on transparent, for in-app use.
    const glyph = ctx.createImageData(W, H);
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      const t = keep[i] ? soft[i] : 0;
      glyph.data[p] = 0; glyph.data[p+1] = 0; glyph.data[p+2] = 0;
      glyph.data[p+3] = Math.round(t * 255);
    }
    const bare = document.createElement('canvas'); bare.width = W; bare.height = H;
    bare.getContext('2d').putImageData(glyph, 0, 0);

    const sizes = ${JSON.stringify(SIZES)};
    const files = {};
    for (const [name, size] of sizes) {
      const o = document.createElement('canvas'); o.width = size; o.height = size;
      const octx = o.getContext('2d');
      octx.imageSmoothingEnabled = true;
      octx.imageSmoothingQuality = 'high';
      octx.drawImage(flat, 0, 0, W, H, 0, 0, size, size);
      files[name] = o.toDataURL('image/png');
    }
    const markCanvas = document.createElement('canvas'); markCanvas.width = 256; markCanvas.height = 256;
    const mctx = markCanvas.getContext('2d');
    mctx.imageSmoothingEnabled = true; mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(bare, 0, 0, W, H, 0, 0, 256, 256);
    files['mark-256.png'] = markCanvas.toDataURL('image/png');

    return { files, markPixels, W, H };
  })()`);

  fs.mkdirSync(OUT, { recursive: true });
  for (const [name, data] of Object.entries(out.files)) {
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data.split(',')[1], 'base64'));
  }
  console.log(JSON.stringify({ markPixels: out.markPixels, source: `${out.W}x${out.H}`, wrote: Object.keys(out.files).length }));
  app.exit(0);
});
