import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseReviewerFindings, renderReviewReport } from "./lykos-reviewer.js";

describe("reading a review", () => {
  for (const line of [
    "FINDING: sum multiplies",
    "- FINDING: sum multiplies",
    "**FINDING:** sum multiplies",
    "**FINDING**: sum multiplies",
    "1. FINDING: sum multiplies",
    "2) **FINDING 2:** sum multiplies",
    "### FINDING: sum multiplies",
    "> finding: sum multiplies",
  ]) {
    it(`reads ${JSON.stringify(line)}`, () => {
      assert.deepEqual(parseReviewerFindings(`Intro.\n\n${line}\nIt uses * at src/sum.ts:1.`), ["sum multiplies"]);
    });
  }

  it("reads the items under a Findings heading", () => {
    assert.deepEqual(parseReviewerFindings("## Findings\n1. one\n2. two\n## Notes\n- not one"), ["one", "two"]);
  });

  for (const text of ["NO_FINDINGS", "**NO_FINDINGS**", "I read it all.\n\nNo findings.", "FINDING: none", "## Findings\n- None"]) {
    it(`${JSON.stringify(text)} is a clean review`, () => assert.deepEqual(parseReviewerFindings(text), []));
  }

  for (const text of ["", "The change multiplies where it should add, which breaks every caller.", "I could not read the diff."]) {
    it(`${JSON.stringify(text)} is not`, () => {
      assert.equal(parseReviewerFindings(text), undefined);
      assert.match(renderReviewReport(undefined, "m", "s1"), /names no finding and does not say there is none.*lykos show s1/);
    });
  }

  it("a long run of markup is read at once", () => {
    const startedAt = Date.now();
    parseReviewerFindings("*".repeat(50_000));
    assert.ok(Date.now() - startedAt < 2_000);
  });
});
