/**
 * Tests for the test helpers themselves.
 *
 * @module
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createTestIo,
  makeRunTempFolder,
  runPackageScript,
  runScriptProcess,
  runTempFolder,
  systemTempDir,
  tempDir
} from "../src/testing.ts";
import { stripAnsi } from "../src/text.ts";

describe("createTestIo", () => {
  it("captures each stream and both in order", () => {
    const test = createTestIo();
    test.io.stdout.write("a");
    test.io.stderr.write("b");
    test.io.stdout.write("c");
    expect(test.stdout()).toBe("ac");
    expect(test.stderr()).toBe("b");
    expect(test.output()).toBe("abc");
  });

  it("fakes a terminal of a given width", () => {
    const test = createTestIo({ tty: true, columns: 120 });
    expect(test.io.stdout.isTTY).toBe(true);
    expect(test.io.stdout.columns).toBe(120);
    expect(test.io.stdin.isTTY).toBe(true);
    expect(createTestIo().io.stdout.isTTY).toBe(false);
  });

  it("isolates the environment", () => {
    expect(createTestIo().io.env).toEqual({});
    expect(createTestIo({ env: { CI: "1" } }).io.env).toEqual({ CI: "1" });
  });

  it("feeds stdin, now and later", async () => {
    const test = createTestIo({ input: "yes\n" });
    test.type("no\n");
    test.endInput();
    let text = "";
    for await (const chunk of test.io.stdin) text += String(chunk);
    expect(text).toBe("yes\nno\n");
  });
});

describe("stripAnsi", () => {
  it("removes escape codes", () => {
    expect(stripAnsi("\u001B[32m✓\u001B[39m done")).toBe("✓ done");
  });
});

describe("runScriptProcess", () => {
  it("runs a file as a process, colour off, with only the given environment", () => {
    const folder = tempDir("cli-kit-process-");
    try {
      const file = join(folder, "probe.mjs");
      writeFileSync(
        file,
        [
          "process.stdout.write(JSON.stringify([process.argv.slice(2), process.env.NO_COLOR, process.env.EXTRA, process.env.HOME]));",
          'process.stderr.write("err");',
          "process.exitCode = 3;"
        ].join("\n")
      );
      const run = runScriptProcess(file, ["--check"], { EXTRA: "x" });
      expect(run.exitCode).toBe(3);
      expect(JSON.parse(run.stdout)).toEqual([["--check"], "1", "x", null]);
      expect(run.stderr).toBe("err");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("runPackageScript", () => {
  /** A package in a temporary folder whose script runs a tool from a `node_modules/.bin` above it. */
  const makePackage = (folder: string): string => {
    const bin = join(folder, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "probe-tool"),
      [
        "#!/usr/bin/env node",
        "process.stdout.write(JSON.stringify([process.argv.slice(2), process.env.NO_COLOR]));",
        'process.stderr.write("err");',
        "process.exitCode = 3;"
      ].join("\n"),
      { mode: 0o755 }
    );
    const packageDir = join(folder, "packages", "probe");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "probe", scripts: { check: "probe-tool --package ." } })
    );
    return packageDir;
  };

  it("runs the script with the tools of every node_modules/.bin above it, colour off", () => {
    const folder = tempDir("cli-kit-package-");
    try {
      const run = runPackageScript(makePackage(folder), "check", ["--check"]);
      expect(run.exitCode).toBe(3);
      expect(JSON.parse(run.stdout)).toEqual([["--package", ".", "--check"], "1"]);
      expect(run.stderr).toBe("err");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a script the package does not have and an argument a shell would read", () => {
    const folder = tempDir("cli-kit-package-");
    try {
      const packageDir = makePackage(folder);
      expect(() => runPackageScript(packageDir, "missing")).toThrow('has no script "missing"');
      expect(() => runPackageScript(packageDir, "check", ["a; rm x"])).toThrow("is not a plain word");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("the run's temporary folder", () => {
  /** The variables a run's folder changes, as they were before each test (this file runs under one itself). */
  let before: Record<string, string | undefined> = {};

  beforeEach(() => {
    before = Object.fromEntries(
      ["TMPDIR", "TMP", "TEMP", "CLI_KIT_TEST_RUN_TEMP", "CLI_KIT_TEST_SYSTEM_TEMP"].map((name) => [
        name,
        process.env[name]
      ])
    );
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("points os.tmpdir() at a new folder for the run, then removes it and puts the variables back", () => {
    const system = systemTempDir();
    const teardown = makeRunTempFolder("cli-kit-probe-");
    const root = runTempFolder() ?? "";
    expect(tmpdir()).toBe(root);
    expect(basename(root)).toMatch(/^cli-kit-probe-/);
    expect(systemTempDir()).toBe(system);

    const folder = tempDir("made by a test ");
    const nested = join(tmpdir(), "made by the code under test");
    mkdirSync(nested);
    writeFileSync(join(folder, "file.txt"), "kept until the run ends");
    expect(dirname(folder)).toBe(root);
    expect(dirname(nested)).toBe(root);

    teardown();
    expect(existsSync(root)).toBe(false);
    expect(process.env["TMPDIR"]).toBe(before["TMPDIR"]);
    expect(runTempFolder()).toBe(before["CLI_KIT_TEST_RUN_TEMP"]);
    expect(systemTempDir()).toBe(system);
  });

  it("names the system's temporary folder, not the run's, during a run", () => {
    expect(tmpdir()).toBe(runTempFolder());
    expect(systemTempDir()).not.toBe(tmpdir());
    expect(dirname(tmpdir())).toBe(resolve(systemTempDir()));
  });

  it("makes a folder whose name keeps the prefix's spaces", () => {
    const folder = tempDir("cli kit cache ");
    expect(basename(folder)).toMatch(/^cli kit cache \w{6}$/);
    expect(statSync(folder).isDirectory()).toBe(true);
  });

  it("refuses to make a folder when the run has no temporary folder of its own", () => {
    delete process.env["CLI_KIT_TEST_RUN_TEMP"];
    expect(() => tempDir("nowhere ")).toThrow(/makeRunTempFolder/);
  });
});
