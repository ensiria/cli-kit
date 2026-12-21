/**
 * Vitest for the kit: the run leaves no temporary folder behind.
 *
 * @module
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // one temporary folder for the whole run (TMPDIR), removed when the run ends: no test leaves a folder behind
    globalSetup: ["test/tempRun.ts"]
  }
});
