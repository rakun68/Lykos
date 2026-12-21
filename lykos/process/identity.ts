// Process identity (T257, ADR-0060 amended 2026-10-31: fail-closed).
//
// A process is recorded as its pid plus the time the record was written, and the record is written only
// while the process lives, after it started. Later, "the same process" means a live process with that pid
// that was created before the record. A live process with that pid created after the record is a reused
// pid: the recorded process is gone. The creation time is read from the OS on demand: /proc on Linux, `ps`
// on macOS, CIM on Windows.
//
// A zombie (exited, its status not yet read) is not live. `dead` only when no live process has the recorded identity. Anything that cannot be decided (the creation
// time cannot be read, a query fails) is `unknown`, never `dead`: a caller that would take over a session
// from a dead owner must never do it on a guess.
//
// Clock resolution never makes a live process look reused. Linux's boot time is whole seconds and macOS's
// `lstart` is whole seconds, both truncated, so the computed creation time is never later than the real one,
// and the real one is before the record. The record's own time is not as exact: V8's `Date.now()` on Windows
// runs on a counter it resyncs with the system clock only now and then, so on a VM whose clock is being
// adjusted it can read behind the kernel's creation time of a process spawned a moment earlier. A creation
// time up to CLOCK_SLACK_MS after the record is the same process. The slack errs toward `alive`, the safe side:
// a pid reused that soon reads as alive until it exits.

import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export type Liveness = "alive" | "dead" | "unknown";

export interface ProcessIdentity {
  pid: number;
  /** When the record was written, epoch milliseconds, while the process was alive. */
  recordedAt: number;
}

/** The creation time of a live process, epoch ms; `null` when no process has that pid; `undefined` when it cannot be read. */
export type CreationTime = number | null | undefined;

export interface IdentityDeps {
  platform?: NodeJS.Platform;
  /** `process.kill(pid, 0)`: throws ESRCH when there is no such process, EPERM when there is one we may not signal. */
  signalZero?: (pid: number) => void;
  /** Reads the creation time; tests pass a stand-in. */
  createdAt?: (pid: number) => CreationTime;
}

/** True, false, or undefined when the OS will not say. */
export function pidExists(pid: number, signalZero: (pid: number) => void = (p) => process.kill(p, 0)): boolean | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    signalZero(pid);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return undefined;
  }
}

let linuxBootMs: number | undefined;
let linuxTicksPerSecond: number | undefined;

function linuxCreatedAt(pid: number): CreationTime {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    return (err as { code?: string }).code === "ENOENT" ? null : undefined;
  }
  // The command name is in parentheses and may contain spaces; fields resume after the last ')'.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // A zombie has exited; only its exit status waits to be read.
  if (fields[0] === "Z") return null;
  // starttime is field 22 overall: the 20th after the name (state is the 1st).
  const ticks = Number(fields[19]);
  if (!Number.isFinite(ticks)) return undefined;
  if (linuxBootMs === undefined) {
    try {
      const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
      if (btime === undefined) return undefined;
      linuxBootMs = Number(btime) * 1000;
    } catch {
      return undefined;
    }
  }
  if (linuxTicksPerSecond === undefined) {
    try {
      const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
      if (!Number.isFinite(hz) || hz <= 0) return undefined;
      linuxTicksPerSecond = hz;
    } catch {
      return undefined;
    }
  }
  return linuxBootMs + Math.floor((ticks * 1000) / linuxTicksPerSecond);
}

const psArgs = (pid: number): string[] => ["-o", "stat=", "-o", "lstart=", "-p", String(pid)];

