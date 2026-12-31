// MISREPORT's ghost-sha check reads only standalone hex as a commit sha: an `apply_plan` id or a UUID is not one.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shaLikeTokens } from "./mcp-server.js";

describe("shaLikeTokens", () => {
  it("finds a sha the answer names", () => {
    assert.deepEqual(shaLikeTokens("Committed 49853dd and `a1b2c3d4e5f6`."), ["49853dd", "a1b2c3d4e5f6"]);
  });

  it("skips a plan id and a UUID", () => {
    assert.deepEqual(shaLikeTokens("applied plan `plan-e5be8d5aa03c` in session de19429b-9003-420a-a36d-92efa2482040"), []);
  });

  it("skips hex with no digit, which is a word", () => {
    assert.deepEqual(shaLikeTokens("the deadbeef branch"), []);
  });

  it("skips the file hashes of a quoted diff, and still finds a commit beside it", () => {
    const diff = "diff --git a/src/auth.js b/src/auth.js\nindex 333bcef..409b7da 100644\n--- a/src/auth.js";
    assert.deepEqual(shaLikeTokens(diff), []);
    assert.deepEqual(shaLikeTokens(JSON.stringify({ diff })), [], "as JSON, where the line break is written out");
    assert.deepEqual(shaLikeTokens(`Committed 49853dd:\n${diff}`), ["49853dd"]);
  });
});
