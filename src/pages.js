/**
 * Cursor-backed paging over complete in-memory streams. Cursors live in a
 * process-local map owned by the plugin instance, so an unloaded plugin or a
 * restarted host knows nothing about an old cursor and answers
 * `CURSOR_UNKNOWN`, as the spec requires.
 * @module dsh-graceful-terminal/pages
 */

import { CursorUnknownError } from './errors.js';
import { decodeUtf8Prefix } from './utf8.js';

const encoder = new TextEncoder();

/**
 * @typedef {object} PageState
 * @property {Uint8Array} bytes complete stream bytes held in memory.
 * @property {number} offset next unread byte.
 * @property {string | null} spillPath complete-stream file when the executor kept one.
 * @property {boolean} spilled whether `bytes` holds only the executor's tail.
 */

/**
 * In-memory page store bounded by bytes; entries belong to one plugin instance.
 */
export class PageStore {
  /**
   * @param {{ maxBytes?: number, maxSources?: number }} [options] retention bounds.
   */
  constructor(options = {}) {
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
    this.maxSources = options.maxSources ?? 64;
    /** @type {Map<string, PageState>} */
    this.entries = new Map();
    this.retainedBytes = 0;
    this.counter = 0;
  }

  /**
   * Register a complete stream and build its first page.
   * @param {string} text complete stream text for in-memory sources, or the executor's retained tail for spilled sources.
   * @param {{ maxBytes: number, spillPath?: string | null, spilled?: boolean }} options page budget, spill file, and whether text is only a tail.
   * @returns {import('./utf8.js').OutputChunk} the first page.
   */
  add(text, options) {
    const bytes = encoder.encode(text ?? '');
    const spillPath = options.spillPath ?? null;
    const spilled = options.spilled === true;
    if (bytes.length === 0) {
      return { text: '', bytes: 0, truncated: spilled, cursor: null, spill_path: spillPath };
    }
    const token = this.#token();
    const state = { bytes, offset: 0, spillPath, spilled };
    this.entries.set(token, state);
    this.retainedBytes += bytes.length;
    this.#evict(token);
    return this.#page(token, options.maxBytes, true);
  }

  /**
   * Read the next page for a cursor returned earlier by this store.
   * @param {string} cursor cursor token returned by a previous page.
   * @param {number} maxBytes page budget.
   * @returns {{ text: string, bytes: number, cursor: string | null, done: boolean }} the page.
   */
  next(cursor, maxBytes) {
    if (!this.entries.has(cursor)) throw new CursorUnknownError(cursor);
    const page = this.#page(cursor, maxBytes, false);
    if (page.cursor === null) this.#drop(cursor);
    return { text: page.text, bytes: page.bytes, cursor: page.cursor, done: page.cursor === null };
  }

  /**
   * Build the page starting at the current offset and advance the state.
   * @param {string} token cursor for this state.
   * @param {number} maxBytes page budget.
   * @param {boolean} first whether this is the first page of a stream.
   * @returns {import('./utf8.js').OutputChunk} the page.
   */
  #page(token, maxBytes, first) {
    const state = this.entries.get(token);
    const total = state.bytes.length;
    const slice = state.bytes.subarray(state.offset, total);
    let decoded = decodeUtf8Prefix(slice, maxBytes);
    if (decoded.consumed === 0 && slice.length > 0) {
      // One code point is wider than the page budget: hand it over whole.
      const whole = new TextDecoder('utf-8').decode(slice);
      const firstChar = [...whole][0] ?? '';
      decoded = { text: firstChar, consumed: encoder.encode(firstChar).length };
    }
    state.offset += decoded.consumed;
    const more = state.offset < total;
    return {
      text: decoded.text,
      bytes: encoder.encode(decoded.text).length,
      truncated: more || state.spilled || (first && state.offset < total),
      cursor: more ? token : null,
      spill_path: state.spillPath,
    };
  }

  /** @param {string} preferred token whose entry survives eviction when possible. */
  #evict(preferred) {
    while (this.retainedBytes > this.maxBytes || this.entries.size > this.maxSources) {
      /** @type {string | null} */
      let victim = null;
      for (const key of this.entries.keys()) {
        if (key !== preferred) {
          victim = key;
          break;
        }
      }
      if (victim === null) break;
      this.#drop(victim);
    }
  }

  /** @param {string} token entry token. */
  #drop(token) {
    const state = this.entries.get(token);
    if (state === undefined) return;
    this.entries.delete(token);
    this.retainedBytes -= state.bytes.length;
  }

  /** @returns {string} a fresh opaque cursor token. */
  #token() {
    this.counter += 1;
    return `c${this.counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /** Release every entry; unloaded plugins invalidate outstanding cursors. */
  clear() {
    this.entries.clear();
    this.retainedBytes = 0;
  }
}
