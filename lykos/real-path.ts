// One way to resolve a path that may not exist yet. A folder above it may be a link (macOS's /var is
// /private/var, a Windows junction), so two spellings of one place compare equal only once both are resolved.

import { existsSync, realpathSync } from "node:fs";
import { dirname, join, parse } from "node:path";

/** The deepest existing ancestor of `absolute`, resolved, with the missing tail put back. */
export function realpathOfNearest(absolute: string): string {
  let existing = absolute;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    tail.unshift(parse(existing).base);
    existing = parent;
  }
  let real: string;
  try {
    real = realpathSync.native(existing);
  } catch {
    // A component that cannot be read: use what the path says, so the
    // comparison still happens and is not skipped.
    real = existing;
  }
  return tail.length === 0 ? real : join(real, ...tail);
}
