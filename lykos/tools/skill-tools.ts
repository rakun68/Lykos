// The two tools over `.lykos/skills/`.
//
// **ONE LOCATION, AND IT IS THE ONE THAT ALREADY EXISTS (D4).** T102 put
// Lykos's skills in `.lykos/skills/`, hands that directory to Engine as
// `additionalSkillPaths`, and discovers what is in it with **Engine's own loader**
// (`session/skills.ts`, `discoverSkills`). Both tools here go through that same
// function rather than reading the directory themselves, because a skill's
// NAME is its frontmatter `name` falling back to its parent directory — not
// the file's basename — and a second derivation would eventually disagree with
// the one the prompt was built from. A model told a skill exists that the
// session did not load is the failure this avoids.
//
// **`skill` REMOVES AN INDIRECTION; IT DOES NOT REMOVE A PATH (D4).** Today a
// skill body is loaded with `read` of the path the prompt printed in
// `<location>`. That still works and must keep working — removing it would be
// a behaviour change for everything already written against it, including the
// `<available_skills>` block Engine itself assembles, which names the path and
// tells the model to read it. What `skill` adds is calling one by NAME, so the
// model does not have to carry a path from the top of the session to the
// moment it needs the body. `skill-tools.test.ts` asserts both paths return the
// same bytes, because "the old path still works" is a claim about bytes.
//
// **THE RISK ROW IS CORRECTED, NOT REDESIGNED.** `tool-surface.ts` declared
// `skill` as `hard-write` / open-world while it was an unbuilt placeholder
// ("Planned P10 tool"). It is a file read: it returns the text of a file inside
// the project and does nothing else. Leaving the placeholder tier would make
// `skill` strictly HARDER to reach than the `read` of the same file that D4
// keeps working, which defeats the whole point of adding it — and a declared
// tier that is wrong for every action a tool has is precisely the unenforced
// invariant CLAUDE.md warns this project keeps rediscovering. The row is now
// `read`, on the same terms as the `lsp` correction in P10.4. What the model
// then DOES with the instructions it read is gated where it has always been
// gated: on the tools it uses to do it.
//
// **`manage_skill` WRITES, SO IT ASKS (D4).** A skill file changes what every
// later session is told, which is a larger blast radius than an ordinary edit,
// so every create, update and delete goes through the same `authorize()` the
// `write` and `edit` tools use — same scope clamp, same interaction-mode
// policy, same denial record. The human sees the whole file as the approval
// body on a write and the file being removed on a delete, because a one-line
// summary of "this is what your agent will be told from now on" is not enough
// to decide on.
//
// **ONE SKILLS LOCATION (D4).** There is no managed/authored split and nothing
// to shadow — the same-name check is a refusal to overwrite, not a precedence
// rule. There is no enable flag: these are mounted tools, so the cost of
// having them available is zero and a flag that hides a zero-cost tool is a
// knob with nothing behind it. Checked on every write: the name grammar, the
// generated frontmatter, the one-line sanitised description, the non-empty
// body, the 64000-byte cap and the symlink escape.
//
// **THE SCHEMA TAX, RECORDED AT THE MOMENT THE TOOLS ARE ADDED (AGENTS.md rule
// 3): these two ride NO request.** Both mounted with `hidden` prompt presence
// (D9), reached through `tool_call`. The measured numbers are asserted in
// `skill-tools.test.ts`.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@lykos/coding-agent";
import { ApprovalDeniedError, authorizeEditBody, buildWriteOperations, type ApprovalGate, type DenialLog } from "../gate/approval.js";
import { stringifyYaml } from "../config/yaml-file.js";
import { discoverSkills, lykosSkillsDir, type SkillLike } from "../session/skills.js";
import { realpathOfNearest } from "../real-path.js";

export const MANAGE_SKILL_TOOL_NAME = "manage_skill";
export const SKILL_TOOL_NAME = "skill";

