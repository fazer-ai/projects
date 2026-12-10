import { afterEach, describe, expect, test } from "bun:test";
import type { Principal } from "@/api/lib/auth";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const {
  accessAddress,
  firstUseInHour,
  principalCredential,
  resetAccessDedupeForTests,
  sessionCredential,
} = await import("@/api/features/core/access-records/access-records");
const { accessPurgeDedupeKey } = await import(
  "@/api/features/core/access-records/access-records.jobs"
);
const config = (await import("@/config")).default;

const input = (credential: string, ip: string) => ({
  userId: 1n,
  principal: "HUMAN" as const,
  orgId: null,
  ip,
  port: null,
  channel: "web" as const,
  credential,
});

afterEach(resetAccessDedupeForTests);

describe("the hourly dedupe of access records", () => {
  test("a credential writes once per IP in a clock hour, again when the hour turns, and a new IP writes at once", () => {
    const at = (iso: string) => new Date(iso);
    expect(
      firstUseInHour(input("key:1", "203.0.113.1"), at("2026-11-17T10:00:00Z")),
    ).toBe(true);
    expect(
      firstUseInHour(input("key:1", "203.0.113.1"), at("2026-11-17T10:59:59Z")),
    ).toBe(false);
    expect(
      firstUseInHour(input("key:1", "203.0.113.2"), at("2026-11-17T10:59:59Z")),
    ).toBe(true);
    expect(
      firstUseInHour(input("key:2", "203.0.113.1"), at("2026-11-17T10:30:00Z")),
    ).toBe(true);
    expect(
      firstUseInHour(input("key:1", "203.0.113.1"), at("2026-11-17T11:00:00Z")),
    ).toBe(true);
  });
});

describe("the credential a principal is deduped by", () => {
  const user = { id: 7n } as Principal["user"];
  test("a session is its hashed token, never the token, and two sessions are two credentials", () => {
    const one = sessionCredential("token-one");
    expect(one).not.toContain("token-one");
    expect(sessionCredential("token-two")).not.toBe(one);
  });
  test("an API key is its id, and an OAuth grant its client, agent, organization and resource", () => {
    expect(
      principalCredential({ via: "API_KEY", user, keyId: 42n } as Principal),
    ).toBe("key:42");
    const grant = (orgId: bigint, via: "MCP" | "API_KEY") =>
      principalCredential({
        via,
        user,
        keyId: null,
        oauthClientId: "c1",
        orgId,
      } as unknown as Principal);
    expect(grant(1n, "MCP")).toBe("oauth:c1:7:1:MCP");
    expect(grant(2n, "MCP")).not.toBe(grant(1n, "MCP"));
    expect(grant(1n, "API_KEY")).not.toBe(grant(1n, "MCP"));
  });
});

describe("the address an access is recorded with", () => {
  const server = (address: string, port: number) => ({
    requestIP: () => ({ address, port }),
  });
  const realTrust = config.trustProxy;
  afterEach(() => {
    config.trustProxy = realTrust;
  });

  test("straight from the client, the socket's address and source port", () => {
    config.trustProxy = false;
    const request = new Request("http://localhost/", {
      headers: { "x-forwarded-for": "198.51.100.9" },
    });
    expect(accessAddress(request, server("203.0.113.5", 51234))).toEqual({
      ip: "203.0.113.5",
      port: 51234,
    });
  });

  test("an IPv4 client on a dual-stack socket is recorded as its IPv4 address, with its port", () => {
    config.trustProxy = false;
    expect(
      accessAddress(
        new Request("http://localhost/"),
        server("::ffff:203.0.113.5", 51234),
      ),
    ).toEqual({ ip: "203.0.113.5", port: 51234 });
  });

  test("behind a trusted proxy, the forwarded address and no port: the proxy's own port is not the client's", () => {
    config.trustProxy = "auto";
    const request = new Request("http://localhost/", {
      headers: { "x-forwarded-for": "198.51.100.9" },
    });
    expect(accessAddress(request, server("10.0.0.2", 40000))).toEqual({
      ip: "198.51.100.9",
      port: null,
    });
  });
});

test("the purge's dedupe key is the UTC day, so a planner pass plans it once a day", () => {
  expect(accessPurgeDedupeKey(new Date("2026-11-17T00:00:00Z"))).toBe(
    "purge:2026-11-17",
  );
  expect(accessPurgeDedupeKey(new Date("2026-11-17T23:59:59Z"))).toBe(
    "purge:2026-11-17",
  );
  expect(accessPurgeDedupeKey(new Date("2026-11-18T00:00:00Z"))).toBe(
    "purge:2026-11-18",
  );
});
