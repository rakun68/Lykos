import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { onUtf8 } from "./utf8.js";

describe("onUtf8", () => {
  it("joins a character split across two chunks, and reports one the stream cut off", () => {
    const stream = new EventEmitter();
    let text = "";
    onUtf8(stream, (t) => (text += t));
    const bytes = Buffer.from("xế🚀");
    for (const byte of bytes) stream.emit("data", Buffer.from([byte]));
    assert.equal(text, "xế🚀");
    stream.emit("data", Buffer.from([0xf0, 0x9f]));
    stream.emit("end");
    assert.equal(text, "xế🚀\ufffd");
  });
});