/** The pair, in the order the plan builds them. Exported so the registration site cannot drift from this module. */
export const SKILL_TOOL_NAMES = [MANAGE_SKILL_TOOL_NAME, SKILL_TOOL_NAME] as const;

export const MANAGE_SKILL_ACTIONS = ["create", "update", "delete"] as const;
export type ManageSkillAction = (typeof MANAGE_SKILL_ACTIONS)[number];

/** The reference's grammar, kept: lower-case, digits and hyphens, at most 64 characters. */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The reference's cap on the finished file, frontmatter included. */
export const SKILL_MAX_BYTES = 64_000;

/** The file every skill directory holds. Engine's loader looks for exactly this name. */
export const SKILL_FILE = "SKILL.md";

export interface SkillToolsOpts {
  cwd: string;
  gate: ApprovalGate;
  denials?: DenialLog;
  /** Omitted, Engine's own loader over `.lykos/skills`. Injected by a test that wants a fixed roster. */
  discover?: (cwd: string) => SkillLike[];
}

function text(s: string) {
  return [{ type: "text" as const, text: s }];
}

interface SkillToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  details: Record<string, unknown>;
}

function refuse(body: string, details: Record<string, unknown>): SkillToolResult {
  return { content: text(body), isError: true, details };
}

export function isManageSkillAction(value: string): value is ManageSkillAction {
  return (MANAGE_SKILL_ACTIONS as readonly string[]).includes(value);
}

