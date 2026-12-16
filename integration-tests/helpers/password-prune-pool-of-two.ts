// NOTE: fazer-ai/projects#1194. Run as its own process with DATABASE_POOL_MAX=2, which leaves the
// app's client one connection (`pool-budget.ts`), the pool the verifier's scenario uses. The test
// holds a SHARE lock on password_failures, so a prune that started during the login would hold that
// one connection for its 200 ms bound and the rest of the login would wait for it. Logs in once
// through the API and reports, on a line that starts with REPORT (the app's logger writes to stdout
// too), the status, how long the login took, whether a prune was running when the response came
// back, and whether one started after it.

import api from "@/api";
import {
  passwordPruneRunning,
  passwordPruneSettled,
} from "@/api/features/auth/password-budget.service";

const started = performance.now();
const res = await api.handle(
  new Request("http://localhost/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: process.env.LOGIN_EMAIL,
      password: process.env.LOGIN_PASSWORD,
    }),
  }),
);
const ms = performance.now() - started;
const runningAtAnswer = passwordPruneRunning();
await new Promise<void>((resolve) => setImmediate(resolve));
const startedAfter = passwordPruneRunning();
await passwordPruneSettled();
console.log(
  `REPORT ${JSON.stringify({ status: res.status, ms, runningAtAnswer, startedAfter })}`,
);
process.exit(0);