function macCreatedAt(pid: number): CreationTime {
  let out: string;
  try {
    out = execFileSync("ps", psArgs(pid), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (err) {
    // ps exits 1 with no output when there is no such process.
    return (err as { status?: number }).status === 1 ? null : undefined;
  }
  return parsePs(out);
}

/** `ps -o stat= -o lstart=`'s line: empty or a zombie is no live process. */
function parsePs(raw: string): CreationTime {
  const out = raw.trim();
  if (out === "") return null;
  const [state = "", ...rest] = out.split(/\s+/);
  // A zombie has exited; only its exit status waits to be read.
  if (state.startsWith("Z")) return null;
  const ms = Date.parse(rest.join(" "));
  return Number.isFinite(ms) ? ms : undefined;
}

const cimArgs = (pid: number): string[] => [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop; ` +
    `if ($null -eq $p) { 'none' } else { $p.CreationDate.ToUniversalTime().ToString('o') }`,
];
const CIM_TIMEOUT_MS = 15_000;

function windowsCreatedAt(pid: number): CreationTime {
  try {
    return parseCim(execFileSync("powershell.exe", cimArgs(pid), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: CIM_TIMEOUT_MS }));
  } catch {
    return undefined;
  }
}

/** CIM's answer: an ISO time, or `none` when no process has the pid. */
function parseCim(raw: string): CreationTime {
  const out = raw.trim();
  if (out === "none") return null;
  const ms = Date.parse(out);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The OS creation time of `pid`, read by a child process the event loop does not wait on. */
function processCreatedAtAsync(pid: number, platform: NodeJS.Platform): Promise<CreationTime> {
  if (platform === "win32") {
    return new Promise((done) =>
      execFile("powershell.exe", cimArgs(pid), { encoding: "utf8", windowsHide: true, timeout: CIM_TIMEOUT_MS }, (err, out) => done(err ? undefined : parseCim(out))),
    );
  }
  if (platform === "darwin") {
    return new Promise((done) =>
      execFile("ps", psArgs(pid), { encoding: "utf8" }, (err, out) => done(err ? ((err as { code?: unknown }).code === 1 ? null : undefined) : parsePs(out))),
    );
  }
  return Promise.resolve(processCreatedAt(pid, platform));
}

/** The OS creation time of `pid`, read now. */
export function processCreatedAt(pid: number, platform: NodeJS.Platform = process.platform): CreationTime {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "linux") return linuxCreatedAt(pid);
  if (platform === "darwin") return macCreatedAt(pid);
  if (platform === "win32") return windowsCreatedAt(pid);
  return undefined;
}

/** How far after the record a creation time may read and still be the recorded process. */
export const CLOCK_SLACK_MS = 2_000;

/** Whether the recorded process is still alive. Fail-closed: `dead` only when it is decided. */
export function liveness(identity: ProcessIdentity, deps: IdentityDeps = {}): Liveness {
  const exists = pidExists(identity.pid, deps.signalZero);
  if (exists === false) return "dead";
  if (exists === undefined) return "unknown";
  return verdict((deps.createdAt ?? ((pid: number) => processCreatedAt(pid, deps.platform)))(identity.pid), identity.recordedAt);
}

function verdict(created: CreationTime, recordedAt: number): Liveness {
  if (created === null) return "dead";
  if (created === undefined) return "unknown";
  return created <= recordedAt + CLOCK_SLACK_MS ? "alive" : "dead";
}

/** How long an observed creation time is used before it is read again. */
export const OBSERVED_TTL_MS = 30_000;
const observedCreation = new Map<number, { value: CreationTime; at: number }>();
const observing = new Set<number>();
/** Bumped when a pid is seen gone, so a read started before that cannot fill the cache for its next process. */
const observedGeneration = new Map<number, number>();

export interface ObservedDeps {
  platform?: NodeJS.Platform;
  signalZero?: (pid: number) => void;
  /** Reads the creation time without blocking; tests pass a stand-in. */
  query?: (pid: number) => Promise<CreationTime>;
  now?: () => number;
}

/**
 * Liveness for a view that is read many times a second and must never block: the engine server's session list and
 * watches (AR-01). A CIM query costs a PowerShell start, about 0.4 s, and `liveness` waits on it. Here the pid's
 * existence is checked now and its creation time comes from the last background read: `unknown` until the first one
 * answers (a view keeps the recorded state on `unknown`), read again after OBSERVED_TTL_MS, one read per pid at a
 * time. A pid reused within that window reads `alive` until the next read: the safe side. A read that found the pid
 * gone while it exists now says nothing of the process there now: `unknown`, read again at once. Decisions (recover,
 * ownership, quiescence) use `liveness`, read fresh. Linux reads /proc, which is cheap, so it reads now.
 */
export function observedLiveness(identity: ProcessIdentity, deps: ObservedDeps = {}): Liveness {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux" && deps.query === undefined) return liveness(identity, deps);
  const exists = pidExists(identity.pid, deps.signalZero);
  if (exists === false) {
    observedCreation.delete(identity.pid);
    observedGeneration.set(identity.pid, (observedGeneration.get(identity.pid) ?? 0) + 1);
    return "dead";
  }
  if (exists === undefined) return "unknown";
  const now = deps.now ?? Date.now;
  const known = observedCreation.get(identity.pid);
  // The pid exists now, so a read that found it gone was of an earlier process.
  const stale = known === undefined || known.value === null || now() - known.at >= OBSERVED_TTL_MS;
  if (stale && !observing.has(identity.pid)) {
    observing.add(identity.pid);
    if (observedCreation.size > 1024) {
      observedCreation.clear();
      observedGeneration.clear();
    }
    const pid = identity.pid;
    const generation = observedGeneration.get(pid) ?? 0;
    const query = deps.query ?? ((p: number) => processCreatedAtAsync(p, platform));
    void query(pid)
      .catch(() => undefined)
      .then((value) => {
        if ((observedGeneration.get(pid) ?? 0) === generation) observedCreation.set(pid, { value, at: now() });
      })
      .finally(() => observing.delete(pid));
  }
  return known === undefined || known.value === null ? "unknown" : verdict(known.value, identity.recordedAt);
}