/** Trimmed and lower-cased before it is checked, so `Code-Review ` and `code-review` are one skill rather than two. */
export function normalizeSkillName(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * One line, no angle brackets, no backticks, no control characters.
 *
 * The description goes into generated YAML frontmatter that Engine's loader parses
 * and then into an XML `<description>` in the system prompt. A newline would
 * end the YAML value early and a `<` would have to be escaped by whoever
 * rendered it; sanitising here means the file on disk is already safe for both
 * readers rather than safe for one of them.
 */
export function sanitizeSkillDescription(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/[<>`]/g, "")
    .replace(/~{2,}/g, "~")
    .replace(/\s+/g, " ")
    .trim();
}

/** The file as it lands on disk. Frontmatter is GENERATED, never taken from `body` — the reference's rule, for the reason above. */
export function renderSkillFile(name: string, description: string, body: string): string {
  // Written by the YAML library: `Use when releasing: run the list` is not a plain YAML value.
  return `---\n${stringifyYaml({ name, description })}---\n\n${body.trim()}\n`;
}

/** Where a deleted skill's folder goes. Nothing is ever deleted, so it is moved out of the skills location. */
export function skillArchiveDirectory(cwd: string, name: string, now: Date): string {
  return join(cwd, ".lykos", "archive", "skills", `${name}-${now.toISOString().replace(/[:.]/g, "-")}`);
}

/** Every file in the skill's folder, relative to it, `SKILL.md` first. A link is named and not followed. */
export function skillFiles(cwd: string, name: string): string[] {
  const root = skillDirectory(cwd, name);
  const walk = (dir: string, prefix: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
    );
  const files = walk(root, "").sort();
  return [...files.filter((f) => f === SKILL_FILE), ...files.filter((f) => f !== SKILL_FILE)];
}

/**
 * The body a `skill` call returns: the file without its generated frontmatter.
 *
 * The frontmatter is the name and description the model already has — it is
 * what put the skill in the prompt in the first place — so returning it again
 * is paying twice for the same two lines.
 */
export function stripFrontmatter(content: string): string {
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return content;
  const after = content.indexOf("\n", end + 1);
  return after === -1 ? "" : content.slice(after + 1).replace(/^\n+/, "");
}

/** Where one skill lives. Always `.lykos/skills/<name>/SKILL.md` — there is no second location (D4). */
export function skillDirectory(cwd: string, name: string): string {
  return join(lykosSkillsDir(cwd), name);
}

export function skillFilePath(cwd: string, name: string): string {
  return join(skillDirectory(cwd, name), SKILL_FILE);
}

/**
 * Refuses a path that resolves outside the skills root.
 *
 * `normalizeSkillName` already rejects a name containing a separator, so this
 * is the second line rather than the first: it catches the case where a
 * component of the path is a SYMLINK pointing somewhere else, which no amount
 * of name validation can see. The reference does the same check for the same
 * reason.
 */
export function escapesSkillsRoot(cwd: string, name: string): boolean {
  // Both resolved through their nearest existing ancestor: a skill not written yet is judged in the same spelling
  // as the root (macOS's /var is /private/var).
  const root = realpathOfNearest(resolve(lykosSkillsDir(cwd)));
  const dir = realpathOfNearest(resolve(skillDirectory(cwd, name)));
  const rel = relative(root, dir);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel);
}

function rosterNames(skills: readonly SkillLike[]): string {
  return skills.length === 0 ? "(none)" : skills.map((s) => s.name).join(", ");
}

// ------------------------------------------------------------- manage_skill

export const MANAGE_SKILL_DESCRIPTION =
  "Create, update or delete a skill in this project's `.lykos/skills/`. A skill is a short, mechanical procedure " +
  "— a checklist, a command sequence, a refusal rule — that future sessions are offered by name and description " +
  "and read in full when the task matches. Write `body` as the procedure itself and nothing else: the " +
  "frontmatter is generated from `name` and `description`, so do not include any. `name` is lower-case letters, " +
  "digits and hyphens. `create` refuses to write over a skill that already exists and `update` refuses to " +
  "invent one that does not, so the two are never confused. Every action asks a human first, showing them the " +
  "whole file — a skill changes what every later session is told. Keep it short: instruction-following depth is " +
  "the scarcest thing a cheap model has, so a long conditional skill is a liability.";

export const MANAGE_SKILL_PARAMETERS = Type.Object({
  action: Type.String({ description: "create, update or delete." }),
  name: Type.String({ description: "The skill's name, lower-case letters, digits and hyphens, e.g. `release-checklist`." }),
  description: Type.Optional(
    Type.String({ description: "One line saying when to use it. This is all a future session sees before deciding to read it. Required for create and update." }),
  ),
  body: Type.Optional(
    Type.String({ description: "The procedure itself, as markdown, with no frontmatter. Required for create and update." }),
  ),
});

export function buildManageSkillTool(opts: SkillToolsOpts): ToolDefinition {
  const discover = opts.discover ?? discoverSkills;
  return defineTool({
    name: MANAGE_SKILL_TOOL_NAME,
    label: "Manage skill",
    description: MANAGE_SKILL_DESCRIPTION,
    promptSnippet: "Create, update or delete a skill in .lykos/skills",
    parameters: MANAGE_SKILL_PARAMETERS,
    async execute(_id, params): Promise<SkillToolResult> {
      const action = String(params.action ?? "").trim();
      if (!isManageSkillAction(action)) {
        return refuse(
          `lykos manage_skill: unknown action ${JSON.stringify(params.action)}. There are three: ${MANAGE_SKILL_ACTIONS.join(", ")}.`,
          { error: "unknown_action" },
        );
      }
      const name = normalizeSkillName(String(params.name ?? ""));
      if (!SKILL_NAME_PATTERN.test(name)) {
        return refuse(
          `lykos manage_skill: ${JSON.stringify(params.name)} is not a usable skill name. A name is lower-case ` +
            "letters, digits and hyphens, starts with a letter or digit, and is at most 64 characters.",
          { error: "bad_name", action },
        );
      }
      if (escapesSkillsRoot(opts.cwd, name)) {
        return refuse(
          `lykos manage_skill: ${JSON.stringify(name)} resolves outside .lykos/skills, so nothing was written. ` +
            "A skill directory that is a link to somewhere else is not a skill this tool will manage.",
          { error: "escapes_root", action, name },
        );
      }

      const path = skillFilePath(opts.cwd, name);
      const exists = existsSync(path);

      if (action === "delete") {
        if (!exists) {
          return refuse(
            `lykos manage_skill: there is no skill ${JSON.stringify(name)} to delete. What exists: ${rosterNames(discover(opts.cwd))}.`,
            { error: "not_found", action, name },
          );
        }
        const current = readFileSync(path, "utf8");
        const files = skillFiles(opts.cwd, name);
        const archived = skillArchiveDirectory(opts.cwd, name, new Date());
        try {
          await authorizeEditBody(
            opts.cwd,
            opts.gate,
            path,
            `delete the skill "${name}" — no later session is offered it`,
            `Moves ${files.length} file${files.length === 1 ? "" : "s"} to ${archived}:\n` +
              `${files.map((f) => `- ${f}`).join("\n")}\n\n${SKILL_FILE}:\n${current}`,
            opts.denials,
          );
        } catch (err) {
          if (err instanceof ApprovalDeniedError) return refuse(err.message, { error: err.message, action, name });
          throw err;
        }
        try {
          mkdirSync(dirnameOf(archived), { recursive: true });
          renameSync(skillDirectory(opts.cwd, name), archived);
        } catch (err) {
          return refuse(
            `lykos manage_skill: ${skillDirectory(opts.cwd, name)} could not be moved to ${archived} ` +
              `(${err instanceof Error ? err.message : String(err)}). The skill is still there.`,
            { error: "not_moved", action, name, path },
          );
        }
        return {
          content: text(
            `Deleted the skill "${name}" (${path}). No later session is offered it. ` +
              `Its ${files.length === 1 ? "file is" : `${files.length} files are`} kept in ${archived}.`,
          ),
          details: { action, name, path, deleted: true, archived, files },
        };
      }

      const description = sanitizeSkillDescription(String(params.description ?? ""));
      const body = String(params.body ?? "").trim();
      if (description === "") {
        return refuse(
          `lykos manage_skill: ${action} needs a \`description\`. It is the one line a future session reads before ` +
            "deciding whether to open the skill, so a skill without one is a skill nothing ever selects.",
          { error: "empty_description", action, name },
        );
      }
      if (body === "") {
        return refuse(
          `lykos manage_skill: ${action} needs a \`body\` — the procedure itself. An empty skill is a mis-call, not a no-op.`,
          { error: "empty_body", action, name },
        );
      }
      if (action === "create" && exists) {
        return refuse(
          `lykos manage_skill: a skill named ${JSON.stringify(name)} already exists at ${path} and create never ` +
            "writes over one. Use update if you meant to replace it, or pick another name.",
          { error: "exists", action, name, path },
        );
      }
      if (action === "update" && !exists) {
        return refuse(
          `lykos manage_skill: there is no skill ${JSON.stringify(name)} to update. What exists: ` +
            `${rosterNames(discover(opts.cwd))}. Use create if you meant to add it.`,
          { error: "not_found", action, name },
        );
      }
      if (exists && !statSync(path).isFile()) {
        return refuse(
          `lykos manage_skill: ${path} is not a regular file, so nothing was written.`,
          { error: "not_a_file", action, name, path },
        );
      }

      const content = renderSkillFile(name, description, body);
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > SKILL_MAX_BYTES) {
        return refuse(
          `lykos manage_skill: that skill is ${bytes} bytes and the cap is ${SKILL_MAX_BYTES}. Nothing was written ` +
            "and nothing was truncated. A skill that long is a document; put it under docs/ and make the skill " +
            "the checklist that points at it.",
          { error: "too_large", action, name, bytes },
        );
      }

      try {
        // The same `authorize()` `write` uses, so the whole file is the
        // approval body and the project-root clamp applies unchanged.
        await buildWriteOperations(opts.cwd, opts.gate, opts.denials).writeFile(path, content);
      } catch (err) {
        if (err instanceof ApprovalDeniedError) return refuse(err.message, { error: err.message, action, name });
        throw err;
      }

      // Asked of the loader a session uses, so "Later sessions are offered it" is what it says and not a hope.
      if (!discoverSkills(opts.cwd).some((s) => resolve(s.filePath) === resolve(path))) {
        return refuse(
          `lykos manage_skill: ${path} was written, but the skill loader does not find it, so no session is offered it. ` +
            "Read the file, correct what is wrong with `update`, or remove it with `delete`.",
          { error: "not_loaded", action, name, path },
        );
      }

      return {
        content: text(
          `${action === "create" ? "Created" : "Updated"} the skill "${name}" (${path}, ${bytes} bytes).\n` +
            `Later sessions are offered it as: ${description}\n` +
            `This session can invoke it now with skill {name: "${name}"}; reading ${path} works too and always has.`,
        ),
        details: { action, name, path, bytes, description },
      };
    },
  }) as ToolDefinition;
}

