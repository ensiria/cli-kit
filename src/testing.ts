/**
 * Test helpers: a fake terminal that captures what a script prints, a one-call way to run a script in a test, ways
 * to run a script file or a package's script as its own process, and temporary folders that a test run removes at
 * its end.
 *
 * @remarks
 * Tests never depend on the real terminal: `createTestIo` sets TTY on or off, the width and the environment, and
 * captures both streams; `runScript` returns the exit code and the output with escape codes stripped;
 * `runScriptProcess` runs an entry file that calls `.run()` when loaded, which a test cannot import;
 * `runPackageScript` runs one of a package's `package.json` scripts, as a package manager would.
 *
 * Tests never leave folders behind: the test runner's global setup calls `makeRunTempFolder`, which points `TMPDIR`
 * at a folder of the run's own and returns the teardown that removes it; a test makes its folders with `tempDir`.
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { PassThrough } from "node:stream";

import type { ExitSignal, InputStream, OutputStream } from "./io.types.ts";
import type { Script } from "./script.types.ts";
import type { ScriptProcessRun, ScriptRun, TestIo, TestIoOptions } from "./testing.types.ts";
import { stripAnsi } from "./text.ts";

/** A captured output stream. */
const captureStream = (
  isTTY: boolean,
  columns: number,
  record: (text: string) => void
): OutputStream & { readonly text: () => string } => {
  let text = "";
  return {
    isTTY,
    columns,
    write: (chunk: string): boolean => {
      text += chunk;
      record(chunk);
      return true;
    },
    text: (): string => text
  };
};

/** A stdin that holds the given text and stays open until `end` is called. */
const inputStream = (isTTY: boolean, input: string | undefined): PassThrough & InputStream => {
  const stream: PassThrough & InputStream = Object.assign(new PassThrough(), {
    isTTY,
    setRawMode: isTTY ? (): undefined => undefined : undefined
  });
  stream.setEncoding("utf8");
  if (input !== undefined) stream.write(input);
  return stream;
};

/**
 * A fake terminal for tests.
 *
 * @param options - TTY, width, environment, stdin text and arguments.
 * @returns The io and accessors for what was written.
 * @example
 * ```ts
 * const test = createTestIo({ tty: true, env: { FORCE_COLOR: "1" } });
 * await script.run(["--check"], { io: test.io });
 * expect(stripAnsi(test.stdout())).toContain("valid");
 * ```
 */
export const createTestIo = (options: TestIoOptions = {}): TestIo => {
  const isTTY = options.tty ?? false;
  const columns = options.columns ?? 80;
  let output = "";
  const record = (chunk: string): void => {
    output += chunk;
  };
  const stdout = captureStream(isTTY, columns, record);
  const stderr = captureStream(isTTY, columns, record);
  const stdin = inputStream(isTTY, options.input);
  const signals = new EventEmitter();
  let exitedWith: number | undefined;
  let exitCode: number | undefined;
  return {
    io: {
      cwd: options.cwd ?? "/",
      argv: options.argv ?? [],
      stdout,
      stderr,
      stdin,
      env: options.env ?? {},
      signals: {
        on: (signal: ExitSignal, listener: () => void): unknown => signals.on(signal, listener),
        off: (signal: ExitSignal, listener: () => void): unknown => signals.off(signal, listener)
      },
      setExitCode: (code: number): void => {
        exitCode = code;
      },
      exit: (code: number): void => {
        exitedWith = code;
      },
      ...(options.exec === undefined ? {} : { runProgram: options.exec })
    },
    stdout: stdout.text,
    stderr: stderr.text,
    output: (): string => output,
    type: (text: string): void => {
      stdin.write(text);
    },
    endInput: (): void => {
      stdin.end();
    },
    signal: (signal: ExitSignal): void => {
      signals.emit(signal);
    },
    exitedWith: (): number | undefined => exitedWith,
    exitCode: (): number | undefined => exitCode
  };
};

/**
 * Runs a script in a test and returns its exit code and output.
 *
 * @param script - What `defineScript` returned.
 * @param argv - The command-line arguments.
 * @param options - The fake terminal (see {@link createTestIo}).
 * @returns The exit code, and stdout / stderr with and without escape codes.
 * @example
 * ```ts
 * const { exitCode, stdout } = await runScript(script, ["--json"]);
 * expect(exitCode).toBe(EXIT.ok);
 * ```
 */
