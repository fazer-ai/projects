import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { agentWithKey, resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#739, ported from bunfire#542. GET /api/updates is the instance operator's
// (`users.role = ADMIN` on a browser session), never an organization's owner, never a key. And this
// tree is the Cloud (docs/editions.md): it ships UPDATE_CHECK_URL empty, so the operator's read answers
// the check as off and no request leaves the server.

describeIntegration("the operator's new-version notice", () => {
  beforeEach(() => resetTaskFixtures());
  afterEach(() => resetTaskFixtures());

  test("only the operator's session reads it", async () => {
    const owner = await createHuman({
      email: "olga@example.com",
      handle: "olga",
      orgRole: "owner",
    });
    const operator = await createHuman({
      email: "oscar@example.com",
      handle: "oscar",
      role: "ADMIN",
      orgRole: "member",
    });
    const asOwner = withCookie(await sessionCookieFor(owner));
    const asOperator = withCookie(await sessionCookieFor(operator));

    expect((await api("/api/updates")).status).toBe(401);
    expect((await api("/api/updates", { headers: asOwner })).status).toBe(403);
    const key = await agentWithKey(asOperator, "oscar-robo");
    expect((await api("/api/updates", { headers: key.headers })).status).toBe(
      403,
    );
    expect((await api("/api/updates", { headers: asOperator })).status).toBe(
      200,
    );
  });

  test("with the URL this tree ships, the operator's read sends nothing", async () => {
    const operator = await createHuman({
      email: "oscar@example.com",
      handle: "oscar",
      role: "ADMIN",
      orgRole: "member",
    });
    const asOperator = withCookie(await sessionCookieFor(operator));
    const outbound = spyOn(globalThis, "fetch");
    try {
      const res = await api("/api/updates", { headers: asOperator });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        enabled: false,
        available: false,
        currentVersion: expect.any(String),
        latestVersion: null,
        releaseUrl: null,
      });
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      outbound.mockRestore();
    }
  });
});
