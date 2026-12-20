// NOTE: #1233 (fullstack-master#939). Run as its own process with RATE_LIMIT_PER_MIN=3 and
// STRICT_RATE_LIMIT_PER_MIN=2, so the root app's two IP limiters can be spent in a test without
// spending the suite's. The clock is set by hand from START, and the last login spends the last
// slot of both windows. With SCENARIO "global-last" the global window opens 30 s after the strict
// one closes and resets at START + 121 s, the strict one at START + 90 s, the login at START + 70
// s. With "strict-last" the global window opens 10 s before the strict one, and the login at START
// + 20 s sees them reset at START + 60 s and START + 70 s. With "sub-second" (#1299
// (fullstack-master#952)) the strict window opens at START + 0.9 s and resets at START + 60.9 s,
// the login at START + 1 s. Reports the 429's headers on a line that starts with REPORT.

import { setSystemTime } from "bun:test";
import app from "@/app";
import config from "@/config";

const start = Number(process.env.START);
const at = (seconds: number) => setSystemTime(new Date(start + seconds * 1000));
const health = () =>
  app
    .handle(new Request(`${config.publicUrl}/api/health`))
    .then((r) => r.text());
const login = (email: string, password: string) =>
  app.handle(
    new Request(`${config.publicUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: config.publicUrl,
      },
      body: JSON.stringify({ email, password }),
    }),
  );
const stranger = () =>
  login("nobody@example.com", "wrong-password-123").then((r) => r.text());

let last: number;
if (process.env.SCENARIO === "global-last") {
  at(0);
  await health();
  at(30);
  await stranger();
  at(61);
  await health();
  await health();
  last = 70;
} else if (process.env.SCENARIO === "sub-second") {
  at(0.9);
  await stranger();
  last = 1;
} else {
  at(0);
  await health();
  at(10);
  await stranger();
  last = 20;
}
at(last);
const res = await login(
  process.env.LOGIN_EMAIL as string,
  process.env.LOGIN_PASSWORD as string,
);
await res.text();
console.log(
  `REPORT ${JSON.stringify({
    status: res.status,
    limit: res.headers.get("RateLimit-Limit"),
    reset: res.headers.get("RateLimit-Reset"),
    retryAfter: res.headers.get("Retry-After"),
  })}`,
);
process.exit(0);
