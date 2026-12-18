'use strict';
/**
 * Shrinks an image before it is sent, to keep token cost down. Claude resizes
 * anything past 1568 px on the long edge or about 1.15 megapixels anyway, so
 * the extra pixels are paid for in upload size and nothing else. Done in memory
 * with Electron's nativeImage: the user's file is never touched.
 */

const fs = require('node:fs');

const MAX_EDGE = 1568;
const MAX_PIXELS = 1_150_000;
const MAX_FALLBACK_BYTES = 5 * 1024 * 1024;
const JPEG_QUALITY = 85;

/** Size to send: long edge <= 1568, <= ~1.15 MP, same aspect ratio, never larger than the original. */
function fitSize(width, height) {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  if (scale >= 1) return { width, height };
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

/** Claude's own estimate: about width x height / 750 tokens. */
const estimateTokens = (width, height) => Math.ceil((width * height) / 750);

/** The smallest of `candidates` ({ data, mediaType }), by byte length. */
const smallest = (candidates) => candidates.reduce((a, b) => (b.data.length < a.data.length ? b : a));

/** One-line text for a chip tooltip. */
function describe({ width, height, outWidth, outHeight }) {
  const tokens = estimateTokens(outWidth, outHeight).toLocaleString('en-US');
  const size = width === outWidth && height === outHeight ? `${width}×${height}` : `${width}×${height} → ${outWidth}×${outHeight}`;
  return `${size}, ~${tokens} tokens`;
}

/** True when any pixel of a BGRA bitmap is not fully opaque. */
function hasAlpha(bitmap) {
  for (let i = 3; i < bitmap.length; i += 4) if (bitmap[i] !== 255) return true;
  return false;
}

/**
 * The block data for an image file: { data (Buffer), mediaType, info } or null
 * when it cannot be sent (compression failed and the original is over 5 MB).
 */
function prepareImage(file, originalType) {
  const original = fs.readFileSync(file);
  try {
    const { nativeImage } = require('electron');
    let image = nativeImage.createFromBuffer(original);
    if (image.isEmpty()) throw new Error('unreadable');
    const { width, height } = image.getSize();
    const fit = fitSize(width, height);
    const resized = fit.width !== width || fit.height !== height;
    if (resized) image = image.resize({ width: fit.width, height: fit.height, quality: 'best' });
    const candidates = [{ data: image.toPNG(), mediaType: 'image/png' }];
    // JPEG has no transparency; a PNG with any is kept as PNG.
    if (!hasAlpha(image.toBitmap())) candidates.push({ data: image.toJPEG(JPEG_QUALITY), mediaType: 'image/jpeg' });
    // Unchanged pixels in a format the API takes: the file itself may already be the smallest.
    if (!resized && (originalType === 'image/png' || originalType === 'image/jpeg')) candidates.push({ data: original, mediaType: originalType });
    const best = smallest(candidates);
    return { ...best, info: { width, height, outWidth: fit.width, outHeight: fit.height } };
  } catch {
    return original.length <= MAX_FALLBACK_BYTES ? { data: original, mediaType: originalType, info: null } : null;
  }
}

/** Sizes and token estimate for the chip tooltip; null when unreadable. */
function imageInfo(file) {
  try {
    const { nativeImage } = require('electron');
    const { width, height } = nativeImage.createFromBuffer(fs.readFileSync(file)).getSize();
    const fit = fitSize(width, height);
    if (!width || !height) return null;
    const info = { width, height, outWidth: fit.width, outHeight: fit.height };
    return { ...info, text: describe(info) };
  } catch {
    return null;
  }
}

module.exports = { fitSize, estimateTokens, smallest, describe, hasAlpha, prepareImage, imageInfo, MAX_EDGE, MAX_PIXELS };