export const runScript = async (
  script: Script,
  argv: readonly string[] = [],
  options: TestIoOptions = {}
): Promise<ScriptRun> => {
  const test = createTestIo(options);
  const exitCode = await script.run(argv, { io: test.io });
  return {
    exitCode,
    stdout: stripAnsi(test.stdout()),
    stderr: stripAnsi(test.stderr()),
    rawStdout: test.stdout(),
    rawStderr: test.stderr()
  };
};

/**
 * Runs a script file as its own Node process in a test, with colour off, and returns its exit code and output.
 *
 * @remarks
 * For a script's entry (`<command>.mts`), which calls `.run()` as soon as it is loaded and so cannot be imported by a
 * test the way {@link runScript} needs. The child gets only `NO_COLOR=1` and the given variables as its environment,
 * so the caller's terminal settings (`FORCE_COLOR`, `CI`) never change its output.
 *
 * @param path - The script file.
 * @param argv - The command-line arguments.
 * @param env - Extra environment variables for the child.
 * @returns The exit code (`null` when killed by a signal), stdout and stderr.
 * @example
 * ```ts
 * const { exitCode, stdout } = runScriptProcess(join(import.meta.dirname, "build-order.mts"), ["--check"]);
 * expect(exitCode).toBe(EXIT.ok);
 * ```
 */
export const runScriptProcess = (
  path: string,
  argv: readonly string[] = [],
  env: Readonly<Record<string, string>> = {}
): ScriptProcessRun => {
  const result = spawnSync(process.execPath, [path, ...argv], {
    encoding: "utf8",
    env: { NO_COLOR: "1", ...env }
  });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
};

/** How long `runPackageScript` lets a script run by default, in milliseconds. */
const PACKAGE_SCRIPT_TIMEOUT_MS = 60_000;

/** An argument `runPackageScript` passes to the shell as it is: no character a shell would read. */
const PLAIN_WORD = /^[\w@%+=:,./-]+$/u;

/**
 * The `node_modules/.bin` folders from a package's folder up to the file system's root, nearest first, as a package
 * manager puts them before `PATH` when it runs a script.
 */
const binFolders = (packageDir: string): string[] => {
  const folders: string[] = [];
  let folder = nodePath.resolve(packageDir);
  for (;;) {
    folders.push(nodePath.join(folder, "node_modules", ".bin"));
    const parent = nodePath.dirname(folder);
    if (parent === folder) return folders;
    folder = parent;
  }
};

/**
 * Runs one of a package's `package.json` scripts in a test, as a package manager would, colour off, and returns its
 * exit code and output.
 *
 * @remarks
 * For a check a package runs as a script, such as a texts or a catalog check, kept honest by the package's own tests.
 * The script's command runs in the package's folder through the shell, with every `node_modules/.bin` from that
 * folder up put before `PATH`, so it finds its tools wherever the workspace installed them; no package manager is
 * needed. The child keeps the caller's environment, with `NO_COLOR=1`. Each argument is passed to the shell as it is,
 * so it must be a plain word (letters, digits, `_ @ % + = : , . / -`); anything else throws.
 *
 * @param packageDir - The package's folder, where its `package.json` is.
 * @param name - The script's name in `scripts`.
 * @param argv - Arguments added after the script's command.
 * @param timeoutMs - How long the script may run before it is killed, in milliseconds.
 * @returns The exit code (`null` when killed by a signal or past `timeoutMs`), stdout and stderr.
 * @throws When the package has no such script, or an argument is not a plain word.
 * @example
 * ```ts
 * const run = runPackageScript(fileURLToPath(new URL("..", import.meta.url)), "texts", ["--check"]);
 * expect(run.exitCode, `${run.stdout}${run.stderr}`).toBe(EXIT.ok);
 * ```
 */
export const runPackageScript = (
  packageDir: string,
  name: string,
  argv: readonly string[] = [],
  timeoutMs: number = PACKAGE_SCRIPT_TIMEOUT_MS
): ScriptProcessRun => {
  const manifest: unknown = JSON.parse(fs.readFileSync(nodePath.join(packageDir, "package.json"), "utf8"));
  const scripts =
    typeof manifest === "object" && manifest !== null && "scripts" in manifest ? manifest.scripts : undefined;
  const command: unknown =
    typeof scripts === "object" && scripts !== null
      ? Object.entries(scripts).find(([key]) => key === name)?.[1]
      : undefined;
  if (typeof command !== "string") throw new Error(`${packageDir} has no script "${name}"`);
  const unsafe = argv.find((word) => !PLAIN_WORD.test(word));
  if (unsafe !== undefined) throw new Error(`"${unsafe}" is not a plain word a shell passes as it is`);
  const path = [...binFolders(packageDir), process.env["PATH"] ?? ""].join(nodePath.delimiter);
  const result = spawnSync([command, ...argv].join(" "), {
    cwd: packageDir,
    encoding: "utf8",
    shell: true,
    timeout: timeoutMs,
    env: { ...process.env, PATH: path, NO_COLOR: "1" }
  });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
};

