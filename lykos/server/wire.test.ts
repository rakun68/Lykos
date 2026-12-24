import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { Socket } from "node:net";
import { describe, it } from "node:test";
import { LineReader } from "./wire.js";

describe("LineReader", () => {
  it("joins lines cut anywhere, a character cut in two included", async () => {
    const socket = new PassThrough();
    const reader = new LineReader(socket as unknown as Socket);
    const values = [{ a: "é" }, { b: "x".repeat(5000) }, { c: 3 }];
    const bytes = Buffer.from(values.map((v) => JSON.stringify(v)).join("\n\n") + "\n");
    for (let i = 0; i < bytes.length; i += 7) socket.write(bytes.subarray(i, i + 7));
    for (const v of values) assert.deepEqual(await reader.next(), v);
  });

  it("reads a 24 MB line sent in small pieces without copying it at each one", async () => {
    const socket = new PassThrough();
    const reader = new LineReader(socket as unknown as Socket);
    const line = Buffer.from(`${JSON.stringify("x".repeat(24 * 1024 * 1024))}\n`);
    const started = Date.now();
    for (let i = 0; i < line.length; i += 16 * 1024) socket.write(line.subarray(i, i + 16 * 1024));
    assert.equal(((await reader.next()) as string).length, 24 * 1024 * 1024);
    assert.ok(Date.now() - started < 10_000, "searching the whole line again at each piece takes minutes");
  });
});
