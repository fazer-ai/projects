import { describe, expect, test } from "bun:test";
import { trelloBoard } from "@/../scripts/portability/trello-fixtures";
import {
  memoryStaging,
  TRELLO_WINDOW_MARGIN_MS,
  TRELLO_WINDOW_MAX,
  TRELLO_WINDOW_MS,
  TrelloClient,
  TrelloMethodError,
} from "@/shared/portability/trello/client";
import { parseTrelloWorkspace } from "@/shared/portability/trello/parse";
import {
  COMMENT_PAGE,
  readTrelloBoard,
  readTrelloWorkspace,
} from "@/shared/portability/trello/reader";

interface Seen {
  url: URL;
  init: RequestInit;
  at: number;
}

// NOTE: A fake Trello: answers from `route`, records every request and the fake clock's time.
function fakeTrello(
  route: (url: URL, n: number) => Response,
  options: { start?: number; dns?: Record<string, string[]> } = {},
) {
  let clock = options.start ?? 0;
  const dns: Record<string, string[]> = {
    "trello.com": ["104.192.142.1"],
    "api.trello.com": ["104.192.142.2"],
    "trello-attachments.s3.amazonaws.com": ["52.216.0.1"],
    ...options.dns,
  };
  const seen: Seen[] = [];
  const sleeps: number[] = [];
  const client = (staging = memoryStaging()) =>
    new TrelloClient({
      key: "chave-exemplo",
      token: "token-exemplo",
      staging,
      now: () => clock,
      resolve: async (host) => dns[host] ?? [],
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      fetch: async (input, init) => {
        const url = new URL(input);
        seen.push({ url, init, at: clock });
        return route(url, seen.length);
      },
    });
  return { client, seen, sleeps };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  Response.json(body, init);

describe("the Trello client", () => {
  test("refuses every method but GET before anything leaves the process", async () => {
    const { client, seen } = fakeTrello(() => json({}));
    const c = client();
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "post"]) {
      await expect(c.request(method, "/1/boards/x")).rejects.toBeInstanceOf(
        TrelloMethodError,
      );
    }
    expect(seen).toEqual([]);
    await c.request("get", "/1/boards/x");
    expect(seen.map((s) => s.init.method)).toEqual(["GET"]);
  });

  test("keeps the credential on the API's origin, whatever path it is given", async () => {
    const { client, seen } = fakeTrello(() => json({}));
    const c = client();
    for (const path of [
      "https://example.com/collect",
      "//example.com/collect",
      "http://api.trello.com/1/boards/x",
    ])
      await expect(c.get(path)).rejects.toThrow(/refusing/);
    expect(seen).toEqual([]);
  });

  test("stays under 100 requests per 10 seconds", async () => {
    const { client, seen } = fakeTrello(() => json({}));
    const c = client();
    for (let i = 0; i < TRELLO_WINDOW_MAX + 5; i++)
      await c.get(`/1/cards/${i}`);
    const times = seen.map((s) => s.at);
    expect(times.slice(0, TRELLO_WINDOW_MAX).every((t) => t === 0)).toBe(true);
    expect(times[TRELLO_WINDOW_MAX]).toBe(
      TRELLO_WINDOW_MS + TRELLO_WINDOW_MARGIN_MS,
    );
    // NOTE: Closed at both ends: no 10 seconds, edges included, hold more than 100.
    for (let i = TRELLO_WINDOW_MAX; i < times.length; i++) {
      const inWindow = times.filter(
        (t) => t >= (times[i] ?? 0) - TRELLO_WINDOW_MS && t <= (times[i] ?? 0),
      );
      expect(inWindow.length).toBeLessThanOrEqual(TRELLO_WINDOW_MAX);
    }
  });

  test("waits out a 429 by its Retry-After and tries again", async () => {
    const { client, seen, sleeps } = fakeTrello((_, n) =>
      n === 1
        ? new Response("", { status: 429, headers: { "Retry-After": "3" } })
        : json({ ok: true }),
    );
    expect(await client().get("/1/boards/x")).toEqual({ ok: true });
    expect(seen).toHaveLength(2);
    expect(sleeps).toContain(3000);
  });

  test("waits out a 429 whose Retry-After is an HTTP date, measured on the clock", async () => {
    const start = Date.parse("2026-11-07T10:00:00.000Z");
    const { client, seen, sleeps } = fakeTrello(
      (_, n) =>
        n === 1
          ? new Response("", {
              status: 429,
              headers: { "Retry-After": "Sat, 07 Nov 2026 10:01:00 GMT" },
            })
          : json({ ok: true }),
      { start },
    );
    expect(await client().get("/1/boards/x")).toEqual({ ok: true });
    expect(sleeps).toEqual([60_000]);
    expect(seen[1]?.at).toBe(start + 60_000);
  });

  test("stages every page, so a second read spends no request", async () => {
    const { client, seen } = fakeTrello(() => json({ id: "b" }));
    const staging = memoryStaging();
    await client(staging).get("/1/boards/b", { cards: "all" });
    await client(staging).get("/1/boards/b", { cards: "all" });
    expect(seen).toHaveLength(1);
    expect(staging.keys().some((k) => k.includes("token"))).toBe(false);
  });

  test("downloads an upload with the OAuth header, never in the query, and only from Trello", async () => {
    const { client, seen } = fakeTrello(() => new Response("conteúdo"));
    const c = client();
    const bytes = await c.download(
      "https://trello.com/1/cards/c/attachments/a/download/nota.txt",
    );
    expect(new TextDecoder().decode(bytes)).toBe("conteúdo");
    expect(seen[0]?.url.searchParams.has("token")).toBe(false);
    expect(
      (seen[0]?.init.headers as Record<string, string> | undefined)
        ?.Authorization,
    ).toBe(
      'OAuth oauth_consumer_key="chave-exemplo", oauth_token="token-exemplo"',
    );
    await expect(c.download("https://example.com/x")).rejects.toThrow(
      /refusing/,
    );
    expect(seen).toHaveLength(1);
  });
});

