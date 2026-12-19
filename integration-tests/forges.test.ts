import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import {
  clearForgeFileCache,
  completeConnection,
  readForgeFile,
} from "@/api/features/forges/forges.service";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { type FakeForge, startFakeForge } from "./helpers/forges";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). A link to a file on a configured forge is read
// with the account of whoever opens it, at that time, and nothing of it is stored or reaches an
// agent.

let github: FakeForge;
let forgejo: FakeForge;
const original = config.forges;
const HOUR = 3_600_000;

beforeAll(() => {
  github = startFakeForge("github");
  forgejo = startFakeForge("forgejo");
});

afterAll(() => {
  github.stop();
  forgejo.stop();
});

let counter = 0;
async function person() {
  counter++;
  const human = await createHuman({
    email: `forge${counter}-${Date.now()}@example.com`,
    handle: `forge${counter}${Date.now() % 100000}`,
  });
  const cookie = await sessionCookieFor({ ...human, role: "USER" });
  return { human, cookie };
}

// NOTE: the connect route hands back the forge's authorization address; the state in it is what the
// callback is called with, as the forge would.
async function connect(
  forge: FakeForge,
  who: { cookie: string },
  login: string,
) {
  const start = await api(
    `/api/forges/${encodeURIComponent(forge.app.key)}/connect?returnTo=%2Ft%2F12`,
    { headers: withCookie(who.cookie) },
  );
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("location") ?? "");
  expect(authorize.origin).toBe(forge.origin);
  const state = authorize.searchParams.get("state") ?? "";
  const back = await api(
    `/api/forges/${encodeURIComponent(forge.app.key)}/callback?code=${forge.issueCode(login)}&state=${encodeURIComponent(state)}`,
    { headers: withCookie(who.cookie) },
  );
  expect(back.status).toBe(302);
  return back.headers.get("location");
}

const readAs = (cookie: string, url: string) =>
  api(`/api/forges/file?url=${encodeURIComponent(url)}`, {
    headers: withCookie(cookie),
  });

