'use strict';
/**
 * Images on a user message, as the parts the transcript shows. Pure: used by
 * the live send (the blocks Claude Code was given) and by replay (the blocks
 * in the session file), so both draw the same thumbnails.
 *
 * The renderer builds an <img> from `data` with a data: URL, so only formats
 * a browser draws as a plain picture are let through, and the data must be
 * strictly base64. Anything else is dropped.
 */

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** Past this many base64 characters a picture is not sent to the renderer; its chip says so. */
const MAX_PREVIEW_CHARS = 8 * 1024 * 1024;

/** Decoded size in bytes of a base64 string. */
const decodedBytes = (b64) => Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

/**
 * `{ kind: 'image', mediaType, data, bytes, name }` for one image block, or
 * null for anything else. `data` is null when the picture is too big to preview.
 */
function imagePart(block, name = '') {
  const source = block?.type === 'image' ? block.source : null;
  if (source?.type !== 'base64' || !IMAGE_TYPES.has(source.media_type)) return null;
  const data = source.data;
  if (typeof data !== 'string' || !data || !BASE64.test(data)) return null;
  return {
    kind: 'image',
    mediaType: source.media_type,
    data: data.length > MAX_PREVIEW_CHARS ? null : data,
    bytes: decodedBytes(data),
    name: typeof name === 'string' ? name : '',
  };
}

/** The image parts among a message's content blocks, in order. */
const imageParts = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => imagePart(b)).filter(Boolean);

module.exports = { imagePart, imageParts, IMAGE_TYPES, MAX_PREVIEW_CHARS };
