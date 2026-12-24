import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";
import { configure } from "@testing-library/react";

// NOTE: the library's own ceiling on `findBy`/`waitFor`, and one that only stops a hang.
const DEFAULT_WAIT_MS = 1000;
const WAIT_CEILING_MS = 4500;
// NOTE: each wait fails on its own ceiling and says what it waited for. This one is for their sum, which
// passes Bun's 5 s in a test that goes through several screens.
const TEST_CEILING_MS = 20_000;

// NOTE: raises both ceilings for the file, or the `describe`, that calls it, and for no other
// (docs/testing.md, "UI waits on the condition"). For waits behind a chain of reads, which outlasts 1 s on
// a loaded machine (fazer-ai/projects#390, #1382). Never for the whole suite: a wait that never ends would
// cost 4.5 s in every file.
export function raiseWaitCeiling() {
  setDefaultTimeout(TEST_CEILING_MS);
  beforeAll(() => configure({ asyncUtilTimeout: WAIT_CEILING_MS }));
  afterAll(() => configure({ asyncUtilTimeout: DEFAULT_WAIT_MS }));
}
