/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { api, appFetch } from "@/client/lib/api";
import { ApiError } from "@/client/lib/apiError";
import { fetchAttachmentText } from "@/client/lib/attachments";
import { isNetworkFailing, reportResponse } from "@/client/lib/connectivity";
import { LIVE_ORIGIN_HEADER } from "@/client/lib/liveOrigin";
import {
  rememberOrganizations,
  resetOrganizationDirectoryForTests,
  setPageOrganizationSlugForTests,
} from "@/client/lib/pageOrganization";
import { cutMidBody, installFakeApi, reply } from "../utils/fakeApi";

// NOTE: Codex r3 on #299: the one raw request to the app goes the way Eden's do, and both announce a
// 401 and a 429 to the whole page (mutation round on 048ab347).

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
beforeEach(() => happyDom().setURL("http://localhost:3000/"));
afterAll(() => happyDom().setURL("about:blank"));

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  reportResponse();
});

function events() {
  const seen: string[] = [];
  const on401 = () => seen.push("401");
  const on429 = () => seen.push("429");
  window.addEventListener("auth:unauthorized", on401);
  window.addEventListener("api:rate-limited", on429);
  return {
    seen,
    stop: () => {
      window.removeEventListener("auth:unauthorized", on401);
      window.removeEventListener("api:rate-limited", on429);
    },
  };
}

describe("appFetch", () => {
  test("sends the app's headers through the app's fetcher, and a request nobody answered is ApiError(0) and marks the network failing", async () => {
    const fake = installFakeApi({
      "GET /api/v1/x": () => {
        throw new TypeError("Failed to fetch");
      },
    });
    restore = fake.restore;
    const error = await appFetch("/api/v1/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect(isNetworkFailing()).toBe(true);
    const headers = fake.calls[0]?.headers ?? {};
    expect(headers["Accept-Language"]).toBeTruthy();
    expect(LIVE_ORIGIN_HEADER in headers).toBe(true);
  });

  test("an aborted request rejects as the abort, not as an ApiError", async () => {
    restore = installFakeApi({ "GET /api/v1/x": () => ({ ok: true }) }).restore;
    const controller = new AbortController();
    controller.abort();
    const error = await appFetch("/api/v1/x", {
      signal: controller.signal,
    }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ApiError);
    expect((error as Error).name).toBe("AbortError");
  });

  test("a refusal carries its status and the server's words", async () => {
    restore = installFakeApi({
      "GET /api/v1/x": () => reply(403, { error: "Sem acesso" }),
    }).restore;
    const error = (await appFetch("/api/v1/x").catch(
      (e: unknown) => e,
    )) as ApiError;
    expect(error.status).toBe(403);
    expect(error.serverMessage).toBe("Sem acesso");
  });

  test("a 401 and a 429 are announced, from appFetch and from the Eden client alike", async () => {
    let status = 401;
    restore = installFakeApi({
      "GET /api/v1/x": () => reply(status, { error: "no" }),
      "GET /api/v1/attachments/limits": () => reply(status, { error: "no" }),
    }).restore;
    const heard = events();
    try {
      await appFetch("/api/v1/x").catch(() => {});
      await api.api.v1.attachments.limits.get();
      status = 429;
      await appFetch("/api/v1/x").catch(() => {});
      await api.api.v1.attachments.limits.get();
      expect(heard.seen).toEqual(["401", "401", "429", "429"]);
    } finally {
      heard.stop();
    }
  });
});

describe("organization loss", () => {
  // NOTE: Codex r9 on #771. A page whose socket is down learns it was removed from its organization
  // from any answer: the server's 404 carries the code in a header, and the page hears it as it hears
  // the socket's close. Any other 404 says nothing about the organization.
  test("a 404 refusing the page's organization is announced; another 404 is not", async () => {
    let organizationRefused = true;
    const answer = () =>
      organizationRefused
        ? Response.json(
            { error: "Organization not found", code: "organization_not_found" },
            {
              status: 404,
              headers: { "x-organization-error": "organization_not_found" },
            },
          )
        : reply(404, { error: "Not found" });
    restore = installFakeApi({
      "GET /api/v1/x": answer,
      "GET /api/v1/attachments/limits": answer,
    }).restore;
    let lost = 0;
    const onLost = () => {
      lost += 1;
    };
    window.addEventListener("organization:lost", onLost);
    try {
      await appFetch("/api/v1/x").catch(() => {});
      await api.api.v1.attachments.limits.get();
      expect(lost).toBe(2);
      organizationRefused = false;
      await appFetch("/api/v1/x").catch(() => {});
      await api.api.v1.attachments.limits.get();
      expect(lost).toBe(2);
    } finally {
      window.removeEventListener("organization:lost", onLost);
    }
  });
});

// NOTE: fazer-ai/projects#851 (Codex r1 on #864). The page names the organization it holds beside its
// slug, and the server's 409 saying the slug names another one by now is announced to the page.
describe("organization moved", () => {
  afterEach(() => {
    setPageOrganizationSlugForTests(null);
    resetOrganizationDirectoryForTests();
  });

  test("every request carries the slug with the organization the page holds, and a 409 moved is announced", async () => {
    setPageOrganizationSlugForTests("acme");
    rememberOrganizations([{ id: "7", slug: "acme" }]);
    let moved = true;
    const answer = () =>
      moved
        ? Response.json(
            { error: "moved", code: "organization_moved" },
            {
              status: 409,
              headers: { "x-organization-error": "organization_moved" },
            },
          )
        : reply(409, { error: "Conflict" });
    const fake = installFakeApi({
      "GET /api/v1/x": answer,
      "GET /api/v1/attachments/limits": answer,
    });
    restore = fake.restore;
    let heard = 0;
    const onMoved = () => {
      heard += 1;
    };
    window.addEventListener("organization:moved", onMoved);
    try {
      await appFetch("/api/v1/x").catch(() => {});
      await api.api.v1.attachments.limits.get();
      expect(heard).toBe(2);
      for (const call of fake.calls) {
        const headers = new Headers(call.headers);
        expect(headers.get("x-organization")).toBe("acme");
        expect(headers.get("x-organization-id")).toBe("acme:7");
      }
      moved = false;
      await appFetch("/api/v1/x").catch(() => {});
      expect(heard).toBe(2);
    } finally {
      window.removeEventListener("organization:moved", onMoved);
    }
  });
});

describe("fetchAttachmentText", () => {
  test("a body cut while it is read is the server's fault (unreadable), with the status it came with", async () => {
    restore = installFakeApi({
      "GET /api/v1/attachments/:id/text": () => cutMidBody(200, "texto"),
    }).restore;
    const error = (await fetchAttachmentText("1").catch(
      (e: unknown) => e,
    )) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.unreadable).toBe(true);
    expect(error.status).toBe(200);
  });
});

