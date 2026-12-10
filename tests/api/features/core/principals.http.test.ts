import { afterEach, describe, expect, test } from "bun:test";
import type { Principal } from "@/api/lib/auth";
import { mockAgent, setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { meBody } = await import(
  "@/api/features/core/principals/principals.http"
);
const { clock } = await import("@/api/lib/clock");

const realNow = clock.now;

function pin(iso: string) {
  const instant = Temporal.Instant.from(iso);
  clock.now = () => instant;
}

const principalIn = (timezone: string): Principal => ({
  user: {
    id: mockAgent.id,
    handle: mockAgent.handle,
    name: mockAgent.name,
    email: mockAgent.email,
    kind: mockAgent.kind,
    role: "USER",
    timezone,
    ownerId: 1n,
    googlePictureUrl: null,
    photoId: null,
  },
  via: "API_KEY",
  scopes: ["read"],
  keyId: 1n,
  orgId: 1n,
});

const dayOf = (timezone: string) => {
  const principal = principalIn(timezone);
  const { today, todayWeekday } = meBody(principal, principal.user, null);
  return { today, todayWeekday };
};

describe("todayWeekday in the body of /me and whoami", () => {
  afterEach(() => {
    clock.now = realNow;
  });

  test("is the weekday of `today` in the user's timezone, not São Paulo's nor UTC's", () => {
    // NOTE: noon of a Thursday in São Paulo and 15:00 in UTC, already 05:00 of Friday in Kiritimati.
    pin("2026-10-01T15:00:00Z");
    expect(dayOf("America/Sao_Paulo")).toEqual({
      today: "2026-10-01",
      todayWeekday: "thursday",
    });
    expect(dayOf("UTC")).toEqual({
      today: "2026-10-01",
      todayWeekday: "thursday",
    });
    expect(dayOf("Pacific/Kiritimati")).toEqual({
      today: "2026-10-02",
      todayWeekday: "friday",
    });
  });

  test("lags behind São Paulo and UTC in Pago Pago", () => {
    // NOTE: 06:00 of Friday in São Paulo, still 22:00 of Thursday in Pago Pago.
    pin("2026-10-02T09:00:00Z");
    expect(dayOf("America/Sao_Paulo")).toEqual({
      today: "2026-10-02",
      todayWeekday: "friday",
    });
    expect(dayOf("Pacific/Pago_Pago")).toEqual({
      today: "2026-10-01",
      todayWeekday: "thursday",
    });
  });

  test("follows the API clock, so a day far from the machine's is read the same way", () => {
    pin("2027-01-01T10:30:00Z");
    expect(dayOf("Pacific/Kiritimati")).toEqual({
      today: "2027-01-02",
      todayWeekday: "saturday",
    });
    expect(dayOf("Pacific/Pago_Pago")).toEqual({
      today: "2026-12-31",
      todayWeekday: "thursday",
    });
  });

  test("a PATCH /me body reads the user it is handed, so a new timezone moves the weekday with it", () => {
    pin("2026-10-01T15:00:00Z");
    const principal = principalIn("America/Sao_Paulo");
    const after = meBody(
      principal,
      {
        ...principal.user,
        timezone: "Pacific/Kiritimati",
      },
      null,
    );
    expect(after.today).toBe("2026-10-02");
    expect(after.todayWeekday).toBe("friday");
  });
});
