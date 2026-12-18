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
/** Total base64 characters of pictures one replayed transcript sends to the renderer. */
const REPLAY_BUDGET_CHARS = 20 * 1024 * 1024;

/** Decoded size in bytes of a base64 string. */
const decodedBytes = (b64) => Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

/**
 * `{ kind: 'image', mediaType, data, bytes, name }` for one image block, or
 * null for anything else.
 */
function imagePart(block, name = '') {
  const source = block?.type === 'image' ? block.source : null;
  if (source?.type !== 'base64' || !IMAGE_TYPES.has(source.media_type)) return null;
  const data = source.data;
  if (typeof data !== 'string' || !data || !BASE64.test(data)) return null;
  return {
    kind: 'image',
    mediaType: source.media_type,
    data,
    bytes: decodedBytes(data),
    name: typeof name === 'string' ? name : '',
  };
}

/** The image parts among a message's content blocks, in order. */
const imageParts = (blocks) => (Array.isArray(blocks) ? blocks : []).map((b) => imagePart(b)).filter(Boolean);

/**
 * Keep the pictures of a replayed transcript within a total budget, newest
 * messages first: past it an image keeps its size but its `data` becomes null.
 */
function limitImageData(turns, budget = REPLAY_BUDGET_CHARS) {
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const images = (turns[i].parts || []).filter((p) => p.kind === 'image' && p.data);
    // Last picture of a message first, so a message is cut from its end.
    for (let j = images.length - 1; j >= 0; j--) {
      if (used + images[j].data.length > budget) images[j].data = null;
      else used += images[j].data.length;
    }
  }
  return turns;
}

module.exports = { imagePart, imageParts, limitImageData, IMAGE_TYPES, REPLAY_BUDGET_CHARS };
