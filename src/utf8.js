/**
 * UTF-8 chunking that never splits a multi-byte character, plus the output
 * chunk type shared by `term_run` and `term_output`.
 * @module dsh-graceful-terminal/utf8
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * UTF-8 byte length of a string.
 * @param {string} text the string to measure.
 * @returns {number} byte length.
 */
export function byteLength(text) {
  return encoder.encode(text).length;
}

/**
 * Longest prefix of `text` whose UTF-8 encoding fits `maxBytes`, ending on a
 * code point boundary. Returns an empty string when even one character does
 * not fit.
 * @param {string} text the text to take a prefix of.
 * @param {number} maxBytes positive byte budget.
 * @returns {{ text: string, bytes: number }} the prefix and its UTF-8 length.
 */
export function takeUtf8Prefix(text, maxBytes) {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return { text: text.slice(0, end), bytes };
}

/**
 * Cut raw output bytes at a UTF-8 character boundary, returning the decoded
 * text and the byte offset that was consumed.
 * @param {Uint8Array} bytes raw stream bytes.
 * @param {number} maxBytes byte budget.
 * @returns {{ text: string, consumed: number }} decoded text and the consumed byte count.
 */
export function decodeUtf8Prefix(bytes, maxBytes) {
  const limit = Math.min(bytes.length, maxBytes);
  if (limit <= 0) return { text: '', consumed: 0 };
  // Step back while the byte at `end` is a continuation byte (10xxxxxx): a
  // leading byte must start the consumed slice.
  let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  if (end === 0) return { text: '', consumed: 0 };
  // If the sequence starting at `end - 1` would run past the limit, exclude it.
  const lead = bytes[end - 1];
  const width = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const last = end - 1 + width;
  if (last > limit && last <= bytes.length) end -= 1;
  const text = decoder.decode(bytes.subarray(0, end), { stream: false });
  return { text, consumed: end };
}

/**
 * @typedef {object} OutputChunk
 * @property {string} text the bytes of this chunk, decoded as UTF-8.
 * @property {number} bytes UTF-8 byte length of `text` as retained here.
 * @property {boolean} truncated whether the source stream had more bytes than this page.
 * @property {string | null} cursor token for the next page, or null when the page is complete.
 * @property {string | null} spill_path the executor's complete-stream file when one exists.
 */
