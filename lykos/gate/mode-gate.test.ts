// P5 #55: the interaction modes the old full-screen gate applied, now in front of the gate lykos-tui's session
// asks through. The asker here is a script; `path-ask.test.ts` drives the real `TerminalApprovalGate`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApprovalMetrics } from "./approval-metrics.js";
import type { ApprovalDecision, ApprovalGate, ApprovalRequest } from "./approval.js";
import { ModeGate } from "./mode-gate.js";

function asker(answers: ApprovalDecision[]): ApprovalGate & { asked: ApprovalRequest[] } {
  const asked: ApprovalRequest[] = [];
  return {
    asked,
    request: async (req) => {
      asked.push(req);
      return answers.shift() ?? "deny";
    },
  };
}

const bash = (command: string): ApprovalRequest => ({ kind: "bash", summary: command, detail: command });
const write: ApprovalRequest = { kind: "write", summary: "write a.txt", detail: "/w/a.txt" };
const fetchFrom = (site: string, path = "/"): ApprovalRequest => ({ kind: "read", summary: `fetch https://${site}${path}`, detail: `https://${site}${path}`, site });
const edit: ApprovalRequest = { kind: "edit", summary: "edit a.txt", detail: "/w/a.txt" };

describe("P5 #55 ModeGate", () => {
  it("Accept Edits allows a write without asking", async () => {
    const human = asker([]);
    const gate = new ModeGate(human);
    gate.setMode("accept-edits");
    assert.equal(await gate.request(write), "allow");
    assert.equal(human.asked.length, 0);
  });

  it("Manual asks for a write, and the human's answer stands", async () => {
    const human = asker(["allow"]);
    const gate = new ModeGate(human);
    gate.setMode("manual");
    assert.equal(await gate.request(write), "allow");
    assert.equal(human.asked.length, 1);
  });

  it("'always' on a command remembers its patterns, and a remembered command runs in Auto without asking", async () => {
    const human = asker(["allow-always"]);
    const remembered: string[] = [];
    const gate = new ModeGate(human, { onRemember: (p) => remembered.push(...p) });
    gate.setMode("auto");
    assert.equal(await gate.request(bash("git push origin main")), "allow-always", "Auto asks for a push it has not been told to remember");
    assert.ok(remembered.length > 0, "patterns were remembered");
    gate.setAllowlist(new Set(remembered));
    assert.equal(await gate.request(bash("git push origin main")), "allow");
    assert.equal(human.asked.length, 1);
  });

  it("Manual and Accept Edits both allow a remembered bash pattern without asking", async () => {
    for (const mode of ["manual", "accept-edits"] as const) {
      const human = asker(["allow-always"]);
      const remembered: string[] = [];
      const gate = new ModeGate(human, {
        onRemember: (p) => {
          remembered.push(...p);
          gate.setAllowlist(new Set(remembered), new Set(remembered));
        },
      });
      gate.setMode(mode);
      assert.equal(await gate.request(bash("npm test")), "allow-always", `${mode}: first call asks`);
      assert.deepEqual(remembered, ["npm test"], `${mode}: pattern remembered`);
      assert.equal(await gate.request(bash("npm test")), "allow", `${mode}: second call runs without asking`);
      assert.equal(human.asked.length, 1, `${mode}: human asked only once`);
    }
  });

  it("Manual and Accept Edits ask for a pattern an older 'always this session' stored, and Auto runs it", async () => {
    for (const mode of ["manual", "accept-edits"] as const) {
      const human = asker(["allow"]);
      const gate = new ModeGate(human);
      gate.setAllowlist(new Set(["npm run build"]));
      gate.setMode(mode);
      assert.equal(await gate.request(bash("npm run build")), "allow", `${mode}: the person answered`);
      assert.equal(human.asked.length, 1, `${mode}: it asked`);
    }
    const gate = new ModeGate(asker([]));
    gate.setAllowlist(new Set(["npm run build"]));
    gate.setMode("auto");
    assert.equal(await gate.request(bash("npm run build")), "allow", "Auto honoured it before, and still does");
  });

  it("'always' on a destructive command runs it once and remembers nothing", async () => {
    const human = asker(["allow-always"]);
    const remembered: string[] = [];
    const gate = new ModeGate(human, { onRemember: (p) => remembered.push(...p) });
    gate.setMode("manual");
    assert.equal(await gate.request(bash("rm -rf build")), "allow");
    assert.deepEqual(remembered, []);
  });

  it("'always' on an edit allows later writes and edits in the same gate, persists nothing, and a new gate asks again", async () => {
    const human1 = asker(["allow-always"]);
    const remembered: string[] = [];
    const gate1 = new ModeGate(human1, { onRemember: (p) => remembered.push(...p) });
    gate1.setMode("manual");
    assert.equal(await gate1.request(edit), "allow-always");
    assert.deepEqual(remembered, [], "session edit grant is never passed to onRemember");
    assert.equal(await gate1.request(edit), "allow", "later edit in same gate runs without asking");
    assert.equal(await gate1.request(write), "allow", "later write in same gate runs without asking");
    assert.equal(human1.asked.length, 1);

    // Path-rule asks and protected paths still ask even after session edits are allowed.
    const humanPath = asker(["allow-always", "allow", "allow"]);
    const rememberedPath: string[] = [];
    const gatePath = new ModeGate(humanPath, { onRemember: (p) => rememberedPath.push(...p) });
    gatePath.setMode("manual");
    assert.equal(await gatePath.request(edit), "allow-always");
    assert.equal(await gatePath.request({ ...write, pathAsk: { rule: "outside the project directory" } }), "allow");
    assert.equal(await gatePath.request({ ...write, pathAsk: { rule: ".git/**", protected: true } }), "allow");
    assert.equal(humanPath.asked.length, 3);
    assert.deepEqual(rememberedPath, []);

    // A new session (new gate instance) asks again for edits.
    const human2 = asker(["deny"]);
    const gate2 = new ModeGate(human2);
    gate2.setMode("manual");
    assert.equal(await gate2.request(edit), "deny");
    assert.equal(human2.asked.length, 1);
  });

  it("counts every decision by mode, and a human's no as a human denial", async () => {
    const metrics = new ApprovalMetrics();
    const gate = new ModeGate(asker(["deny"]), { metrics });
    gate.setMode("manual");
    await gate.request(write);
    assert.equal(metrics.totals.requested, 1);
    assert.equal(metrics.totals.denied, 1);
    assert.match(metrics.serializeByMode(), /"manual"/);
  });
});

