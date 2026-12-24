import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ApprovalGate } from "../gate/approval.js";
import { buildEditPlanTools } from "./edit-plan.js";

interface Result {
  content: Array<{ text: string }>;
  isError?: boolean;
}

describe("apply_plan", () => {
  it("writes nothing when a file changed while its approval was open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lykos-plan-race-"));
    try {
      const [a, b] = [join(dir, "a.txt"), join(dir, "b.txt")];
      writeFileSync(a, "alpha\n");
      writeFileSync(b, "beta\n");
      const gate: ApprovalGate = {
        request: async () => {
          writeFileSync(b, "beta\nmine\n");
          return "allow";
        },
      };
      const [plan, apply] = buildEditPlanTools({ cwd: dir, gate }) as unknown as Array<{ execute(id: string, params: unknown): Promise<Result> }>;
      const edits = [
        { path: "a.txt", old_text: "alpha", new_text: "ALPHA" },
        { path: "b.txt", old_text: "beta", new_text: "BETA" },
      ];
      const planned = await plan!.execute("1", { edits });
      const { plan_id } = JSON.parse(planned.content[0]!.text) as { plan_id: string };
      const applied = await apply!.execute("2", { plan_id });
      assert.equal(applied.isError, true);
      assert.match(applied.content[0]!.text, /changed since plan .*b\.txt/);
      assert.equal(readFileSync(a, "utf8"), "alpha\n");
      assert.equal(readFileSync(b, "utf8"), "beta\nmine\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
