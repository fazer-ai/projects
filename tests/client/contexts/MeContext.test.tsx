/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

let organizationNotFound = false;
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    user: { id: "1", email: "gabriel@example.com" },
    organizationNotFound,
  }),
});

const { MeProvider, useMe } = await import("@/client/contexts/MeContext");
const { setPageOrganizationSlugForTests } = await import(
  "@/client/lib/pageOrganization"
);

let restore: (() => void) | null = null;
afterEach(() => {
  setPageOrganizationSlugForTests(null);
  organizationNotFound = false;
  cleanup();
  restore?.();
  restore = null;
});

let timezone: string | null = null;
function Probe() {
  timezone = useMe().timezone;
  return null;
}

describe("MeProvider", () => {
  test("a window focus with no visibilitychange still refetches (e.g. switching between two visible windows)", async () => {
    // NOTE: `visibilitychange` alone can miss a real focus change: switching between two windows
    // that are both already visible fires `focus` with no `visibilitychange` at all. Without a
    // focus listener here, a timezone changed elsewhere would reach TasksLiveProvider's freshly-
    // reread lists (it already listens for focus) but not this context, leaving date chips and
    // postponement calculated against the OLD zone (round 16 review).
    setPageOrganizationSlugForTests("org");
    let calls = 0;
    const api = installFakeApi({
      "GET /api/v1/me": () => {
        calls += 1;
        return {
          user: {
            id: "1",
            handle: "gabriel",
            name: "Gabriel",
            email: "g@f.example",
            kind: "HUMAN",
            role: "ADMIN",
            timezone: calls === 1 ? "America/Sao_Paulo" : "Pacific/Auckland",
          },
          via: "WEB",
          scopes: ["read", "write"],
          today: "2026-09-23",
        };
      },
    });
    restore = api.restore;
    render(
      <MeProvider>
        <Probe />
      </MeProvider>,
    );
    await act(async () => {});
    expect(timezone).toBe("America/Sao_Paulo");

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(calls).toBe(2);
    expect(timezone).toBe("Pacific/Auckland");
  });

  test("a page with no organization in its address never asks for the principal", async () => {
    // NOTE: fazer-ai/projects#803. `/api/v1/me` acts in an organization, and a page with no slug
    // (the consent screen, the sign-in, the screen of no organization) names none, which the server
    // reads as organization 1: a 409 for everyone outside it. Those pages show no principal.
    setPageOrganizationSlugForTests(null);
    let calls = 0;
    const api = installFakeApi({
      "GET /api/v1/me": () => {
        calls += 1;
        return {};
      },
    });
    restore = api.restore;
    render(
      <MeProvider>
        <Probe />
      </MeProvider>,
    );
    await act(async () => {});
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(calls).toBe(0);
    expect(timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  test("a page whose slug names no organization of the person's never asks either", async () => {
    // NOTE: it draws "Organization not found", and the read would only answer 404 (#803).
    setPageOrganizationSlugForTests("hoje");
    organizationNotFound = true;
    let calls = 0;
    const api = installFakeApi({
      "GET /api/v1/me": () => {
        calls += 1;
        return {};
      },
    });
    restore = api.restore;
    render(
      <MeProvider>
        <Probe />
      </MeProvider>,
    );
    await act(async () => {});
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(calls).toBe(0);
  });
});
