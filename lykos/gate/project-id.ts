/** Apart from the gate: the engine server only asks for a folder's id, and `approval.ts` loads Engine's tools. */
import { resolve } from "node:path";
import { resolveProject } from "../session/identity.js";
import { adoptPathKeyed, type PermissionsOptions } from "./permissions.js";

const projectIds = new Map<string, string>();

/**
 * The id the per-project permission store is keyed by: the registry's, which `/permissions` and the mode use too. A
 * folder without git once kept its approvals under its own path; they move to the id the first time it is asked for.
 * The directory itself when the registry cannot be read.
 */
export function projectIdForCwd(cwd: string, opts?: PermissionsOptions): string {
  const cached = projectIds.get(cwd);
  if (cached !== undefined) return cached;
  const dir = resolve(cwd);
  let id = dir;
  try {
    id = resolveProject(dir).id;
    adoptPathKeyed(dir, id, opts);
  } catch {
    // keep the path
  }
  projectIds.set(cwd, id);
  return id;
}