describe("a download's redirects", () => {
  const DOWNLOAD =
    "https://trello.com/1/cards/c/attachments/a/download/nota.txt";
  const redirect = (location: string) =>
    new Response(null, { status: 302, headers: { Location: location } });
  const authOf = (s: Seen | undefined) =>
    (s?.init.headers as Record<string, string> | undefined)?.Authorization;

  test("are followed by hand to the file's storage, without the credential", async () => {
    const { client, seen } = fakeTrello((url) =>
      url.hostname === "trello.com"
        ? redirect("https://trello-attachments.s3.amazonaws.com/x/nota.txt")
        : new Response("conteúdo"),
    );
    const bytes = await client().download(DOWNLOAD);
    expect(new TextDecoder().decode(bytes)).toBe("conteúdo");
    expect(seen.map((s) => s.init.redirect)).toEqual(["manual", "manual"]);
    expect(authOf(seen[0])).toBeDefined();
    expect(authOf(seen[1])).toBeUndefined();
  });

  test("are refused toward an internal address, a name that resolves to one in any spelling, a host off the list, or plain http", async () => {
    for (const location of [
      "https://169.254.169.254/latest/meta-data",
      "https://interno.s3.amazonaws.com/arquivo",
      "https://mapeado.s3.amazonaws.com/arquivo",
      "https://arquivos.exemplo.com/fora-da-lista",
      "https://[::1]/arquivo",
      "http://trello-attachments.s3.amazonaws.com/x",
    ]) {
      const { client, seen } = fakeTrello(
        (url) =>
          url.hostname === "trello.com"
            ? redirect(location)
            : new Response("não devia chegar"),
        {
          dns: {
            "169.254.169.254": ["169.254.169.254"],
            "interno.s3.amazonaws.com": ["10.0.0.5"],
            "mapeado.s3.amazonaws.com": ["::ffff:7f00:1"],
            "arquivos.exemplo.com": ["93.184.215.14"],
            "[::1]": ["::1"],
            "::1": ["::1"],
          },
        },
      );
      await expect(client().download(DOWNLOAD)).rejects.toThrow(/refusing/);
      expect(seen).toHaveLength(1);
    }
  });

  test("stop at the byte limit while the body is read", async () => {
    const big = new Uint8Array(5000);
    const { client } = fakeTrello(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (let i = 0; i < 5; i++)
                c.enqueue(big.subarray(i * 1000, (i + 1) * 1000));
              c.close();
            },
          }),
        ),
    );
    await expect(
      client().download(DOWNLOAD, { maxBytes: 4999 }),
    ).rejects.toThrow(/larger than 4999/);
    expect((await client().download(DOWNLOAD, { maxBytes: 5000 })).length).toBe(
      5000,
    );
    const { client: declaring, seen } = fakeTrello(
      () => new Response(big, { headers: { "Content-Length": "5000" } }),
    );
    await expect(
      declaring().download(DOWNLOAD, { maxBytes: 10 }),
    ).rejects.toThrow(/larger than 10/);
    expect(seen).toHaveLength(1);
  });

  test("a staged file is held to the limit of the call that asks for it", async () => {
    const { client, seen } = fakeTrello(() => new Response("cinco"));
    const staging = memoryStaging();
    expect(
      (await client(staging).download(DOWNLOAD, { maxBytes: 5 })).length,
    ).toBe(5);
    await expect(
      client(staging).download(DOWNLOAD, { maxBytes: 1 }),
    ).rejects.toThrow(/larger than 1/);
    expect(seen).toHaveLength(1);
  });

  test("an API call that redirects is an error, not a second request", async () => {
    const { client, seen } = fakeTrello(() => redirect("https://example.com/"));
    await expect(client().get("/1/boards/x")).rejects.toThrow(/302/);
    expect(seen).toHaveLength(1);
  });
});

