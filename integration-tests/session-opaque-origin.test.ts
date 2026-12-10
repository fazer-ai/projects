import { expect, test } from "bun:test";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { createTask, resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#989. A document of the same site with an opaque origin (a sandboxed frame, a
// `data:` page) can post a form with no preflight, and `SameSite=Lax` sends the session cookie along:
// a request with `Origin: null` signs nobody in, so a write that takes an empty body never runs as the
// person. A key is no cookie and keeps working from anywhere.

const form = (path: string, headers: Record<string, string>) =>
  api(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: "",
  });

async function doneAt(id: string) {
  const row = await prisma.task.findFirstOrThrow({
    where: { orgId: 1n, number: BigInt(id) },
    select: { doneAt: true },
  });
  return row.doneAt;
}

describeIntegration("a session cookie sent with an opaque origin", () => {
  test("a form posted from an opaque origin completes nothing, while the same cookie from the app does", async () => {
    await resetTaskFixtures();
    const person = await createHuman({
      email: "opaca@example.com",
      handle: "opaca",
    });
    const cookie = await sessionCookieFor(person);
    const task = await createTask(withCookie(cookie), { title: "Não tocar" });

    const opaque = await form(
      `/api/v1/tasks/${task.id}/complete`,
      withCookie(cookie, { Origin: "null" }),
    );
    expect(opaque.status).toBe(401);
    expect(await doneAt(task.id)).toBeNull();
    // NOTE: the per-person limiter reads the session the same way: that request is the IP's.
    expect(opaque.headers.get("ratelimit-limit")).toBe(
      String(config.rateLimit.perMin),
    );
    // NOTE: an opaque document's request says `cross-site` when the browser tells.
    const crossSite = await form(
      `/api/v1/tasks/${task.id}/complete`,
      withCookie(cookie, { Origin: "null", "Sec-Fetch-Site": "cross-site" }),
    );
    expect(crossSite.status).toBe(401);
    expect(await doneAt(task.id)).toBeNull();
    const me = await api("/api/auth/me", {
      headers: withCookie(cookie, { Origin: "null" }),
    });
    expect(((await me.json()) as { user: unknown }).user).toBeNull();

    const fromApp = await form(
      `/api/v1/tasks/${task.id}/complete`,
      withCookie(cookie, { Origin: new URL(config.publicUrl).origin }),
    );
    expect(fromApp.status).toBe(200);
    expect(await doneAt(task.id)).not.toBeNull();
  });

  // NOTE: the document goes out with `Referrer-Policy: no-referrer`, under which a browser may send
  // `Origin: null` on the app's own POST; `Sec-Fetch-Site: same-origin` says it is the app.
  test("the app's own write with Origin null under its referrer policy still runs, told by Sec-Fetch-Site", async () => {
    await resetTaskFixtures();
    const person = await createHuman({
      email: "propria@example.com",
      handle: "propria",
    });
    const cookie = await sessionCookieFor(person);
    const task = await createTask(withCookie(cookie), { title: "Da própria" });
    const res = await form(
      `/api/v1/tasks/${task.id}/complete`,
      withCookie(cookie, { Origin: "null", "Sec-Fetch-Site": "same-origin" }),
    );
    expect(res.status).toBe(200);
    expect(await doneAt(task.id)).not.toBeNull();
  });

  test("a key works with an opaque origin, since it rides on no cookie", async () => {
    await resetTaskFixtures();
    const person = await createHuman({
      email: "chave-opaca@example.com",
      handle: "chave-opaca",
    });
    const cookie = await sessionCookieFor(person);
    const { token } = await createKeyByCookie(cookie, {
      name: "script",
      scopes: ["read", "write"],
    });
    const task = await createTask(withCookie(cookie), { title: "Pela chave" });
    const res = await form(
      `/api/v1/tasks/${task.id}/complete`,
      withBearer(token, { Origin: "null" }),
    );
    expect(res.status).toBe(200);
    expect(await doneAt(task.id)).not.toBeNull();
  });
});
