import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rewindPointLabel } from "./session/rewind.js";
import { headOf, tailOf } from "./text-cut.js";

const E = "\u{1F600}";

describe("cutting without splitting a character", () => {
  it("keeps a head's pair whole when it fits, and drops it when the cut lands inside it", () => {
    assert.equal(headOf(`ab${E}c`, 4), `ab${E}`);
    assert.equal(headOf(`ab${E}c`, 3), "ab");
    assert.equal(headOf(`abc${E}`, 3), "abc");
    assert.equal(headOf("abc", 5), "abc");
    assert.equal(headOf(`${E}`, 1), "");
  });

  it("keeps a tail's pair whole when it fits, and drops it when the cut lands inside it", () => {
    assert.equal(tailOf(`a${E}bc`, 4), `${E}bc`);
    assert.equal(tailOf(`a${E}bc`, 3), "bc");
    assert.equal(tailOf(`${E}abc`, 3), "abc");
    assert.equal(tailOf("abc", 5), "abc");
  });

  it("leaves a lone half already in the text as it is", () => {
    assert.equal(headOf("ab\ud83dc", 3), "ab\ud83d");
    assert.equal(tailOf("a\ude00bc", 3), "\ude00bc");
  });
});

describe("a rewind picker's label (TC-1)", () => {
  it("clips a prompt without splitting an emoji", () => {
    assert.equal(rewindPointLabel({ text: `${"x".repeat(71)}${E} and more`, turn: 3 }), `${"x".repeat(71)}…  (turn 3)`);
    assert.equal(rewindPointLabel({ text: `${"x".repeat(70)}${E} and more`, turn: undefined }), `${"x".repeat(70)}${E}…`);
  });
});
