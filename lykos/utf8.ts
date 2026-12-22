// UTF-8 text cut or received in pieces, without splitting a character.

import { StringDecoder } from "node:string_decoder";

/** Prefix of `text` whose UTF-8 encoding is at most `maxBytes`, never splitting a code point. */
export function utf8Prefix(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

/** Suffix of `text` whose UTF-8 encoding is at most `maxBytes`. */
export function utf8Suffix(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/** The half of a readable stream `onUtf8` needs, so a test's emitter fits. */
interface DataStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

/** Calls `onText` with a stream's text. A character that spans two chunks arrives whole, in the second. */
export function onUtf8(stream: DataStream | null | undefined, onText: (text: string) => void): void {
  if (stream === null || stream === undefined) return;
  const decoder = new StringDecoder("utf8");
  stream.on("data", (chunk) => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (text.length > 0) onText(text);
  });
  stream.on("end", () => {
    const rest = decoder.end();
    if (rest.length > 0) onText(rest);
  });
}
