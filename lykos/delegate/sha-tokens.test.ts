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
});
