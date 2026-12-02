// P24 T320 (#81): `$` shell template tag in Code Mode scripts, backed by Lykos's gated `bash` tool.
//
// Each interpolated value is POSIX single-quoted (`'\''` for embedded single quotes) so untrusted strings
// never inject shell metacharacters. The rendered command runs through `ctx.executeTool("bash", { command })`,
// so the approval gate, containment, seal, and transcript all see the exact command.
//
// `await $\`...\`` resolves to `{ output, exit_code }` and rejects on non-zero exit; `.nothrow()` resolves
// either way. Gate/guard refusals (no `exit_code` in structuredContent) always reject even with `.nothrow()`.

import type { CodemodeTool } from "@lykos/codemode";
import type { CodemodeExtraGlobalsContext } from "@lykos/coding-agent";

/** Single-line sandbox prelude defining `$` so script line numbers do not shift. */
export const CODEMODE_SHELL_PRELUDE =
  'const $ = (strings, ...values) => { const quote = (v) => "\'" + String(v).replace(/\'/g, "\'\\\\\'\'") + "\'"; let command = strings[0] ?? ""; for (let i = 0; i < values.length; i++) command += quote(values[i]) + (strings[i + 1] ?? ""); let noThrow = false; let promise; const run = () => { if (!promise) { promise = __lykos_bash({ command }).then((res) => { if (!noThrow && res.exit_code !== 0) { const err = new Error(res.output || ("Command exited with code " + res.exit_code)); err.exit_code = res.exit_code; err.output = res.output; throw err; } return res; }); } return promise; }; const thenable = { nothrow() { noThrow = true; return thenable; }, then(onFulfilled, onRejected) { return run().then(onFulfilled, onRejected); }, catch(onRejected) { return run().catch(onRejected); }, finally(onFinally) { return run().finally(onFinally); } }; return thenable; };';

function textOfResult(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null) {
      const rec = block as { type?: unknown; text?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

/** Host globals backing `$` in Code Mode scripts. */
export function createShellExtraGlobals(ctx: CodemodeExtraGlobalsContext): CodemodeTool[] {
  return [
    {
      name: "__lykos_bash",
      execute: async (args, { signal }) => {
        const command =
          typeof args === "object" && args !== null && typeof (args as { command?: unknown }).command === "string"
            ? (args as { command: string }).command
            : "";
        const outcome = await ctx.executeTool("bash", { command }, { signal });
        const structured = outcome.result.structuredContent as { output?: unknown; exit_code?: unknown } | undefined;
        if (typeof structured?.exit_code === "number") {
          const output = typeof structured.output === "string" ? structured.output : textOfResult(outcome.result.content);
          return { output, exit_code: structured.exit_code };
        }
        const details = outcome.result.details as { exitCode?: unknown; exit_code?: unknown } | undefined;
        const detailCode =
          typeof details?.exitCode === "number"
            ? details.exitCode
            : typeof details?.exit_code === "number"
              ? details.exit_code
              : undefined;
        const text = textOfResult(outcome.result.content);
        if (detailCode !== undefined) {
          const stripped = text.replace(/\n\nCommand exited with code \d+$/, "");
          return { output: stripped, exit_code: detailCode };
        }
        const exitMatch = /\n\nCommand exited with code (\d+)$/.exec(text);
        if (outcome.isError && exitMatch?.[1] !== undefined) {
          const code = Number.parseInt(exitMatch[1], 10);
          const stripped = text.slice(0, exitMatch.index);
          return { output: stripped, exit_code: code };
        }
        if (outcome.isError) {
          throw new Error(text || "bash tool failed");
        }
        return { output: text, exit_code: 0 };
      },
    },
  ];
}
