import { RouterOsError } from "./routeros.errors";

/**
 * MikroTik RouterOS native API wire format (the same over plain TCP and over TLS).
 *
 * A *sentence* is a list of *words* ended by an empty word. Each word is its length (1–5 bytes, see
 * `encodeLength`) followed by that many bytes. Replies start with `!re` (one result row), `!done`,
 * `!trap` (error), `!fatal` (connection is closing) or `!empty` (RouterOS 7.18+: nothing matched).
 * Attributes are `=name=value` words; `.tag=N` ties a reply to the command that carried the same tag.
 */

/** Hard limits so a broken or hostile peer can't make the backend buffer without end. */
export const MAX_WORD_BYTES = 64 * 1024;
export const MAX_SENTENCE_WORDS = 1024;
export const MAX_BUFFERED_BYTES = 1024 * 1024;

export function encodeLength(length: number): Buffer {
  if (!Number.isInteger(length) || length < 0) throw new RangeError("Invalid word length.");
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x4000) return Buffer.from([(length >> 8) | 0x80, length & 0xff]);
  if (length < 0x200000) return Buffer.from([(length >> 16) | 0xc0, (length >> 8) & 0xff, length & 0xff]);
  if (length < 0x10000000) return Buffer.from([(length >>> 24) | 0xe0, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
  return Buffer.from([0xf0, (length >>> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
}

export function encodeWord(word: string): Buffer {
  const bytes = Buffer.from(word, "utf8");
  return Buffer.concat([encodeLength(bytes.length), bytes]);
}

export function encodeSentence(words: readonly string[]): Buffer {
  return Buffer.concat([...words.map(encodeWord), Buffer.from([0])]);
}

/** Reads a length prefix at `offset`. Returns null when more bytes are needed. */
export function decodeLength(buf: Buffer, offset: number): { length: number; size: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset];
  let size: number;
  let length: number;
  if ((first & 0x80) === 0x00) { size = 1; length = first; }
  else if ((first & 0xc0) === 0x80) { size = 2; if (offset + size > buf.length) return null; length = ((first & 0x3f) << 8) | buf[offset + 1]; }
  else if ((first & 0xe0) === 0xc0) { size = 3; if (offset + size > buf.length) return null; length = ((first & 0x1f) << 16) | (buf[offset + 1] << 8) | buf[offset + 2]; }
  else if ((first & 0xf0) === 0xe0) { size = 4; if (offset + size > buf.length) return null; length = ((first & 0x0f) * 0x1000000) + (buf[offset + 1] << 16) + (buf[offset + 2] << 8) + buf[offset + 3]; }
  else if (first === 0xf0) { size = 5; if (offset + size > buf.length) return null; length = buf.readUInt32BE(offset + 1); }
  else throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { detailCode: "BAD_LENGTH_PREFIX" });
  return { length, size };
}

/** Incremental decoder: feed it socket chunks, get back complete sentences. */
export class SentenceDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private words: string[] = [];

  push(chunk: Buffer): string[][] {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length > MAX_BUFFERED_BYTES) throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { detailCode: "REPLY_TOO_LARGE" });
    const sentences: string[][] = [];
    let offset = 0;
    for (;;) {
      const prefix = decodeLength(this.buffer, offset);
      if (!prefix) break;
      if (prefix.length > MAX_WORD_BYTES) throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { detailCode: "WORD_TOO_LARGE" });
      if (offset + prefix.size + prefix.length > this.buffer.length) break;
      const start = offset + prefix.size;
      offset = start + prefix.length;
      if (prefix.length === 0) {
        if (this.words.length) sentences.push(this.words);
        this.words = [];
        continue;
      }
      this.words.push(this.buffer.toString("utf8", start, offset));
      if (this.words.length > MAX_SENTENCE_WORDS) throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { detailCode: "SENTENCE_TOO_LONG" });
    }
    this.buffer = this.buffer.subarray(offset);
    return sentences;
  }
}

export type ReplyType = "!re" | "!done" | "!trap" | "!fatal" | "!empty";
export interface Reply {
  type: ReplyType;
  tag: string | null;
  attributes: Record<string, string>;
  /** `!fatal` carries a bare reason word instead of attributes. */
  fatalReason?: string;
}

const REPLY_TYPES = new Set<string>(["!re", "!done", "!trap", "!fatal", "!empty"]);

export function parseReply(sentence: readonly string[]): Reply {
  const [head, ...rest] = sentence;
  if (!head || !REPLY_TYPES.has(head)) throw new RouterOsError("ROUTEROS_PROTOCOL_ERROR", { detailCode: "UNKNOWN_REPLY" });
  const reply: Reply = { type: head as ReplyType, tag: null, attributes: {} };
  for (const word of rest) {
    if (word.startsWith(".tag=")) reply.tag = word.slice(5);
    else if (word.startsWith("=")) {
      const eq = word.indexOf("=", 1);
      if (eq === -1) reply.attributes[word.slice(1)] = "";
      else reply.attributes[word.slice(1, eq)] = word.slice(eq + 1);
    } else if (reply.type === "!fatal") reply.fatalReason = word;
  }
  return reply;
}
