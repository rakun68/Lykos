import { existsSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { VERIFICATION_TIMEOUT_MS } from "../session/verify-outcome.js";
import { localExecutor, type ProjectExecutor } from "../tools/executor.js";
import { TREE_KILL_SPAWN_OPTIONS, killExecChild } from "../tools/job-runner.js";
import type { SealAdapter, SealRedTest } from "./types.js";
import { failureSignature, isCargoTestCommand, parseCargoTestOutput, type FailureSignature } from "./failing-names.js";
import { onUtf8 } from "../utf8.js";

export const REPORTER_CJS = `
module.exports = async function* reporter(source) {
  for await (const event of source) {
    yield JSON.stringify(event) + "\\n";
  }
};
`;

export interface SealedTestResult {
  file: string;
  describe: string[];
  name: string;
  status: "pass" | "assertion" | "error" | "skip";
  errorDetail?: string | undefined;
}

export interface RunSealedTestsOptions {
  executor: ProjectExecutor;
  dir: string;
  files: readonly string[];
  template: string;
  mode: "red" | "green";
  env?: NodeJS.ProcessEnv | undefined;
  /** How long the command may run before it and everything it started is killed. Default: the verification timeout. */
  timeoutMs?: number | undefined;
}

export interface RunSealedTestsResult {
  ok: boolean;
  adapter: SealAdapter;
  tests: SealedTestResult[];
  errors: string[];
  warnings?: string[] | undefined;
  fileErrors: Map<string, string>;
  rawOutput?: string | undefined;
  /** Exit-code mode: the exit code and the hash of the normalised output, stable across runs of one failure. */
  signature?: FailureSignature | undefined;
  /** The command was killed at its time limit: nothing it reported counts. */
  timedOut?: true | undefined;
}

interface VitestAssertion {
  ancestorTitles?: string[];
  title?: string;
  fullName?: string;
  status?: string;
  failureMessages?: string[];
  [key: string]: unknown;
}

interface VitestSuite {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestAssertion[];
  [key: string]: unknown;
}

interface VitestOutput {
  numTotalTestSuites?: number;
  testResults?: VitestSuite[];
  [key: string]: unknown;
}

interface NodeTestEventData {
  file?: string;
  entryFile?: string;
  message?: string;
  type?: string;
  testId?: number;
  parentId?: number;
  nesting?: number;
  name?: string;
  skip?: boolean | string;
  todo?: boolean | string;
  details?: {
    type?: string;
    skip?: boolean | string;
    error?: {
      message?: string;
      code?: string;
      failureType?: string;
      cause?: { message?: string };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface NodeTestEvent {
  type?: string;
  data?: NodeTestEventData;
  [key: string]: unknown;
}

export interface RunRedCheckOptions {
  worktreeDir: string;
  testFiles: readonly string[];
  testCommandTemplate: string;
  env?: NodeJS.ProcessEnv | undefined;
  executor?: ProjectExecutor | undefined;
  timeoutMs?: number | undefined;
}

/**
 * T254: what the red check found. `failing`: the named tests fail on assertions. `failing-exit-only`: a runner with
 * no per-test results exited non-zero, the weaker guarantee. `passing`: a sealed test already passes, so the spec
 * asks for nothing (WEAK-SPEC). `error`: the tests could not be run or failed on something other than an assertion.
 */
export type RedOutcome = "failing" | "failing-exit-only" | "passing" | "error";

export interface RunRedCheckResult {
  ok: boolean;
  outcome: RedOutcome;
  adapter: SealAdapter;
  red: SealRedTest[];
  /** `passing`: the tests that passed, `file > describe > name`; the whole command in exit-code mode. */
  passing: string[];
  errors: string[];
  /** The runner's output, for an `error` the caller has to fix. */
  output?: string | undefined;
  warnings?: string[] | undefined;
  signature?: FailureSignature | undefined;
}

/** T254: the red outcome of a red-mode run. */
export function redOutcomeOf(res: Pick<RunSealedTestsResult, "ok" | "adapter" | "tests" | "signature">): { outcome: RedOutcome; passing: string[] } {
  if (res.adapter === "exit") {
    if (res.ok) return { outcome: "failing-exit-only", passing: [] };
    return res.signature?.exit === 0 ? { outcome: "passing", passing: ["the test command"] } : { outcome: "error", passing: [] };
  }
  const passing = res.tests.filter((t) => t.status === "pass").map((t) => [t.file, ...t.describe, t.name].join(" > "));
  if (passing.length > 0) return { outcome: "passing", passing };
  return { outcome: res.ok ? "failing" : "error", passing: [] };
}

export function detectAdapter(template: string): SealAdapter {
  if (isCargoTestCommand(template)) {
    return "cargo";
  }
  if (/\bvitest\b/i.test(template) || template.includes("vitest")) {
    return "vitest";
  }
  if (/\b(node|tsx)\b.*--test\b/.test(template)) {
    return "node:test";
  }
  return "exit";
}

export function isAssertionFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  if (e["code"] === "ERR_ASSERTION" || e["name"] === "AssertionError") return true;
  if (e["cause"]) return isAssertionFailure(e["cause"]);
  return false;
}

export function isVitestAssertionFailure(failureMessages?: readonly string[] | undefined): boolean {
  if (!failureMessages || failureMessages.length === 0) return false;
  return failureMessages.some((msg) => {
    const firstLine = msg.split("\n")[0]?.trim() ?? "";
    return /^AssertionError\b|\bERR_ASSERTION\b/.test(firstLine);
  });
}

function normalizeTestPath(rawFile: string, workdir: string, realDir: string): string {
  if (!rawFile) return "";
  let normRaw = rawFile;
  try {
    normRaw = realpathSync(rawFile);
  } catch {}
  let rel = relative(realDir, normRaw).replace(/\\/g, "/");
  if (rel.startsWith("..") || rel.includes(":")) {
    rel = relative(workdir, rawFile).replace(/\\/g, "/");
  }
  if (rel.startsWith("..") || rel.includes(":")) {
    return rawFile.replace(/\\/g, "/");
  }
  return rel;
}

function mapReportedPath(rawFile: string, files: readonly string[], workdir: string, realDir: string): string {
  if (!rawFile) return "";
  const norm = rawFile.replace(/\\/g, "/");
  for (const f of files) {
    const strippedF = f.replace(/\\/g, "/").replace(/^\.\//, "");
    if (norm.endsWith("/" + strippedF) || norm === strippedF) {
      return f;
    }
  }
  return normalizeTestPath(rawFile, workdir, realDir);
}

function validateResults(
  opts: RunSealedTestsOptions,
  adapter: SealAdapter,
  testsByFile: Map<string, SealedTestResult[]>,
  fileErrors: Map<string, string>,
  fileStderr: Map<string, string[]>,
  rawOutput: string,
): RunSealedTestsResult {
  const errors: string[] = [];
  const collectedTests: SealedTestResult[] = [];
  const seenIdentities = new Set<string>();

  for (const testFile of opts.files) {
    const normFile = testFile.replace(/\\/g, "/");

    if (fileErrors.has(normFile)) {
      const stderrText = (fileStderr.get(normFile) ?? []).join("");
      errors.push(`${normFile}: error: ${fileErrors.get(normFile)}${stderrText ? `\n${stderrText}` : ""}`);
      continue;
    }

    const tests = testsByFile.get(normFile) ?? [];
    if (tests.length === 0) {
      errors.push(`${normFile}: not collected (0 tests collected)`);
      continue;
    }

    const executedTests = tests.filter((t) => t.status !== "skip");
    if (executedTests.length === 0) {
      errors.push(`${normFile}: not collected (all tests skipped)`);
      continue;
    }

    for (const t of tests) {
      collectedTests.push(t);
      const id = `${normFile}::${t.describe.join(" > ")}::${t.name}`;
      if (seenIdentities.has(id)) {
        errors.push(`${normFile}: duplicate test "${t.name}" in describe "${t.describe.join(" > ") || "root"}"`);
      }
      seenIdentities.add(id);

      if (opts.mode === "red") {
        if (t.status === "pass") {
          errors.push(`${normFile}: "${t.name}" passed (sealed tests must fail)`);
        } else if (t.status === "error") {
          errors.push(`${normFile}: "${t.name}" error: ${t.errorDetail ?? "test code error"}`);
        } else if (t.status === "skip") {
          errors.push(`${normFile}: "${t.name}" skipped (sealed tests must not be skipped)`);
        }
      } else if (opts.mode === "green") {
        if (t.status !== "pass") {
          errors.push(`${normFile}: "${t.name}" failed: ${t.status} ${t.errorDetail ?? ""}`.trim());
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    adapter,
    tests: collectedTests,
    errors,
    fileErrors,
    rawOutput,
  };
}

/** The run was killed at its time limit. */
class TestCommandTimedOut extends Error {
  constructor(
    timeoutMs: number,
    readonly output: string,
  ) {
    super(`the test command did not finish in ${Math.round(timeoutMs / 1000)}s and was stopped`);
  }
}

interface CommandRun {
  stdout: string;
  stderr: string;
  /** Both, in the order they arrived. */
  merged: string;
  exitCode: number | null;
}

/** Runs the test command to its end, or kills it and everything it started at the time limit and throws `TestCommandTimedOut`. */
function runTestCommand(opts: RunSealedTestsOptions, cmd: string, env: NodeJS.ProcessEnv, containerPaths = false): Promise<CommandRun> {
  const timeoutMs = opts.timeoutMs ?? VERIFICATION_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const run: CommandRun = { stdout: "", stderr: "", merged: "", exitCode: null };
    const child = opts.executor.spawn(cmd, [], {
      cwd: opts.dir,
      shell: true,
      env,
      ...(containerPaths ? { containerPaths } : {}),
      ...TREE_KILL_SPAWN_OPTIONS,
    });
    onUtf8(child.stdout, (text) => {
      run.stdout += text;
      run.merged += text;
    });
    onUtf8(child.stderr, (text) => {
      run.stderr += text;
      run.merged += text;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const stopped = (): void => reject(new TestCommandTimedOut(timeoutMs, run.merged));
      void killExecChild(child).then(stopped, stopped);
    }, timeoutMs);
    child.once("error", (err) => {
      if (timedOut) return;
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      if (timedOut) return;
      clearTimeout(timer);
      resolve({ ...run, exitCode: code });
    });
  });
}

/**
 * A file name as one word of a shell line. Double quotes leave `$`, a backtick and `\` to the shell, so a name with one
 * of those goes in single quotes.
 */
function quoteFile(file: string): string {
  return /[$`"\\]/.test(file) ? `'${file.replaceAll("'", "'\\''")}'` : `"${file}"`;
}

/** The template with its files in place. A replacer function: `$&` and `$'` mean something in a replacement string. */
function commandWith(template: string, files: string): string {
  return template.replace("{files}", () => files);
}

async function runExitMode(
  opts: RunSealedTestsOptions,
  testEnv: NodeJS.ProcessEnv,
): Promise<RunSealedTestsResult> {
  const quotedFiles = opts.files.map(quoteFile).join(" ");
  const { stdout, stderr, exitCode } = await runTestCommand(opts, commandWith(opts.template, quotedFiles), testEnv);
  const signature = failureSignature(exitCode, `${stdout}\n${stderr}`, dirsOf(opts.dir));

  if (opts.mode === "red") {
    if (exitCode === 0) {
      return {
        ok: false,
        adapter: "exit",
        tests: [],
        errors: ["the test command passed (sealed tests must fail)"],
        fileErrors: new Map(),
        rawOutput: `${stdout}\n${stderr}`,
        signature,
      };
    }
    // A command that never ran is no red: 126 cannot execute, 127 not found, no code at all killed by a signal.
    if (exitCode === null || exitCode === 126 || exitCode === 127) {
      return {
        ok: false,
        adapter: "exit",
        tests: [],
        errors: [`the test command could not run (${exitCode === null ? "killed by a signal" : `exit ${exitCode}`})`],
        fileErrors: new Map(),
        rawOutput: `${stdout}\n${stderr}`,
        signature,
      };
    }
    return {
      ok: true,
      adapter: "exit",
      tests: [],
      errors: [],
      warnings: ["warning: sealing in exit-code mode; this is a weaker guarantee with no per-test evidence"],
      fileErrors: new Map(),
      rawOutput: `${stdout}\n${stderr}`,
      signature,
    };
  }

  if (exitCode !== 0) {
    return {
      ok: false,
      adapter: "exit",
      tests: [],
      errors: [`test command failed with exit code ${exitCode}:\n${stderr || stdout}`],
      fileErrors: new Map(),
      rawOutput: `${stdout}\n${stderr}`,
      signature,
    };
  }
  return {
    ok: true,
    adapter: "exit",
    tests: [],
    errors: [],
    fileErrors: new Map(),
    rawOutput: `${stdout}\n${stderr}`,
    signature,
  };
}

/** The run's directory as given and as resolved, so either spelling is taken out of output. */
function dirsOf(dir: string): string[] {
  try {
    return [dir, realpathSync(dir)];
  } catch {
    return [dir];
  }
}

/**
 * cargo test: libtest's per-test lines, attributed to the target cargo announced on stderr. stdout and stderr are
 * read into one buffer in arrival order for that. `{files}` in the template is replaced as in exit-code mode.
 */
async function runCargoMode(opts: RunSealedTestsOptions, testEnv: NodeJS.ProcessEnv): Promise<RunSealedTestsResult> {
  const quotedFiles = opts.files.map(quoteFile).join(" ");
  const { merged, exitCode } = await runTestCommand(opts, commandWith(opts.template, quotedFiles), testEnv);

  const [workdir, realDir] = [opts.dir, dirsOf(opts.dir).at(-1)!];
  const testsByFile = new Map<string, SealedTestResult[]>();
  for (const t of parseCargoTestOutput(merged)) {
    const file = mapReportedPath(t.file, opts.files, workdir, realDir);
    const list = testsByFile.get(file) ?? [];
    list.push({ ...t, file });
    testsByFile.set(file, list);
  }
  const fileErrors = new Map<string, string>();
  if (testsByFile.size === 0 && exitCode !== 0) {
    for (const f of opts.files) fileErrors.set(f.replace(/\\/g, "/"), `cargo test exited ${exitCode} before running any test`);
  }
  return validateResults(opts, "cargo", testsByFile, fileErrors, new Map(), merged);
}

async function runVitestMode(
  opts: RunSealedTestsOptions,
  testEnv: NodeJS.ProcessEnv,
): Promise<RunSealedTestsResult> {
  const hasJsonReporter = /(?:^|\s)--reporter(?:=|\s+)json(?:\s|$)/.test(opts.template);
  const quotedFiles = opts.files.map(quoteFile).join(" ");
  const reporterArg = hasJsonReporter ? "" : "--reporter=json ";
  const injected = `${reporterArg}${quotedFiles}`;
  const cmd = commandWith(opts.template, injected);

  try {
    const { stdout, stderr } = await runTestCommand(opts, cmd, testEnv, true);

    let vitestData: VitestOutput | undefined;
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed) as VitestOutput;
        if (parsed && (Array.isArray(parsed.testResults) || typeof parsed.numTotalTestSuites === "number")) {
          vitestData = parsed;
          break;
        }
      } catch {}
    }

    if (!vitestData) {
      const defaultOut = join(opts.dir, ".vitest", "json", "output.json");
      if (existsSync(defaultOut)) {
        try {
          vitestData = JSON.parse(readFileSync(defaultOut, "utf8")) as VitestOutput;
        } catch (e) {
          return {
            ok: false,
            adapter: "vitest",
            tests: [],
            errors: [`failed to parse vitest JSON output: ${e instanceof Error ? e.message : String(e)}`],
            fileErrors: new Map(),
            rawOutput: `${stdout}\n${stderr}`,
          };
        }
      }
    }

    if (!vitestData) {
      return {
        ok: false,
        adapter: "vitest",
        tests: [],
        errors: [`test command failed to produce reporter output:\n${stderr || stdout}`],
        fileErrors: new Map(),
        rawOutput: `${stdout}\n${stderr}`,
      };
    }

    let realDir = opts.dir;
    try {
      realDir = realpathSync(opts.dir);
    } catch {}

    const testsByFile = new Map<string, SealedTestResult[]>();
    const fileErrors = new Map<string, string>();

    const suiteResults = Array.isArray(vitestData.testResults) ? vitestData.testResults : [];

    for (const suite of suiteResults) {
      const rawFile = suite.name ?? "";
      const file = mapReportedPath(rawFile, opts.files, opts.dir, realDir);
      if (!file) continue;

      const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];

      if (assertions.length === 0) {
        if (suite.status === "failed" && suite.message && !/no test found/i.test(suite.message)) {
          fileErrors.set(file, suite.message.trim());
        } else {
          testsByFile.set(file, []);
        }
        continue;
      }

      const fileTests: SealedTestResult[] = [];
      for (const a of assertions) {
        const describe = Array.isArray(a.ancestorTitles) ? a.ancestorTitles : [];
        const name = a.title || a.fullName || "";
        let status: "pass" | "assertion" | "error" | "skip";
        let errorDetail: string | undefined;

        if (a.status === "passed") {
          status = "pass";
        } else if (a.status === "skipped" || a.status === "pending" || a.status === "todo") {
          status = "skip";
        } else if (a.status === "failed") {
          const isAssert = isVitestAssertionFailure(a.failureMessages);
          if (isAssert) {
            status = "assertion";
          } else {
            status = "error";
            errorDetail = (a.failureMessages?.[0]?.split("\n")[0] || "test execution error").trim();
          }
        } else {
          status = "skip";
        }

        fileTests.push({
          file,
          describe,
          name,
          status,
          ...(errorDetail !== undefined ? { errorDetail } : {}),
        });
      }

      testsByFile.set(file, fileTests);

      if (suite.status === "failed" && suite.message && suite.message.trim().length > 0 && !/no test found/i.test(suite.message)) {
        fileErrors.set(file, suite.message.trim());
      }
    }

    return validateResults(opts, "vitest", testsByFile, fileErrors, new Map(), `${stdout}\n${stderr}`);
  } finally {
    try {
      const defaultOut = join(opts.dir, ".vitest");
      if (existsSync(defaultOut)) rmSync(defaultOut, { recursive: true, force: true });
    } catch {}
  }
}

/** What node:test's reporter events say, per file: the tests, the file-level errors (a file that crashed at import), the stderr. */
export interface NodeTestStream {
  testsByFile: Map<string, SealedTestResult[]>;
  fileErrors: Map<string, string>;
  fileStderr: Map<string, string[]>;
  parsedAnyEvent: boolean;
}

/** Whether the event is about the whole file: node:test names it by the file's path, with `\` on Windows. */
function namesItsFile(data: NodeTestEventData, rawFile: string): boolean {
  if (!data.name) return false;
  if (data.name === data.file) return true;
  const topLevel = data.parentId === 0 || (data.parentId === undefined && data.nesting === 0);
  return topLevel && rawFile.replace(/\\/g, "/").endsWith(`/${data.name.replace(/\\/g, "/")}`);
}

/** The one parser of node:test's reporter events (the sealed runner and the baseline both read through it). `mapFile` names a reported file as the caller names it. */
export function parseNodeTestStream(stdout: string, mapFile: (rawFile: string) => string): NodeTestStream {
  const lines = stdout.split("\n");
  const suiteParents = new Map<string, { name: string; parentId: number }>();
  const testsByFile = new Map<string, SealedTestResult[]>();
  const fileErrors = new Map<string, string>();
  const fileStderr = new Map<string, string[]>();
  const startStacks = new Map<string, string[]>();

  let parsedAnyEvent = false;

  for (const line of lines) {
    let event: NodeTestEvent | undefined;
    try {
      event = JSON.parse(line) as NodeTestEvent;
    } catch {
      continue;
    }
    const data = event?.data;
    if (!data) continue;
    parsedAnyEvent = true;

    const rawFile = data.file || data.entryFile || "";
    const file = mapFile(rawFile);

    if (event.type === "test:stderr") {
      if (file) {
        const arr = fileStderr.get(file) ?? [];
        arr.push(data.message || "");
        fileStderr.set(file, arr);
      }
      continue;
    }

    if (event.type === "test:enqueue" || event.type === "test:start") {
      if (data.type === "suite") {
        suiteParents.set(`${file}:${data.testId}`, { name: data.name ?? "", parentId: data.parentId ?? 0 });
      }
    }

    // Node versions without testId/parentId: test:start events arrive in order per file,
    // so the names at lower nesting levels are the ancestors.
    if (event.type === "test:start" && typeof data.nesting === "number") {
      const stack = startStacks.get(file) ?? [];
      stack.length = data.nesting;
      stack.push(data.name ?? "");
      startStacks.set(file, stack);
    }

    if (event.type === "test:fail") {
      if (data.details?.type === "suite") {
        continue;
      }

      const isFileLevel = namesItsFile(data, rawFile);

      if (isFileLevel) {
        const stderrText = (fileStderr.get(file) ?? []).join("");
        const errDetail =
          data.details?.error?.message ||
          stderrText.trim().split("\n").pop() ||
          data.details?.error?.code ||
          "test execution error";
        fileErrors.set(file, errDetail);
        continue;
      }

      const describe: string[] = [];
      let curr = data.parentId;
      while (curr && suiteParents.has(`${file}:${curr}`)) {
        const s = suiteParents.get(`${file}:${curr}`)!;
        describe.unshift(s.name);
        curr = s.parentId;
      }
      if (describe.length === 0 && data.parentId === undefined && typeof data.nesting === "number" && data.nesting > 0) {
        describe.push(...(startStacks.get(file) ?? []).slice(0, data.nesting));
      }

      const isAssert = isAssertionFailure(data.details?.error);
      const list = testsByFile.get(file) ?? [];
      list.push({
        file,
        name: data.name ?? "",
        describe,
        status: isAssert ? "assertion" : "error",
        errorDetail: isAssert ? undefined : data.details?.error?.message || "error",
      });
      testsByFile.set(file, list);
    }

    if (event.type === "test:pass") {
      if (data.details?.type === "suite") continue;

      const isFileLevel = namesItsFile(data, rawFile);
      if (isFileLevel) continue;

      const describe: string[] = [];
      let curr = data.parentId;
      while (curr && suiteParents.has(`${file}:${curr}`)) {
        const s = suiteParents.get(`${file}:${curr}`)!;
        describe.unshift(s.name);
        curr = s.parentId;
      }
      if (describe.length === 0 && data.parentId === undefined && typeof data.nesting === "number" && data.nesting > 0) {
        describe.push(...(startStacks.get(file) ?? []).slice(0, data.nesting));
      }

      const isSkip = Boolean(data.skip || data.details?.skip || data.todo);
      const list = testsByFile.get(file) ?? [];
      list.push({
        file,
        name: data.name ?? "",
        describe,
        status: isSkip ? "skip" : "pass",
      });
      testsByFile.set(file, list);
    }
  }

  return { testsByFile, fileErrors, fileStderr, parsedAnyEvent };
}

async function runNodeTestMode(
  opts: RunSealedTestsOptions,
  testEnv: NodeJS.ProcessEnv,
): Promise<RunSealedTestsResult> {
  const reporterRel = `.lykos-seal-reporter-${Date.now()}-${Math.random().toString(36).slice(2)}.cjs`;
  const reporterPath = join(opts.dir, reporterRel);

  writeFileSync(reporterPath, REPORTER_CJS, "utf8");

  try {
    // `node --test` reads its arguments as globs: a file named `[id].test.ts` is written so that it matches itself.
    const quotedFiles = opts.files.map((f) => quoteFile(f.replaceAll("[", "[[]"))).join(" ");
    const injected = `--test-reporter="./${reporterRel}" --test-reporter-destination=stdout ${quotedFiles}`;
    const cmd = commandWith(opts.template, injected);
    const { stdout, stderr } = await runTestCommand(opts, cmd, testEnv, true);

    let realDir = opts.dir;
    try {
      realDir = realpathSync(opts.dir);
    } catch {}
    const { testsByFile, fileErrors, fileStderr, parsedAnyEvent } = parseNodeTestStream(stdout, (rawFile) => mapReportedPath(rawFile, opts.files, opts.dir, realDir));

    if (!parsedAnyEvent) {
      return {
        ok: false,
        adapter: "node:test",
        tests: [],
        errors: [`test command failed to produce reporter output:\n${stderr || stdout}`],
        fileErrors: new Map(),
        rawOutput: `${stdout}\n${stderr}`,
      };
    }

    return validateResults(opts, "node:test", testsByFile, fileErrors, fileStderr, `${stdout}\n${stderr}`);
  } finally {
    try {
      if (existsSync(reporterPath)) unlinkSync(reporterPath);
    } catch {}
  }
}

export async function runSealedTests(opts: RunSealedTestsOptions): Promise<RunSealedTestsResult> {
  const testEnv: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  delete testEnv["NODE_TEST_CONTEXT"];
  delete testEnv["VITEST"];

  const adapter = detectAdapter(opts.template);
  const runMode = { exit: runExitMode, vitest: runVitestMode, cargo: runCargoMode, "node:test": runNodeTestMode }[adapter];
  try {
    return await runMode(opts, testEnv);
  } catch (err) {
    if (!(err instanceof TestCommandTimedOut)) throw err;
    return { ok: false, adapter, tests: [], errors: [err.message], fileErrors: new Map(), rawOutput: err.output, timedOut: true };
  }
}

export async function runRedCheck(opts: RunRedCheckOptions): Promise<RunRedCheckResult> {
  const executor = opts.executor ?? localExecutor;
  const res = await runSealedTests({
    executor,
    dir: opts.worktreeDir,
    files: opts.testFiles,
    template: opts.testCommandTemplate,
    mode: "red",
    env: opts.env,
    timeoutMs: opts.timeoutMs,
  });

  const red: SealRedTest[] = res.tests
    .filter((t) => t.status === "assertion")
    .map((t) => ({
      file: t.file,
      describe: t.describe,
      name: t.name,
      failure: "assertion",
    }));

  const { outcome, passing } = redOutcomeOf(res);
  return {
    ok: res.ok,
    outcome,
    adapter: res.adapter,
    red,
    passing,
    errors: res.errors,
    ...(res.rawOutput !== undefined ? { output: res.rawOutput } : {}),
    ...(res.warnings ? { warnings: res.warnings } : {}),
    ...(res.signature ? { signature: res.signature } : {}),
  };
}
