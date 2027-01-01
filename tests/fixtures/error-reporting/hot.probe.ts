import {
  initErrorReporting,
  logUncaughtUnderHot,
} from "@/api/lib/error-reporting";

// NOTE: Not a test of its own: tests/api/error-reporting.test.ts runs it under `bun --hot`, which
// keeps the process. The second call is what a reload does.
logUncaughtUnderHot();
logUncaughtUnderHot();
await initErrorReporting();
Promise.reject(new Error("hot reject"));
queueMicrotask(() => {
  throw new Error("hot throw");
});
// NOTE: after both. Without the listener only the first one is printed.
setImmediate(() => process.exit(0));
