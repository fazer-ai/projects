import { describe, expect, test } from "bun:test";
import {
  CLICKUP_WINDOW_MARGIN_MS,
  CLICKUP_WINDOW_MAX,
  CLICKUP_WINDOW_MS,
  ClickUpAddressError,
  ClickUpHttpError,
  ClickUpMethodError,
  ClickUpSizeError,
} from "@/shared/portability/clickup/client";
import { memoryStaging } from "@/shared/portability/http";
import { auth, fakeClickUp, type Seen, TOKEN } from "./fake";

describe("the ClickUp client", () => {
  test("refuses any method but GET before anything leaves the process", async () => {
    const { client, seen } = fakeClickUp(() => Response.json({}));
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "post"])
      await expect(client().request(method, "/v2/team")).rejects.toBeInstanceOf(
        ClickUpMethodError,
      );
    expect(seen).toHaveLength(0);
  });

  test("sends GET with the token in the Authorization header, under the API's path", async () => {
    const { client, seen } = fakeClickUp(() => Response.json({ teams: [] }));
    expect(await client().get("/v2/team")).toEqual({ teams: [] });
    expect(seen[0]?.url.toString()).toBe("https://api.clickup.com/api/v2/team");
    expect(seen[0]?.init.method).toBe("GET");
    expect(auth(seen[0] as Seen)).toBe(TOKEN);
    expect(seen[0]?.url.search).not.toContain(TOKEN);
  });

  test("never carries the token to another origin through the path", async () => {
    const { client, seen } = fakeClickUp(() => Response.json({}));
    await client().get("//evil.example/v2/x");
    await client().get("https://evil.example/v2/y");
    expect(seen.every((s) => s.url.origin === "https://api.clickup.com")).toBe(
      true,
    );
  });

  test("an API call is not followed through a redirect", async () => {
    const { client, seen } = fakeClickUp(
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/" },
        }),
    );
    await expect(client().get("/v2/team")).rejects.toBeInstanceOf(
      ClickUpHttpError,
    );
    expect(seen).toHaveLength(1);
  });

  test("keeps 100 requests in any minute: the 101st waits for the oldest to leave the window", async () => {
    const { client, seen } = fakeClickUp((url) =>
      Response.json({ path: url.pathname }),
    );
    const c = client();
    for (let i = 0; i <= CLICKUP_WINDOW_MAX; i++) await c.get(`/v2/task/t${i}`);
    expect(seen).toHaveLength(CLICKUP_WINDOW_MAX + 1);
    const times = seen.map((s) => s.at);
    expect(times[CLICKUP_WINDOW_MAX - 1]).toBe(0);
    expect(times[CLICKUP_WINDOW_MAX]).toBe(
      CLICKUP_WINDOW_MS + CLICKUP_WINDOW_MARGIN_MS,
    );
    for (let i = CLICKUP_WINDOW_MAX; i < times.length; i++) {
      const window = times.filter(
        (t) => t > (times[i] ?? 0) - CLICKUP_WINDOW_MS && t <= (times[i] ?? 0),
      );
      expect(window.length).toBeLessThanOrEqual(CLICKUP_WINDOW_MAX);
    }
  });

  test("a 429 waits its Retry-After, then ClickUp's X-RateLimit-Reset, then a whole window", async () => {
    let n = 0;
    const { client, sleeps } = fakeClickUp(() => {
      n++;
      if (n === 1)
        return new Response("", {
          status: 429,
          headers: { "Retry-After": "7" },
        });
      if (n === 2)
        return new Response("", {
          status: 429,
          headers: { "X-RateLimit-Reset": "90" },
        });
      if (n === 3) return new Response("", { status: 429 });
      return Response.json({ ok: true });
    });
    expect(await client().get("/v2/team")).toEqual({ ok: true });
    expect(sleeps).toEqual([7000, 90_000 - 7000, CLICKUP_WINDOW_MS]);
  });

  test("gives up on a 429 that never ends, and answers an error status as an error", async () => {
    const { client, seen } = fakeClickUp(
      () => new Response("", { status: 429 }),
    );
    await expect(client().get("/v2/team")).rejects.toBeInstanceOf(
      ClickUpHttpError,
    );
    expect(seen.length).toBe(6);
    const denied = fakeClickUp(() => new Response("", { status: 401 }));
    await expect(denied.client().get("/v2/team")).rejects.toMatchObject({
      status: 401,
    });
  });

  test("stages every page by path and query, never the token, and a retried read spends nothing", async () => {
    const staging = memoryStaging();
    const { client, seen } = fakeClickUp(() => Response.json({ tasks: [] }));
    await client(staging).get("/v2/list/1/task", {
      page: "0",
      subtasks: "true",
    });
    await client(staging).get("/v2/list/1/task", {
      subtasks: "true",
      page: "0",
    });
    expect(seen).toHaveLength(1);
    expect(staging.keys()).toEqual([
      "/api/v2/list/1/task?page=0&subtasks=true",
    ]);
    expect(staging.keys().join()).not.toContain(TOKEN);
  });

  test("two downloads whose queries differ only in escaping are two staged files", async () => {
    const staging = memoryStaging();
    const { client, seen } = fakeClickUp((url) => new Response(url.search));
    const a = await client(staging).download(
      "https://t9001.p.clickup-attachments.com/t9001/a-1/f?x=a%26y%3Db",
    );
    const b = await client(staging).download(
      "https://t9001.p.clickup-attachments.com/t9001/a-1/f?x=a&y=b",
    );
    expect(seen).toHaveLength(2);
    expect(new TextDecoder().decode(a)).not.toBe(new TextDecoder().decode(b));
  });

  test("downloads a file with the token from ClickUp's storage, and follows its redirect without it", async () => {
    const { client, seen } = fakeClickUp((url) =>
      url.hostname.endsWith("clickup-attachments.com")
        ? new Response(null, {
            status: 302,
            headers: { Location: "https://bucket.s3.amazonaws.com/f" },
          })
        : new Response("conteúdo"),
    );
    const bytes = await client().download(
      "https://t9001.p.clickup-attachments.com/t9001/a-1/notas.txt",
    );
    expect(new TextDecoder().decode(bytes)).toBe("conteúdo");
    expect(auth(seen[0] as Seen)).toBe(TOKEN);
    expect(auth(seen[1] as Seen)).toBeUndefined();
  });

  test("refuses a download off ClickUp's hosts, over http, or to an internal address", async () => {
    const { client, seen } = fakeClickUp(() => new Response("x"), {
      dns: { "files.clickup.com": ["10.0.0.5"] },
    });
    await expect(
      client().download("https://evil.example/f"),
    ).rejects.toBeInstanceOf(ClickUpAddressError);
    await expect(
      client().download("http://t9001.p.clickup-attachments.com/f"),
    ).rejects.toBeInstanceOf(ClickUpAddressError);
    await expect(
      client().download("https://files.clickup.com/f"),
    ).rejects.toBeInstanceOf(ClickUpAddressError);
    expect(seen).toHaveLength(0);
  });

  test("a redirect of a download to a host that is not ClickUp's storage is refused", async () => {
    const { client, seen } = fakeClickUp(
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/f" },
        }),
    );
    await expect(
      client().download("https://t9001.p.clickup-attachments.com/f"),
    ).rejects.toBeInstanceOf(ClickUpAddressError);
    expect(seen).toHaveLength(1);
  });

  test("a file over the limit is cut while it is read", async () => {
    const { client } = fakeClickUp(() => new Response("0123456789"));
    await expect(
      client().download("https://t9001.p.clickup-attachments.com/f", {
        maxBytes: 4,
      }),
    ).rejects.toBeInstanceOf(ClickUpSizeError);
  });
});
