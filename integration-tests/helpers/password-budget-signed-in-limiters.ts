// NOTE: #1233. Run as its own process with STRICT_RATE_LIMIT_PER_MIN=2 and
// USER_RATE_LIMIT_PER_MIN=3, and a global budget no test reaches, so the strict limiter and the
// per-person one can be spent without spending the suite's. A signed-in request skips the global
// limiter and spends the per-person one, which writes its headers after the strict one. The clock is
// set by hand from START, and the two-step enrollment at the end spends the last slot of both
// windows. With SCENARIO "strict-last" the per-person window opens at START and resets at
// START + 60 s, the strict one at START + 100 s, and the enrollment is at START + 50 s. With
// "person-last" the strict window opens at START and the per-person one 10 s later, and the
// enrollment at START + 20 s sees them reset at START + 60 s and START + 70 s. Reports the 429's
// headers on a line that starts with REPORT.

import { setSystemTime } from "bun:test";
import app from "@/app";
import config from "@/config";

const start = Number(process.env.START);
const cookie = process.env.SESSION_COOKIE as string;
const at = (seconds: number) => setSystemTime(new Date(start + seconds * 1000));
const signedIn = () =>
  app
    .handle(
      new Request(`${config.publicUrl}/api/auth/me`, { headers: { cookie } }),
    )
    .then((r) => r.text());
const stranger = () =>
  app
    .handle(
      new Request(`${config.publicUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: config.publicUrl,
        },
        body: JSON.stringify({
          email: "nobody@example.com",
          password: "wrong-password-123",
        }),
      }),
    )
    .then((r) => r.text());

let last: number;
if (process.env.SCENARIO === "strict-last") {
  at(0);
  await signedIn();
  at(10);
  await signedIn();
  at(40);
  await stranger();
  last = 50;
} else {
  at(0);
  await stranger();
  at(10);
  await signedIn();
  at(11);
  await signedIn();
  last = 20;
}
at(last);
const res = await app.handle(
  new Request(`${config.publicUrl}/api/auth/2fa/enroll`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: config.publicUrl,
      cookie,
    },
    body: JSON.stringify({ password: process.env.SESSION_PASSWORD }),
  }),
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
