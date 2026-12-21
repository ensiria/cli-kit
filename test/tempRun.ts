/**
 * The test run's global setup: the run gets a temporary folder of its own, removed at its end.
 *
 * @module
 */
import { makeRunTempFolder } from "../src/testing.ts";

/**
 * Makes the run's temporary folder.
 *
 * @returns The teardown that removes it.
 */
export const setup = (): (() => void) => makeRunTempFolder("cli-kit-run-");