describe("organization suspended", () => {
  // NOTE: fazer-ai/projects#887. The server's 403 for a suspended organization carries its code in a
  // header, and the page hears it from any answer; any other 403 (a missing scope) says nothing.
  test("a 403 refusing a suspended organization is announced; another 403 is not", async () => {
    let suspended = true;
    const answer = () =>
      suspended
        ? Response.json(
            {
              error: "This organization is suspended.",
              code: "organization_suspended",
            },
            {
              status: 403,
              headers: {
                "x-organization-error": "organization_suspended",
                "x-organization-error-id": "7",
              },
            },
          )
        : reply(403, { error: "Forbidden" });
    restore = installFakeApi({
      "GET /api/v1/x": answer,
      "GET /api/v1/attachments/limits": answer,
    }).restore;
    let heard = 0;
    const named: unknown[] = [];
    const onSuspended = (event: Event) => {
      heard += 1;
      named.push((event as CustomEvent).detail?.organizationId);
    };
    window.addEventListener("organization:suspended", onSuspended);
    try {
      await appFetch("/api/v1/x").catch(() => {});
      await api.api.v1.attachments.limits.get();
      expect(heard).toBe(2);
      // NOTE: the event names the organization the answer refused (Codex r1 on #895).
      expect(named).toEqual(["7", "7"]);
      suspended = false;
      await appFetch("/api/v1/x").catch(() => {});
      await api.api.v1.attachments.limits.get();
      expect(heard).toBe(2);
    } finally {
      window.removeEventListener("organization:suspended", onSuspended);
    }
  });

  // NOTE: Codex r29 on #895. A refusal without the id header may be about another organization: it asks
  // for a reread and never stands for the page's organization.
  test("a suspension refusal that does not name its organization asks for a reread instead", async () => {
    restore = installFakeApi({
      "GET /api/v1/x": () =>
        Response.json(
          {
            error: "This organization is suspended.",
            code: "organization_suspended",
          },
          {
            status: 403,
            headers: { "x-organization-error": "organization_suspended" },
          },
        ),
    }).restore;
    let suspended = 0;
    let unnamed = 0;
    const onSuspended = () => {
      suspended += 1;
    };
    const onUnnamed = () => {
      unnamed += 1;
    };
    window.addEventListener("organization:suspended", onSuspended);
    window.addEventListener("organization:suspension-unnamed", onUnnamed);
    try {
      await appFetch("/api/v1/x").catch(() => {});
      expect(suspended).toBe(0);
      expect(unnamed).toBe(1);
    } finally {
      window.removeEventListener("organization:suspended", onSuspended);
      window.removeEventListener("organization:suspension-unnamed", onUnnamed);
    }
  });
});