describe("Manual asks once before web_fetch opens a site", () => {
  it("asks for a new site, and a yes covers its other pages for the session but no other site", async () => {
    const human = asker(["allow", "allow"]);
    const gate = new ModeGate(human);
    gate.setMode("manual");
    assert.equal(await gate.request(fetchFrom("docs.example", "/a")), "allow");
    assert.equal(await gate.request(fetchFrom("docs.example", "/b")), "allow");
    assert.equal(human.asked.length, 1, "one question for the site");
    assert.equal(await gate.request(fetchFrom("api.docs.example")), "allow");
    assert.equal(human.asked.length, 2, "a subdomain is another site");
  });

  it("a no is not remembered: the next fetch asks again", async () => {
    const human = asker(["deny", "allow"]);
    const gate = new ModeGate(human);
    gate.setMode("manual");
    assert.equal(await gate.request(fetchFrom("docs.example")), "deny");
    assert.equal(await gate.request(fetchFrom("docs.example")), "allow");
    assert.equal(human.asked.length, 2);
  });

  it("'always' remembers the site for the project, and revoking it makes Manual ask again", async () => {
    const human = asker(["allow-always", "deny"]);
    const remembered: string[] = [];
    const gate = new ModeGate(human, {
      onRemember: (p) => {
        remembered.push(...p);
        gate.setAllowlist(new Set(remembered), new Set(remembered));
      },
    });
    gate.setMode("manual");
    assert.equal(await gate.request(fetchFrom("docs.example")), "allow-always");
    assert.deepEqual(remembered, ["web_fetch:docs.example"]);
    assert.equal(await gate.request(fetchFrom("docs.example")), "allow");
    assert.equal(human.asked.length, 1);
    gate.setAllowlist(new Set(), new Set());
    assert.equal(await gate.request(fetchFrom("docs.example")), "deny");
  });

  it("parallel fetches from one site share one question, and its answer", async () => {
    for (const answer of ["allow", "deny"] as const) {
      const human = asker([answer]);
      const gate = new ModeGate(human);
      gate.setMode("manual");
      const got = await Promise.all(["/a", "/b", "/c"].map((p) => gate.request(fetchFrom("docs.example", p))));
      assert.deepEqual(got, [answer, answer, answer]);
      assert.equal(human.asked.length, 1);
    }
  });

  it("the other modes, and a read that opens no site, do not ask", async () => {
    const human = asker([]);
    const gate = new ModeGate(human);
    for (const mode of ["accept-edits", "auto", "full-access"] as const) {
      gate.setMode(mode);
      assert.equal(await gate.request(fetchFrom("docs.example")), "allow", mode);
    }
    gate.setMode("manual");
    assert.equal(await gate.request({ kind: "read", summary: "search the web", detail: "brave: q" }), "allow");
    assert.equal(human.asked.length, 0);
  });
});