describeIntegration("forge file links", () => {
  let realFetch: typeof fetch;
  let realAbortSignal: typeof AbortSignal;

  // NOTE: Bun's own fetch and AbortSignal, as in production, swapped per test like the bug reports'
  // webhooks (tests/happy-dom.ts): happy-dom's fetch runs CORS and keeps an HTTP cache, and Bun's
  // fetch refuses happy-dom's AbortSignal, so a global another file left behind failed the
  // exchange in the whole suite only.
  beforeEach(() => {
    realFetch = globalThis.fetch;
    realAbortSignal = globalThis.AbortSignal;
    globalThis.fetch = globalThis.BunFetch as typeof fetch;
    globalThis.AbortSignal = globalThis.BunAbortSignal as typeof AbortSignal;
    config.forges = { apps: [github.app, forgejo.app], maxBytes: 1000 };
    clearForgeFileCache();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.AbortSignal = realAbortSignal;
    config.forges = original;
  });

  test("a connected person reads a GitHub file and a Forgejo file with their own account, and the content is stored nowhere", async () => {
    const ana = await person();
    github.putFile(
      "equipe",
      "video",
      "main",
      "docs/roteiro.md",
      "# GH-1235-CORPO",
      ["ana-gh"],
    );
    forgejo.putFile(
      "equipe",
      "video",
      "main",
      "docs/cena.md",
      "FJ-1235-CORPO",
      ["ana-fj"],
    );
    expect(await connect(github, ana, "ana-gh")).toBe("/t/12?forge=connected");
    await connect(forgejo, ana, "ana-fj");

    const gh = await (
      await readAs(
        ana.cookie,
        `${github.origin}/equipe/video/blob/main/docs/roteiro.md`,
      )
    ).json();
    expect(gh).toMatchObject({
      status: "ok",
      markdown: true,
      path: "docs/roteiro.md",
      ref: "main",
      content: "# GH-1235-CORPO",
    });
    const fj = await (
      await readAs(
        ana.cookie,
        `${forgejo.origin}/equipe/video/src/branch/main/docs/cena.md`,
      )
    ).json();
    expect(fj).toMatchObject({
      status: "ok",
      markdown: true,
      content: "FJ-1235-CORPO",
    });

    const rows = await prisma.forgeConnection.findMany({
      where: { userId: ana.human.id },
    });
    expect(rows.map((r) => r.accountLogin).sort()).toEqual([
      "ana-fj",
      "ana-gh",
    ]);
    const stored = rows
      .map((r) => `${r.credentials} ${r.accountLogin}`)
      .join(" ");
    for (const token of [...github.issuedTokens, ...forgejo.issuedTokens]) {
      expect(stored).not.toContain(token);
    }
    expect(stored).not.toContain("CORPO");
  });

  test("a branch with a slash in its name is found, and a second read revalidates by ETag", async () => {
    const ana = await person();
    github.putFile("equipe", "video", "feature/x", "a.txt", "SLASH", ["ana2"]);
    await connect(github, ana, "ana2");
    const url = `${github.origin}/equipe/video/blob/feature/x/a.txt`;
    expect(await (await readAs(ana.cookie, url)).json()).toMatchObject({
      status: "ok",
      ref: "feature/x",
      path: "a.txt",
      markdown: false,
    });
    const before = github.notModified;
    expect(await (await readAs(ana.cookie, url)).json()).toMatchObject({
      status: "ok",
      content: "SLASH",
    });
    expect(github.notModified).toBe(before + 1);
  });

  test("a file another person may read is not shown to one whose account cannot, even right after it was read", async () => {
    const ana = await person();
    const bia = await person();
    forgejo.putFile("equipe", "video", "main", "priv.txt", "PRIVADO-403", [
      "ana3",
    ]);
    await connect(forgejo, ana, "ana3");
    await connect(forgejo, bia, "bia3");
    const url = `${forgejo.origin}/equipe/video/src/branch/main/priv.txt`;
    expect(await (await readAs(ana.cookie, url)).json()).toMatchObject({
      status: "ok",
    });
    const answer = await (await readAs(bia.cookie, url)).json();
    expect(answer.status).toBe("noAccess");
    expect(JSON.stringify(answer)).not.toContain("PRIVADO");
  });

  test("without a connection the answer asks to connect, also for a public file", async () => {
    const carla = await person();
    github.putFile("equipe", "publico", "main", "intro.md", "PUBLICO");
    const answer = await (
      await readAs(
        carla.cookie,
        `${github.origin}/equipe/publico/blob/main/intro.md`,
      )
    ).json();
    expect(answer).toEqual({
      status: "notConnected",
      forge: "github",
      label: "GitHub",
      webUrl: `${github.origin}/equipe/publico/blob/main/intro.md`,
    });
  });

  test("a revoked token turns the connection into a reconnect, which stays after a reload", async () => {
    const ana = await person();
    github.putFile("equipe", "video", "main", "r.txt", "REVOGADO", ["ana4"]);
    await connect(github, ana, "ana4");
    const url = `${github.origin}/equipe/video/blob/main/r.txt`;
    github.revokeAll("ana4");
    expect((await (await readAs(ana.cookie, url)).json()).status).toBe(
      "reconnect",
    );
    clearForgeFileCache();
    expect((await (await readAs(ana.cookie, url)).json()).status).toBe(
      "reconnect",
    );
    const list = await (
      await api("/api/forges", { headers: withCookie(ana.cookie) })
    ).json();
    expect(
      list.forges.find((f: { forge: string }) => f.forge === "github"),
    ).toMatchObject({ connected: true, needsReconnect: true });
  });

  test("an expired Forgejo token is refreshed on read, and a refused refresh asks to reconnect", async () => {
    const ana = await person();
    forgejo.putFile("equipe", "video", "main", "x.txt", "RENOVADO", ["ana5"]);
    forgejo.putFile("equipe", "video", "main", "y.txt", "RENOVADO-2", ["ana5"]);
    await connect(forgejo, ana, "ana5");
    const later = Date.now() + 2 * HOUR;
    forgejo.expireAccessTokens();
    const x = await readForgeFile(
      ana.human.id,
      `${forgejo.origin}/equipe/video/src/branch/main/x.txt`,
      { now: later },
    );
    expect(x).toMatchObject({ status: "ok", content: "RENOVADO" });
    const y = await readForgeFile(
      ana.human.id,
      `${forgejo.origin}/equipe/video/src/branch/main/y.txt`,
      { now: later },
    );
    expect(y).toMatchObject({ status: "ok", content: "RENOVADO-2" });
    const row = await prisma.forgeConnection.findFirstOrThrow({
      where: { userId: ana.human.id },
    });
    for (const token of forgejo.issuedTokens)
      expect(row.credentials).not.toContain(token);

    forgejo.expireAccessTokens();
    forgejo.refuseRefresh(true);
    try {
      const muchLater = later + 2 * HOUR;
      clearForgeFileCache();
      expect(
        (
          await readForgeFile(
            ana.human.id,
            `${forgejo.origin}/equipe/video/src/branch/main/x.txt`,
            { now: muchLater },
          )
        ).status,
      ).toBe("reconnect");
      expect(
        (
          await readForgeFile(
            ana.human.id,
            `${forgejo.origin}/equipe/video/src/branch/main/x.txt`,
            { now: muchLater },
          )
        ).status,
      ).toBe("reconnect");
    } finally {
      forgejo.refuseRefresh(false);
    }
  });

  test("two cards that read together with an expired Forgejo token both show their file, and the connection stays valid", async () => {
    const ana = await person();
    forgejo.putFile("equipe", "video", "main", "a.txt", "PRIMEIRO", ["ana6"]);
    forgejo.putFile("equipe", "video", "main", "b.txt", "SEGUNDO", ["ana6"]);
    await connect(forgejo, ana, "ana6");
    const later = Date.now() + 2 * HOUR;
    forgejo.expireAccessTokens();
    clearForgeFileCache();
    const [a, b] = await Promise.all([
      readForgeFile(
        ana.human.id,
        `${forgejo.origin}/equipe/video/src/branch/main/a.txt`,
        { now: later },
      ),
      readForgeFile(
        ana.human.id,
        `${forgejo.origin}/equipe/video/src/branch/main/b.txt`,
        { now: later },
      ),
    ]);
    expect(a).toMatchObject({ status: "ok", content: "PRIMEIRO" });
    expect(b).toMatchObject({ status: "ok", content: "SEGUNDO" });
    const row = await prisma.forgeConnection.findFirstOrThrow({
      where: { userId: ana.human.id },
    });
    expect(row.invalidAt).toBeNull();
  });

  test("a binary file and one over the limit show only the link", async () => {
    const ana = await person();
    github.putFile(
      "equipe",
      "video",
      "main",
      "capa.png",
      new Uint8Array([137, 80, 78, 71, 0, 1, 2]),
      ["ana6"],
    );
    github.putFile(
      "equipe",
      "video",
      "main",
      "longo.txt",
      `INICIO-LONGO${"x".repeat(2000)}`,
      ["ana6"],
    );
    await connect(github, ana, "ana6");
    expect(
      (
        await (
          await readAs(
            ana.cookie,
            `${github.origin}/equipe/video/blob/main/capa.png`,
          )
        ).json()
      ).status,
    ).toBe("binary");
    const long = await (
      await readAs(
        ana.cookie,
        `${github.origin}/equipe/video/blob/main/longo.txt`,
      )
    ).json();
    expect(long.status).toBe("tooLarge");
    expect(JSON.stringify(long)).not.toContain("INICIO");
  });

  test("an agent's key never reads a file, and nobody without a session does", async () => {
    const ana = await person();
    github.putFile("equipe", "video", "main", "ag.txt", "GH-AGENTE", ["ana7"]);
    await connect(github, ana, "ana7");
    const { token } = await createKeyByCookie(ana.cookie, {
      name: "k",
      scopes: ["read"],
    });
    const url = `${github.origin}/equipe/video/blob/main/ag.txt`;
    const byKey = await api(`/api/forges/file?url=${encodeURIComponent(url)}`, {
      headers: withBearer(token),
    });
    expect(byKey.status).toBe(403);
    expect(await byKey.text()).not.toContain("GH-AGENTE");
    expect(
      (await api(`/api/forges/file?url=${encodeURIComponent(url)}`)).status,
    ).toBe(401);
    expect(
      (await api("/api/forges", { headers: withBearer(token) })).status,
    ).toBe(403);
  });

  test("a connection started under an invite's unproven password, or by an account erased since, is not saved", async () => {
    const ana = await person();
    await prisma.user.update({
      where: { id: ana.human.id },
      data: { passwordUnproven: true },
    });
    const start = await api(`/api/forges/github/connect`, {
      headers: withCookie(ana.cookie),
    });
    const state =
      new URL(start.headers.get("location") ?? "").searchParams.get("state") ??
      "";
    // NOTE: the mailbox owner proves the address while the holder is on the forge's screen.
    await prisma.user.update({
      where: { id: ana.human.id },
      data: { passwordUnproven: false },
    });
    await expect(
      completeConnection(
        github.app,
        ana.human.id,
        github.issueCode("quem-tinha-o-link"),
        state,
      ),
    ).rejects.toThrow();
    const bia = await person();
    const second = await api(`/api/forges/github/connect`, {
      headers: withCookie(bia.cookie),
    });
    const biaState =
      new URL(second.headers.get("location") ?? "").searchParams.get("state") ??
      "";
    await prisma.user.update({
      where: { id: bia.human.id },
      data: { deactivatedAt: new Date() },
    });
    await expect(
      completeConnection(
        github.app,
        bia.human.id,
        github.issueCode("bia-gh"),
        biaState,
      ),
    ).rejects.toThrow();
    expect(
      await prisma.forgeConnection.count({
        where: { userId: { in: [ana.human.id, bia.human.id] } },
      }),
    ).toBe(0);
  });

  test("a callback whose state was minted for another person connects nothing", async () => {
    const ana = await person();
    const bia = await person();
    const start = await api(`/api/forges/github/connect`, {
      headers: withCookie(ana.cookie),
    });
    const state =
      new URL(start.headers.get("location") ?? "").searchParams.get("state") ??
      "";
    const back = await api(
      `/api/forges/github/callback?code=${github.issueCode("intruso")}&state=${encodeURIComponent(state)}`,
      { headers: withCookie(bia.cookie) },
    );
    expect(back.headers.get("location")).toBe(
      "/settings/profile?forge=badState",
    );
    expect(
      await prisma.forgeConnection.count({
        where: { userId: { in: [ana.human.id, bia.human.id] } },
      }),
    ).toBe(0);
    await expect(
      completeConnection(github.app, bia.human.id, "x", "not-a-state"),
    ).rejects.toThrow();
  });

  test("the callback sent to the forge has one slash after a PUBLIC_URL that ends in one", async () => {
    const ana = await person();
    const publicUrl = config.publicUrl;
    config.publicUrl = "https://projects.example.com/";
    try {
      const start = await api(`/api/forges/github/connect`, {
        headers: withCookie(ana.cookie),
      });
      expect(
        new URL(start.headers.get("location") ?? "").searchParams.get(
          "redirect_uri",
        ),
      ).toBe("https://projects.example.com/api/forges/github/callback");
    } finally {
      config.publicUrl = publicUrl;
    }
  });

  test("a callback that fails returns to the page it started from, organization included", async () => {
    const ana = await person();
    const start = await api(
      `/api/forges/github/connect?returnTo=${encodeURIComponent("/acme/t/12#comment-7")}`,
      { headers: withCookie(ana.cookie) },
    );
    const state =
      new URL(start.headers.get("location") ?? "").searchParams.get("state") ??
      "";
    const declined = await api(
      `/api/forges/github/callback?state=${encodeURIComponent(state)}`,
      { headers: withCookie(ana.cookie) },
    );
    expect(declined.headers.get("location")).toBe(
      "/acme/t/12?forge=declined#comment-7",
    );
    const refused = await api(
      `/api/forges/github/callback?code=not-a-code&state=${encodeURIComponent(state)}`,
      { headers: withCookie(ana.cookie) },
    );
    expect(refused.headers.get("location")).toBe(
      "/acme/t/12?forge=exchangeFailed#comment-7",
    );
  });

  test("disconnecting forgets the token, and the next read asks to connect again", async () => {
    const ana = await person();
    github.putFile("equipe", "video", "main", "d.txt", "DESCONECTA", ["ana8"]);
    await connect(github, ana, "ana8");
    const url = `${github.origin}/equipe/video/blob/main/d.txt`;
    expect((await (await readAs(ana.cookie, url)).json()).status).toBe("ok");
    const removed = await api("/api/forges/github", {
      method: "DELETE",
      headers: withCookie(ana.cookie),
    });
    expect(removed.status).toBe(200);
    expect((await (await readAs(ana.cookie, url)).json()).status).toBe(
      "notConnected",
    );
  });

  test("/auth/me names the configured forges and never their secrets", async () => {
    const res = await api("/api/auth/me");
    const body = await res.text();
    expect(JSON.parse(body).forges).toEqual({
      github: { origin: github.origin },
      forgejo: [
        {
          key: forgejo.app.key,
          origin: forgejo.origin,
          label: forgejo.app.label,
        },
      ],
    });
    expect(body).not.toContain("gh-secret");
    expect(body).not.toContain("fj-secret");
  });
});
