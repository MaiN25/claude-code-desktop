'use strict';
/**
 * What a chat feeds Claude Code: the streaming input queue and the content
 * of each message.
 *
 * A query given an async iterable as its prompt stays open for many turns,
 * and only a streaming query gets `canUseTool`, which the in-chat permission
 * cards need. The queue is that iterable: the chat pushes a message whenever
 * the person sends one.
 */

const path = require('node:path');
const { prepareImage } = require('./image-prep');
const { imagePart } = require('./user-images');

const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** Push-driven async iterable used as the query's streaming input. */
class InputQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }

  push(item) {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close() {
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/**
 * Build Messages API content blocks from typed text plus any attachments.
 * `images` is what the transcript shows for the images that were really sent
 * (the compressed copies), with the file's name.
 */
function buildMessage(text, attachments = []) {
  const blocks = [];
  const images = [];
  const notes = [];

  for (const file of attachments) {
    const mediaType = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (mediaType) {
      try {
        const img = prepareImage(file, mediaType);
        if (img) {
          const block = { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data.toString('base64') } };
          blocks.push(block);
          const part = imagePart(block, path.basename(file));
          if (part) images.push(part);
          continue;
        }
        // Too big to send as is and could not be shrunk: mention the path instead.
      } catch {
        /* fall through to a path mention */
      }
    }
    // Non-images are handed over as paths: Claude Code's own file tools read
    // them, which keeps large files out of the prompt.
    notes.push(file);
  }

  let prompt = text || '';
  if (notes.length) {
    const list = notes.map((f) => `- ${f}`).join('\n');
    prompt = `${prompt}${prompt ? '\n\n' : ''}Attached file${notes.length > 1 ? 's' : ''}:\n${list}`;
  }
  if (prompt.trim() || !blocks.length) blocks.push({ type: 'text', text: prompt });
  return { content: blocks, images };
}

/** Just the content blocks of `buildMessage`. */
const buildContent = (text, attachments) => buildMessage(text, attachments).content;

/**
 * The /compact message. The steer keeps what the next turns need and drops
 * what can be fetched again; the user's own instructions come after it.
 */
function compactText(instructions) {
  let steer = 'Keep: the current goal, decisions made and why, open tasks, file paths and names touched, '
    + 'unresolved errors. Condense: finished work to one line each. Drop: raw tool output, file contents '
    + 'and logs that can be read again.';
  const extra = typeof instructions === 'string' ? instructions.trim().slice(0, 2000) : '';
  if (extra) steer += ` Also: ${extra}`;
  return `/compact ${steer}`;
}

module.exports = { InputQueue, buildContent, buildMessage, compactText };
