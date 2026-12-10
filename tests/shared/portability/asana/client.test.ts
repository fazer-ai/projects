import { describe, expect, test } from "bun:test";
import {
  ASANA_IN_FLIGHT_MAX,
  ASANA_WINDOW_MARGIN_MS,
  ASANA_WINDOW_MAX,
  ASANA_WINDOW_MS,
  AsanaAddressError,
  AsanaHttpError,
  AsanaMethodError,
  AsanaSizeError,
} from "@/shared/portability/asana/client";
import { memoryStaging } from "@/shared/portability/http";
import { auth, fakeAsana, type Seen, TOKEN } from "./fake";

const FILE =
  "https://asana-user-private-us-east-1.s3.amazonaws.com/assets/1/f.txt?X-Amz-Signature=abc";

describe("the Asana client", () => {
  test("refuses any method but GET before anything leaves the process", async () => {
    const { client, seen } = fakeAsana(() => Response.json({}));
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "post"])
      await expect(
        client().request(method, "/users/me"),
      ).rejects.toBeInstanceOf(AsanaMethodError);
    expect(seen).toHaveLength(0);
  });

  test("sends GET with the token as Bearer, under the API's path, never in the URL", async () => {
    const { client, seen } = fakeAsana(() => Response.json({ data: [] }));
    expect(await client().get("/projects/1/sections")).toEqual({ data: [] });
    expect(seen[0]?.url.toString()).toBe(
      "https://app.asana.com/api/1.0/projects/1/sections",
    );
    expect(seen[0]?.init.method).toBe("GET");
    expect(auth(seen[0] as Seen)).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]?.url.toString()).not.toContain(TOKEN);
  });

  test("never carries the token to another origin through the path, nor follows an API redirect", async () => {
    const { client, seen } = fakeAsana(() => Response.json({}));
    await client().get("//evil.example/x");
    await client().get("https://evil.example/y");
    expect(seen.every((s) => s.url.origin === "https://app.asana.com")).toBe(
      true,
    );
    const redirect = fakeAsana(
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/" },
        }),
    );
    await expect(redirect.client().get("/users/me")).rejects.toBeInstanceOf(
      AsanaHttpError,
    );
    expect(redirect.seen).toHaveLength(1);
  });

  test("keeps the free domain's 150 requests in any minute, and a paid one's 1,500", async () => {
    for (const plan of ["free", "paid"] as const) {
      const max = ASANA_WINDOW_MAX[plan];
      const { client, seen } = fakeAsana(() => Response.json({ data: [] }));
      const c = client(memoryStaging(), plan);
      for (let i = 0; i <= max; i++) await c.get(`/tasks/t${i}`);
      const times = seen.map((s) => s.at);
      expect(times[max - 1]).toBe(0);
      expect(times[max]).toBe(ASANA_WINDOW_MS + ASANA_WINDOW_MARGIN_MS);
    }
  });

  test("reads waking together at the edge of the window never take more places than are left", async () => {
    const { client, seen, sleeps } = fakeAsana(() =>
      Response.json({ data: [] }),
    );
    const c = client();
    const max = ASANA_WINDOW_MAX.free;
    for (let i = 0; i < max - 1; i++) await c.get(`/tasks/s${i}`);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => c.get(`/tasks/c${i}`)),
    );
    // NOTE: One of the eight takes the last place; the other seven wait for the window to move.
    expect(seen.filter((s) => s.at === 0).length).toBeLessThanOrEqual(max);
    expect(seen).toHaveLength(max + 7);
    expect(sleeps.length).toBeGreaterThan(0);
  });

  test("holds at most 50 reads in flight", async () => {
    const pending: (() => void)[] = [];
    const { client } = fakeAsana(
      () =>
        new Promise<Response>((resolve) =>
          pending.push(() => resolve(Response.json({ data: [] }))),
        ),
    );
    const c = client(memoryStaging(), "paid");
    const all = Promise.all(
      Array.from({ length: 80 }, (_, i) => c.get(`/tasks/t${i}`)),
    );
    for (let round = 0; round < 200 && c.requests < 80; round++) {
      await Bun.sleep(0);
      pending.splice(0).forEach((release) => {
        release();
      });
    }
    await all;
    expect(c.requests).toBe(80);
    expect(c.maxInFlight).toBe(ASANA_IN_FLIGHT_MAX);
  });

  test("a 429 waits its Retry-After in seconds or as a date, then a whole window", async () => {
    let n = 0;
    const { client, sleeps } = fakeAsana(() => {
      n++;
      if (n === 1)
        return new Response("", {
          status: 429,
          headers: { "Retry-After": "7" },
        });
      if (n === 2)
        return new Response("", {
          status: 429,
          headers: { "Retry-After": new Date(37_000).toUTCString() },
        });
      if (n === 3) return new Response("", { status: 429 });
      return Response.json({ ok: true });
    });
    expect(await client().get("/users/me")).toEqual({ ok: true });
    expect(sleeps).toEqual([7000, 30_000, ASANA_WINDOW_MS]);
  });

  test("gives up on a 429 that never ends, and answers an error status as an error", async () => {
    const { client, seen } = fakeAsana(() => new Response("", { status: 429 }));
    await expect(client().get("/users/me")).rejects.toMatchObject({
      status: 429,
    });
    expect(seen).toHaveLength(6);
    const denied = fakeAsana(() => new Response("", { status: 401 }));
    await expect(denied.client().get("/users/me")).rejects.toMatchObject({
      status: 401,
    });
  });

  test("stages every page by path and query, never the token, and a retried read spends nothing", async () => {
    const staging = memoryStaging();
    const { client, seen } = fakeAsana(() => Response.json({ data: [] }));
    await client(staging).get("/projects/1/tasks", { limit: "100", a: "1" });
    await client(staging).get("/projects/1/tasks", { a: "1", limit: "100" });
    expect(seen).toHaveLength(1);
    expect(staging.keys()).toEqual(["/api/1.0/projects/1/tasks?a=1&limit=100"]);
    expect(staging.keys().join()).not.toContain(TOKEN);
  });

  test("downloads a signed file with no credential, staged under the attachment's gid", async () => {
    const staging = memoryStaging();
    const { client, seen } = fakeAsana(() => new Response("conteúdo"));
    const bytes = await client(staging).download(FILE, "a-1");
    expect(new TextDecoder().decode(bytes)).toBe("conteúdo");
    expect(auth(seen[0] as Seen)).toBeUndefined();
    // NOTE: The signed URL changes on every listing; the same file is not fetched again.
    await client(staging).download(`${FILE}&other=1`, "a-1");
    expect(seen).toHaveLength(1);
  });

  test("refuses a download off Asana's hosts, over http, to an internal address, or past the size", async () => {
    const { client, seen } = fakeAsana(() => new Response("x".repeat(10)), {
      dns: { "internal.s3.amazonaws.com": ["10.0.0.5"] },
    });
    for (const url of [
      "https://evil.example/f",
      "http://asana-user-private-us-east-1.s3.amazonaws.com/f",
      "https://internal.s3.amazonaws.com/f",
    ])
      await expect(client().download(url, "a")).rejects.toBeInstanceOf(
        AsanaAddressError,
      );
    expect(seen).toHaveLength(0);
    await expect(
      client().download(FILE, "b", { maxBytes: 5 }),
    ).rejects.toBeInstanceOf(AsanaSizeError);
  });

  test("follows a download's redirect only within Asana's storage, checking each hop", async () => {
    const { client, seen } = fakeAsana((url) =>
      url.hostname === "asana-user-private-us-east-1.s3.amazonaws.com"
        ? new Response(null, {
            status: 302,
            headers: { Location: "https://evil.example/f" },
          })
        : new Response("x"),
    );
    await expect(client().download(FILE, "a")).rejects.toBeInstanceOf(
      AsanaAddressError,
    );
    expect(seen).toHaveLength(1);
  });
});
