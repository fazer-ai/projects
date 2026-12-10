import { afterEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { pinClock, releaseClock } from "./helpers/search";

// NOTE: fazer-ai/projects#183. A client that names the weekday from its own clock gets it wrong
// whenever the user's calendar is on another day, so `/me` and `whoami` carry it next to `today`.

interface Day {
  today: string;
  todayWeekday: string;
}

async function dayOf(headers: Record<string, string>): Promise<Day> {
  const res = await api("/api/v1/me", { headers });
  if (res.status !== 200) {
    throw new Error(`/me: ${res.status} ${await res.text()}`);
  }
  const { today, todayWeekday } = (await res.json()) as Day;
  return { today, todayWeekday };
}

async function whoamiDay(token: string): Promise<Day> {
  const { today, todayWeekday } = await toolData<Day>(token, "whoami");
  return { today, todayWeekday };
}

async function personWithKey(timezone: string) {
  const person = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
    timezone,
  });
  const cookie = await sessionCookieFor(person);
  const key = await createKeyByCookie(cookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  return { cookie, key };
}

describeIntegration("todayWeekday on /me and whoami", () => {
  afterEach(releaseClock);

  test("in Pacific/Kiritimati, while it is still Thursday 2026-10-01 in São Paulo, both say Friday 2026-10-02", async () => {
    pinClock("2026-10-01T15:00:00Z");
    const { key } = await personWithKey("Pacific/Kiritimati");

    const friday = { today: "2026-10-02", todayWeekday: "friday" };
    expect(await dayOf(withBearer(key.token))).toEqual(friday);
    expect(await whoamiDay(key.token)).toEqual(friday);
  });

  test("a web session reads the person's zone, a key its agent's, and a PATCH of the timezone shows on the next call", async () => {
    // NOTE: 06:00 of Friday in São Paulo and in UTC, 22:00 of Thursday in Pago Pago, 23:00 of
    // Friday in Kiritimati.
    pinClock("2026-10-02T09:00:00Z");
    const { cookie, key } = await personWithKey("Pacific/Pago_Pago");
    const thursday = { today: "2026-10-01", todayWeekday: "thursday" };
    const friday = { today: "2026-10-02", todayWeekday: "friday" };

    expect(await dayOf(withCookie(cookie))).toEqual(thursday);
    expect(await dayOf(withBearer(key.token))).toEqual(thursday);
    expect(await whoamiDay(key.token)).toEqual(thursday);

    const patched = await json(
      "/api/v1/me",
      "PATCH",
      { timezone: "Pacific/Kiritimati" },
      withBearer(key.token),
    );
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as Day).todayWeekday).toBe("friday");

    expect(await dayOf(withBearer(key.token))).toEqual(friday);
    expect(await whoamiDay(key.token)).toEqual(friday);
    // NOTE: the agent moved, its person did not.
    expect(await dayOf(withCookie(cookie))).toEqual(thursday);
  });
});
