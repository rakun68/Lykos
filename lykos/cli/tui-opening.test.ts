import assert from "node:assert/strict";
import { it } from "node:test";
import { tuiOpening } from "./tui-opening.js";

it("a bare line, a model and a quoted prompt open the TUI; anything else is a command", () => {
  assert.deepEqual(tuiOpening([]), { args: [] });
  assert.deepEqual(tuiOpening(["-m", "a/b"]), { args: ["--model", "a/b"] });
  assert.deepEqual(tuiOpening(["--model=a/b", "fix the bug"]), { args: ["--model", "a/b", "--prompt", "fix the bug"] });
  assert.deepEqual(tuiOpening(["fix the bug", "-m", "a/b"]), { args: ["--model", "a/b", "--prompt", "fix the bug"] });
  assert.deepEqual(tuiOpening(["- fix the bug"]), { args: ["--prompt", "- fix the bug"] });
  for (const argv of [["run", "fix the bug"], ["sesion"], ["--modle", "x"]]) assert.equal(tuiOpening(argv), undefined, argv.join(" "));
});

it("names what it does not take, instead of calling the model flag an unknown command", () => {
  for (const [argv, said] of [
    [["-m"], /-m needs a model/],
    [["--model", "a/b", "fix"], /"fix" is not understood after --model/],
    [["--model", "a/b", "fix the bug", "--yes"], /"--yes"/],
    [["fix the bug", "and more"], /"and more"/],
  ] as const) {
    const got = tuiOpening(argv);
    assert.ok(got !== undefined && "error" in got, argv.join(" "));
    assert.match(got.error, said);
  }
});
