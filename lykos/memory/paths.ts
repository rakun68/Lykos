import { join } from "node:path";
import type { MemoryFile, MemoryScope } from "./entries.js";
import { lykosHomeDir } from "../config/home.js";

export function memoryFilePath(cwd: string, scope: MemoryScope, file: MemoryFile): string {
  const root = scope === "project" ? join(cwd, ".lykos") : lykosHomeDir();
  return join(root, "memory", `${file}.md`);
}
