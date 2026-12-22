/**
 * Files more than one Lykos process changes: the server and its session children, two tabs, two terminals.
 * `writeFileAtomic` replaces a file whole by a rename, so a reader in another process never sees half of it.
 * `withFileLock` holds a lock across a read, change and write, so two writers at once both keep their change; a lock
 * left by a holder that died goes stale under `proper-lockfile`'s own timeout.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { lockSync } from "proper-lockfile";

const LOCK_WAIT_MS = 2000;

/** How long a rename over a file another process has open is retried: Windows refuses it while the file is read. */
const RENAME_WAIT_MS = 200;

export function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    // The file keeps the permissions it has: one the user made private (credentials in it) stays private, from the
    // first byte of the copy that replaces it.
    const mode = statSync(path, { throwIfNoEntry: false })?.mode;
    writeFileSync(temporary, text, { encoding: "utf8", flag: "wx", ...(mode !== undefined ? { mode: 0o600 } : {}) });
    if (mode !== undefined) chmodSync(temporary, mode & 0o777);
    const deadline = Date.now() + RENAME_WAIT_MS;
    for (;;) {
      try {
        renameSync(temporary, path);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || Date.now() > deadline) throw err;
        sleepSync(10);
      }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withFileLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let release: () => void;
  for (;;) {
    try {
      release = lockSync(path, { realpath: false });
      break;
    } catch (err) {
      // EPERM: on Windows the lock directory another process is removing cannot be made until it is gone.
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== "ELOCKED" && code !== "EPERM") || Date.now() > deadline) throw err;
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    release();
  }
}