// -------------------------------------------------------------------- skill

export const SKILL_DESCRIPTION =
  "Load a skill by name and get its procedure back in full. The prompt lists the skills this session has, with " +
  "a name and one line each; this is how you open one. It is a read and nothing else — it runs no step for you, " +
  "changes nothing, and returns the same text you would get by reading the skill's file, which still works and " +
  "is what the prompt's `<location>` points at. Follow the procedure yourself once you have it, and say which " +
  "skill you are following.";

export const SKILL_PARAMETERS = Type.Object({
  name: Type.String({ description: "The skill's name, exactly as the prompt lists it." }),
});

export function buildSkillTool(opts: SkillToolsOpts): ToolDefinition {
  const discover = opts.discover ?? discoverSkills;
  return defineTool({
    name: SKILL_TOOL_NAME,
    label: "Skill",
    description: SKILL_DESCRIPTION,
    promptSnippet: "Load a skill's procedure by name",
    parameters: SKILL_PARAMETERS,
    async execute(_id, params): Promise<SkillToolResult> {
      const asked = String(params.name ?? "").trim();
      if (asked === "") {
        return refuse("lykos skill: `name` is empty. Name the skill you want, exactly as the prompt lists it.", {
          error: "empty_name",
        });
      }
      const roster = discover(opts.cwd);
      // Case-insensitive, because a model reading a name out of an XML block
      // and typing it back is one shift key away from a miss that means
      // nothing. Exact match wins, so two skills differing only in case
      // resolve to the one that was asked for.
      const hit =
        roster.find((s) => s.name === asked) ?? roster.find((s) => s.name.toLowerCase() === asked.toLowerCase());
      if (hit === undefined) {
        return refuse(
          `lykos skill: no skill named ${JSON.stringify(asked)} in this session. What exists: ${rosterNames(roster)}. ` +
            "A skill this project has but this session did not load is a skill the specialist's roster or the cap " +
            "left out; it is not reachable by any path, including read.",
          { error: "not_found", name: asked, exists: roster.map((s) => s.name) },
        );
      }

      let content: string;
      try {
        content = readFileSync(hit.filePath, "utf8");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return refuse(
          `lykos skill: ${hit.filePath} is listed in this session's roster but could not be read (${message}). ` +
            "Nothing was changed.",
          { error: "unreadable", name: hit.name, path: hit.filePath },
        );
      }

      const body = stripFrontmatter(content);
      return {
        content: text(
          `skill: ${hit.name}\nfile: ${hit.filePath}\n` +
            `Relative paths in this procedure resolve against ${dirnameOf(hit.filePath)}.\n\n${body}`,
        ),
        details: { name: hit.name, path: hit.filePath, bytes: Buffer.byteLength(body, "utf8") },
      };
    },
  }) as ToolDefinition;
}

/** The skill's own directory, which is what a relative path inside a skill resolves against — Engine's own rule, restated where the model reads it. */
function dirnameOf(filePath: string): string {
  const at = filePath.lastIndexOf(sep);
  return at === -1 ? "." : filePath.slice(0, at);
}

/** Both, over one gate and one roster. The order is `SKILL_TOOL_NAMES`. */
export function buildSkillTools(opts: SkillToolsOpts): ToolDefinition[] {
  return [buildManageSkillTool(opts), buildSkillTool(opts)];
}
