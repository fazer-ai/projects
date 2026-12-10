import { writeFileSync } from "node:fs";
import { onTestFileLoad } from "./utils/test-file-load";

// NOTE: fazer-ai/projects#118. `scripts/test-memory-guard.ts` names the test file that was running
// when it stopped a command past its memory limit, and piped `bun test` output cannot tell it
// (results print when a file ends, and a file that passes silently prints no header). So this
// preload writes each test file's path to TEST_PROGRESS_FILE as Bun loads it, before any of its code
// runs, which covers a file that allocates at load time as well as one that allocates in a test.
// Without the variable (a plain `bun test`) it does nothing.
const progressFile = process.env.TEST_PROGRESS_FILE;
if (progressFile) {
  onTestFileLoad((path) => writeFileSync(progressFile, path));
}