/** Names the run's temporary folder while a run lasts (set by {@link makeRunTempFolder}). */
const RUN_TEMP_VARIABLE = "CLI_KIT_TEST_RUN_TEMP";

/** Names the system's temporary folder while a run has a folder of its own. */
const SYSTEM_TEMP_VARIABLE = "CLI_KIT_TEST_SYSTEM_TEMP";

/** The variables `os.tmpdir()` reads: `TMPDIR` on macOS and Linux, `TEMP` and `TMP` on Windows. */
const TEMP_VARIABLES = ["TMPDIR", "TMP", "TEMP"] as const;

/**
 * The run's temporary folder, made by {@link makeRunTempFolder}.
 *
 * @returns The folder, or `undefined` outside a run that has one.
 */
export const runTempFolder = (): string | undefined => {
  const folder = process.env[RUN_TEMP_VARIABLE];
  return folder === undefined || folder === "" ? undefined : folder;
};

/**
 * The system's temporary folder, also while a run points `os.tmpdir()` at its own folder: for a file that every run
 * on the computer must share, such as a lock.
 *
 * @returns The folder `os.tmpdir()` named before the outermost run's setup, or `os.tmpdir()` outside a run.
 */
export const systemTempDir = (): string => {
  const saved = process.env[SYSTEM_TEMP_VARIABLE];
  return saved === undefined || saved === "" ? os.tmpdir() : saved;
};

/**
 * Gives a test run a temporary folder of its own: call it from the test runner's global setup, which runs before the
 * workers start, and return what it returns as the teardown.
 *
 * @remarks
 * It makes one folder in the system's temporary folder and points `TMPDIR` (`TMP` and `TEMP` on Windows) at it, so
 * the workers, the code they test and the processes they start make their folders under `os.tmpdir()` inside it. The
 * teardown puts the variables back and removes the folder, whether the tests passed or failed. A run that is killed
 * outright leaves its one folder, not one per test. Keep the prefix short: every path the run makes grows by it, and a
 * Unix socket's path must stay under 104 bytes on macOS.
 *
 * @param prefix - The start of the run folder's name, so a folder left by a killed run says where it comes from.
 * @returns The teardown, which removes the run's folder with everything in it.
 * @example
 * ```ts
 * // test/tempRun.ts, named in vitest.config.ts as `globalSetup: ["test/tempRun.ts"]`
 * export const setup = (): (() => void) => makeRunTempFolder("my-tool-run-");
 * ```
 */
export const makeRunTempFolder = (prefix: string): (() => void) => {
  const system = systemTempDir();
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), prefix));
  const previous = new Map(
    [...TEMP_VARIABLES, RUN_TEMP_VARIABLE, SYSTEM_TEMP_VARIABLE].map((name) => [name, process.env[name]])
  );
  for (const name of TEMP_VARIABLES) process.env[name] = root;
  process.env[RUN_TEMP_VARIABLE] = root;
  process.env[SYSTEM_TEMP_VARIABLE] = system;
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    // a process a test started may still be writing in here for a moment: the removal is tried again rather than
    // leaving the folder behind on a folder that was not empty for an instant
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
};

/**
 * A test's temporary folder, made in the run's own folder, which the run removes at its end.
 *
 * @param prefix - The start of the folder's name, spaces allowed; six random characters follow it.
 * @returns The folder's absolute path.
 * @throws When the run has no folder of its own: the runner's global setup does not call {@link makeRunTempFolder}.
 * @example
 * ```ts
 * const folder = tempDir("my-tool-cache-");
 * ```
 */
export const tempDir = (prefix: string): string => {
  const root = runTempFolder();
  if (root === undefined) {
    throw new Error(
      `tempDir("${prefix}") needs the run's temporary folder: call makeRunTempFolder() from the test runner's global setup`
    );
  }
  return fs.mkdtempSync(nodePath.join(root, prefix));
};
