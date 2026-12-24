import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toolEndData } from "../server/event-ui.js";
import { extractDiff } from "./renderers/conversation.js";
import { toolNote, toolSummary } from "./tool-line.js";

const text = (t: string, details?: unknown) => ({ content: [{ type: "text", text: t }], ...(details !== undefined ? { details } : {}) });

describe("a tool call's line", () => {
  it("says what the call was given", () => {
    assert.equal(toolSummary("read", { path: "a.ts" }), "a.ts");
    assert.equal(toolSummary("read", { path: "a.ts", offset: 40, limit: 20 }), "a.ts:40-59");
    assert.equal(toolSummary("grep", { pattern: "foo", path: "src" }), "foo in src");
    assert.equal(toolSummary("web_fetch", { url: "https://a.b" }), "https://a.b");
    assert.equal(toolSummary("web_search", { query: "rust pty" }), "rust pty");
    assert.equal(toolSummary("agent", { subagent_type: "explore", description: "Find the gate", prompt: "long" }), "explore: Find the gate");
    assert.equal(toolSummary("lsp", { action: "hover", line: 3 }), "action=hover line=3");
    assert.equal(toolSummary("tool_call", { name: "ast_grep", arguments: { pattern: "$A" } }), "ast_grep $A");
    assert.equal(toolSummary("todo", { items: [] }), "todo");
  });

  it("notes a failed shell's exit and drops the line that said so", () => {
    assert.deepEqual(toolNote("bash", {}, null, "boom\n\nCommand exited with code 101", true), { note: "exit 101", output: "boom" });
    assert.deepEqual(toolNote("bash", {}, null, "boom\nexit code 2", true), { note: "exit 2", output: "boom" });
    assert.equal(toolNote("bash", {}, null, "x\n\nCommand timed out after 30 seconds", true).note, "timed out after 30s");
    assert.deepEqual(toolNote("bash", {}, null, "fine", false), { output: "fine" });
  });

  it("leaves such a line alone when the command printed it itself", () => {
    assert.deepEqual(toolNote("bash", {}, null, "3 failed\nexit code 1", false), { output: "3 failed\nexit code 1" });
  });

  it("counts only a search it can count whole", () => {
    assert.equal(toolNote("grep", {}, text(""), "a.ts:1: x\na.ts:9: y", false).note, "2 matches");
    assert.equal(toolNote("grep", {}, text(""), "a.ts:1: x", false).note, "1 match");
    assert.equal(toolNote("grep", {}, text("", { matchLimitReached: 1 }), "a.ts:1: x\n\n[1 matches limit reached]", false).note, "1+ matches");
    assert.equal(toolNote("grep", { context: 2 }, text(""), "a.ts:1: x\na.ts-2- y", false).note, undefined);
    assert.equal(toolNote("grep", {}, text(""), "No matches found", false).note, "no matches");
    assert.equal(toolNote("glob", {}, text(""), "a.ts\nb.ts", false).note, "2 files");
    assert.equal(toolNote("grep", {}, text(""), "outside the project: refused", false).note, undefined);
  });

  it("reaches the event, and a cut diff says how much it left out", () => {
    const end = toolEndData("t", "bash", { command: "x" }, text("no\n\nCommand exited with code 1"), true);
    assert.equal(end.type === "tool.end" && end.note, "exit 1");
    assert.equal(end.type === "tool.end" && end.preview, "no");
    const diff = extractDiff("write", { path: "n.ts", content: `${Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n")}\n` }, undefined);
    assert.equal(diff?.lines.length, 20);
    assert.equal(diff?.moreAdded, 30);
  });
});