describe("the API reader", () => {
  test("pages every comment backwards with before, past the file's 1000", async () => {
    const all = Array.from({ length: COMMENT_PAGE + 250 }, (_, i) => ({
      id: `c${String(COMMENT_PAGE + 250 - i).padStart(6, "0")}`,
      type: "commentCard",
      date: "2026-01-06T10:00:00.000Z",
      data: { text: `n${i}`, card: { id: "x" } },
    }));
    const { client, seen } = fakeTrello((url) => {
      if (!url.pathname.endsWith("/actions"))
        return json({ id: "b", name: "B" });
      const before = url.searchParams.get("before");
      const start = before ? all.findIndex((a) => a.id === before) + 1 : 0;
      return json(all.slice(start, start + COMMENT_PAGE));
    });
    const read = await readTrelloBoard(client(), "b");
    expect(read.comments).toHaveLength(all.length);
    const pages = seen.filter((s) => s.url.pathname.endsWith("/actions"));
    expect(pages).toHaveLength(2);
    expect(pages[1]?.url.searchParams.get("before")).toBe(
      all[COMMENT_PAGE - 1]?.id,
    );
    expect(seen.every((s) => s.init.method === "GET")).toBe(true);
  });

  test("asks for every label past the default 50, and every field of an attachment", async () => {
    const { client, seen } = fakeTrello((url) =>
      url.pathname.endsWith("/actions")
        ? json([])
        : json({ id: "b", name: "B" }),
    );
    await readTrelloBoard(client(), "b");
    const board = seen.find((s) => s.url.pathname === "/1/boards/b");
    expect(board?.url.searchParams.get("labels")).toBe("all");
    expect(board?.url.searchParams.get("labels_limit")).toBe("1000");
    expect(board?.url.searchParams.get("card_attachment_fields")).toBe("all");
  });
});

describe("a workspace through the API", () => {
  test("reads every open board, each a project under one named after the workspace", async () => {
    const boardA = { ...trelloBoard(), id: "b1", name: "Primeiro" };
    const base = trelloBoard();
    const listId = base.lists?.[0]?.id ?? "l";
    const boardB = {
      ...base,
      id: "b2",
      name: "Segundo",
      lists: [{ id: "lb2", name: "A fazer", closed: false, pos: 1 }],
      labels: [],
      members: [],
      checklists: [],
      actions: [],
      cards: [
        {
          id: "c-b2",
          name: "No outro quadro",
          idList: "lb2",
          shortLink: "slOutro1",
        },
      ],
    };
    const linking = boardA.cards?.find((c) => c.idList === listId);
    if (!linking) throw new Error("fixture");
    linking.attachments = [
      ...(linking.attachments ?? []),
      {
        id: "a-link",
        name: "Outro quadro",
        url: "https://trello.com/c/slOutro1/no-outro-quadro",
        isUpload: false,
      },
    ];
    const { client, seen } = fakeTrello((url) => {
      const path = url.pathname;
      if (path === "/1/organizations/w1")
        return json({ id: "w1", name: "time", displayName: "Time de exemplo" });
      if (path === "/1/organizations/w1/boards")
        return json([{ id: "b1" }, { id: "b2" }]);
      if (path.endsWith("/actions")) return json([]);
      if (path === "/1/boards/b1") return json(boardA);
      if (path === "/1/boards/b2") return json(boardB);
      return new Response("", { status: 404 });
    });
    const read = await readTrelloWorkspace(client(), "w1");
    expect(read.boards.map((b) => b.board.id)).toEqual(["b1", "b2"]);
    expect(
      seen
        .find((s) => s.url.pathname === "/1/organizations/w1/boards")
        ?.url.searchParams.get("filter"),
    ).toBe("open");
    const model = parseTrelloWorkspace(read, { zone: "America/Sao_Paulo" });
    expect(
      model.projects.map((p) => [p.sourceId, p.parentSourceId, p.title]),
    ).toEqual([
      ["workspace:w1", null, "Time de exemplo"],
      ["b1", "workspace:w1", "Primeiro"],
      ["b2", "workspace:w1", "Segundo"],
    ]);
    const ids = model.people.map((p) => p.sourceId);
    expect(new Set(ids).size).toBe(ids.length);
    const root = model.workflows.find((w) => w.sourceId === "workspace:w1");
    expect(root?.statuses.map((s) => s.category)).toEqual(["TODO", "DONE"]);
    expect(model.tasks.length).toBeGreaterThan(0);
    // NOTE: A card linking to a card of another board of the run is a RELATED link, not a URL.
    expect(model.links).toContainEqual({
      fromType: "task",
      fromSourceId: linking.id,
      toType: "task",
      toSourceId: "c-b2",
      kind: "RELATED",
    });
  });
});
