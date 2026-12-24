import assert from "node:assert/strict";
import { it } from "node:test";
import { tuiOpening } from "./tui-opening.js";

it("a bare line, a model and a quoted prompt open the TUI; anything else is a command", () => {
  assert.deepEqual(tuiOpening([]), []);
  assert.deepEqual(tuiOpening(["-m", "a/b"]), ["--model", "a/b"]);
  assert.deepEqual(tuiOpening(["--model=a/b", "fix the bug"]), ["--model", "a/b", "--prompt", "fix the bug"]);
  assert.deepEqual(tuiOpening(["fix the bug", "-m", "a/b"]), ["--model", "a/b", "--prompt", "fix the bug"]);
  for (const argv of [["run", "fix the bug"], ["sesion"], ["--modle", "x"], ["-m"], ["fix the bug", "and more"]]) assert.equal(tuiOpening(argv), undefined, argv.join(" "));
});
