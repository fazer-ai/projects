import { expect, test } from "bun:test";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration } from "@/tests/utils/integration-db";
import { describeWithBucket, uploadFile } from "./helpers/attachments";
import { rpc } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createProject, createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#258. tests/api/middlewares/no-store.test.ts sweeps the registered routes
// with no session, so it sees refusals; this one is signed in, so the answers are a handler's own
// values, the MCP transport's `Response` and an idempotent replay, each of which leaves through a
// different path and has to carry `no-store` all the same.

const app = (await import("@/app")).default;

// NOTE: Every GET the app registers under /api, signed in, each path parameter filled from a fixture
// the test creates, so the answer is the handler's own value: a person's tasks, a task, an
// attachment's bytes. A parameter the fixture cannot fill fails the test with the route's name, so a
// route added later is read signed in or noticed, never skipped. Routes, not the spec: the MCP
// transport and the OAuth routes are not in the spec.
const reads = app.routes
  .filter((route) => route.method === "GET" && /^\/api\//.test(route.path))
  .map((route) => route.path);

// NOTE: what a GET needs besides its path to reach its handler.
const QUERY: Record<string, (fixture: Fixture) => string> = {
  "/api/v1/views/reviews": () => "?waitingOn=me",
  "/api/mcp/oauth/authorize": (fixture) => `?${fixture.authorize}`,
  // NOTE: fazer-ai/projects#944. The operator's account lookup, of the signed-in person themselves.
  "/api/admin/deletions/accounts": (fixture) => `?q=${fixture.handle}`,
};

// NOTE: the only refusals the sweep accepts, each with why. Any other 4xx or 5xx fails: a refusal
// leaves before the handler runs, so it would hide a header the handler sets on its own answer.
const REFUSED: Record<string, { status: number; why: string }> = {
  "/api/*": { status: 404, why: "the catch-all for an unknown /api path" },
  "/api/mcp": {
    status: 405,
    why: "the stateless MCP transport refuses GET; POST /api/mcp is read below",
  },
  "/api/v1/imports/:id/undo": {
    status: 409,
    why: "the fixture's run is in review, which has nothing to undo: the refusal still answers no-store",
  },
  // NOTE: fazer-ai/projects#654. The tracker read asks the tracker for its repository, and the sweep
  // points the destination at an address nothing answers: the handler runs and its 502 is no-store.
  "/api/admin/bug-report-destinations/:id/tracker": {
    status: 502,
    why: "no tracker answers in the sweep; the handler's own refusal still answers no-store",
  },
};

interface Fixture {
  handle: string;
  agent: string;
  project: string;
  task: string;
  comment: string;
  attachment: string;
  media: string;
  view: string;
  consent: string;
  authorize: string;
  photo: string;
  icon: string;
  workflow: string;
  invite: string;
  export: string;
  import: string;
  organization: string;
  bugReport: string;
  bugReportImage: string;
  webhookDestination: string;
  trackerDestination: string;
  webhook: string;
  forge: string;
}

// NOTE: a route whose parameter needs a different row than its segment's: the viewer previews only
// PDFs and media (a text file is a 422 there), and the text route reads only text.
const FILL_ROUTE: Record<string, keyof Fixture> = {
  "/api/v1/attachments/:id/preview": "media",
  // NOTE: fazer-ai/projects#654. The secret is a webhook's, the tracker read a tracker's.
  "/api/admin/bug-report-destinations/:id/secret": "webhookDestination",
  "/api/admin/bug-report-destinations/:id/tracker": "trackerDestination",
};

// NOTE: the value for each parameter, keyed by the segment it follows.
const FILL: Record<string, keyof Fixture> = {
  "people/:handle": "handle",
  "agents/:id": "agent",
  "projects/:id": "project",
  "tasks/:id": "task",
  "comments/:id": "comment",
  "attachments/:id": "attachment",
  "saved-views/:id": "view",
  "consent/:req": "consent",
  // NOTE: fazer-ai/projects#1235. A forge key; none is configured here, so both routes answer with
  // their redirect, which is no-store too.
  "forges/:forge": "forge",
  "photos/:id": "photo",
  "icon/:iconId": "icon",
  "workflows/:id": "workflow",
  "invites/:token": "invite",
  "exports/:id": "export",
  "imports/:id": "import",
  "organizations/:slug": "organization",
  "bug-reports/:id": "bugReport",
  "webhooks/:id": "webhook",
  "attachments/:attachmentId": "bugReportImage",
};

// NOTE: the GETs that keep their own short private cache, each with why. A photo id never names other
// bytes, so its redirect (or its bytes, with no bucket) may be kept for a few minutes (#208); the value
// is checked by shape, since the redirect's max-age follows its link's expiry.
const OWN_POLICY: Record<string, { shape: RegExp; label: string }> = {
  "/api/v1/photos/:id": {
    shape: /^private, max-age=\d+$/,
    label: "private, max-age=<seconds>",
  },
};

function filled(
  route: string,
  fixture: Fixture,
): { url: string } | { unfilled: string } {
  let unfilled: string | null = null;
  const path = route
    .replace(/([^/]+)\/(:[^/]+)/g, (whole, segment: string, param: string) => {
      const key = FILL_ROUTE[route] ?? FILL[`${segment}/${param}`];
      if (!key) {
        unfilled = param;
        return whole;
      }
      return `${segment}/${encodeURIComponent(fixture[key])}`;
    })
    .replace(/\*$/, "nope");
  if (unfilled) return { unfilled: `GET ${route} (${unfilled})` };
  return { url: `${path}${QUERY[route]?.(fixture) ?? ""}` };
}

async function signedIn() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
    role: "ADMIN",
  });
  return { gabriel, cookie: await sessionCookieFor(gabriel) };
}

async function fixtureFor(cookie: string): Promise<Fixture> {
  const headers = withCookie(cookie);
  const me = await okJson<{ organization: { slug: string } }>(
    await api("/api/auth/me", { headers }),
  );
  const project = await createProject(headers, { title: "Guardar não" });
  const task = await createTask(headers, {
    title: "guardar não",
    projectId: project.id,
    dueAt: "2026-10-12",
  });
  await okJson(
    await json(
      `/api/v1/tasks/${task.id}/recurrence`,
      "PUT",
      { spec: "weekly" },
      headers,
    ),
  );
  const comment = await okJson<{ id: string }>(
    await json(
      `/api/v1/tasks/${task.id}/comments`,
      "POST",
      { body: "oi" },
      headers,
    ),
    201,
  );
  const attachment = await uploadFile(headers, task.id, {
    fileName: "nota.txt",
    contentType: "text/plain",
    bytes: "guardar não",
  });
  const media = await uploadFile(headers, task.id, {
    fileName: "voz.mp3",
    contentType: "audio/mpeg",
    bytes: new Uint8Array([1, 2, 3]),
  });
  const view = await okJson<{ id: string }>(
    await json(
      "/api/v1/saved-views",
      "POST",
      { name: "Abertas", filter: { field: "done", op: "eq", value: false } },
      headers,
    ),
    201,
  );
  const agents = await okJson<{ data: { id: string; isDefault: boolean }[] }>(
    await api("/api/v1/agents", { headers }),
  );
  const agent = agents.data.find((item) => item.isDefault)?.id ?? "";
  const client = await okJson<{ client_id: string }>(
    await json("/api/mcp/oauth/register", "POST", {
      client_name: "Test",
      redirect_uris: [REDIRECT],
    }),
    201,
  );
  const authorize = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    state: "st",
  }).toString();
  const location =
    (
      await api(`/api/mcp/oauth/authorize?${authorize}`, { headers })
    ).headers.get("location") ?? "";
  const consent =
    new URL(location, "http://localhost").searchParams.get("req") ?? "";
  const square = await new Bun.Image(
    await Bun.file("public/assets/logo.png").bytes(),
  )
    .resize(64, 64, { fit: "fill" })
    .png()
    .bytes();
  const uploaded = await okJson<{ avatarUrl: string }>(
    await api("/api/v1/me/photo", {
      method: "PUT",
      headers: { ...headers, "content-type": "image/png" },
      body: new Uint8Array(square),
    }),
  );
  const photo = uploaded.avatarUrl.split("/").pop() ?? "";
  const withIcon = await okJson<{ icon: { kind: string; url?: string } }>(
    await api(`/api/v1/projects/${project.id}/icon`, {
      method: "PUT",
      headers: { ...headers, "content-type": "image/png" },
      body: new Uint8Array(square),
    }),
  );
  const icon = withIcon.icon.url?.split("/").pop() ?? "";
  const workflows = await okJson<{ data: { id: string }[] }>(
    await api("/api/v1/workflows", { headers }),
  );
  // NOTE: fazer-ai/projects#650. An invite's page reads it by its token, which only its message carries.
  clearMailOutbox();
  await okJson(
    await json(
      "/api/v1/organization/invites",
      "POST",
      { email: "convidada@example.com", role: "member" },
      headers,
    ),
    201,
  );
  const invite =
    mailOutbox.at(-1)?.text.match(/\/convite\/([A-Za-z0-9_-]{43})/)?.[1] ?? "";
  // NOTE: fazer-ai/projects#677. A READY export, so its read and its download reach their handlers.
  const asked = await okJson<{ id: string }>(
    await json("/api/v1/exports", "POST", { scope: "personal" }, headers),
    202,
  );
  const { registerAppJobs } = await import("@/api/jobs");
  const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
  registerAppJobs();
  for (let i = 0; i < 40; i++) {
    const view = await okJson<{ status: string }>(
      await api(`/api/v1/exports/${asked.id}`, { headers }),
    );
    if (view.status === "READY") break;
    await runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });
  }
  // NOTE: fazer-ai/projects#969. A run imported from that export, so its read reaches its handler.
  const imported = await okJson<{ id: string }>(
    await json(
      "/api/v1/imports",
      "POST",
      { source: "projects", input: { exportId: asked.id } },
      headers,
    ),
    201,
  );
  // NOTE: fazer-ai/projects#654. A report with an image, so the reporter's and the operator's reads
  // and both image routes reach their handlers, and a webhook and a tracker destination for the
  // secret and the tracker read.
  const PNG_1PX =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAAABJRU5ErkJggg==";
  const filed = await okJson<{
    report: { id: string; attachments: { id: string }[] };
  }>(
    await json(
      "/api/v1/bug-reports",
      "POST",
      {
        description: "guardar não",
        attachments: [
          {
            filename: "tela.png",
            contentType: "image/png",
            data: `data:image/png;base64,${PNG_1PX}`,
          },
        ],
      },
      headers,
    ),
    201,
  );
  const webhook = await okJson<{ destination: { id: string } }>(
    await json(
      "/api/admin/bug-report-destinations",
      "POST",
      { kind: "webhook", name: "Ops", url: "https://hooks.example.com/in" },
      headers,
    ),
    201,
  );
  const tracker = await okJson<{ destination: { id: string } }>(
    await json(
      "/api/admin/bug-report-destinations",
      "POST",
      {
        kind: "tracker",
        name: "Tracker",
        provider: "forgejo",
        apiUrl: "http://127.0.0.1:9/api/v1",
        repo: "acme/app",
        token: "tracker-token",
      },
      headers,
    ),
    201,
  );
  const allowed = config.webhookAllowedHosts;
  config.webhookAllowedHosts = [{ host: "127.0.0.1", port: "9" }];
  const outgoing = await okJson<{ id: string }>(
    await json(
      "/api/v1/webhooks",
      "POST",
      { url: "http://127.0.0.1:9/in", events: ["task.created"] },
      headers,
    ),
    201,
  ).finally(() => {
    config.webhookAllowedHosts = allowed;
  });
  return {
    handle: "gabriel",
    agent,
    project: project.id,
    task: task.id,
    comment: comment.id,
    attachment: attachment.id,
    media: media.id,
    view: view.id,
    consent,
    authorize,
    photo,
    icon,
    workflow: workflows.data[0]?.id ?? "",
    invite,
    export: asked.id,
    import: imported.id,
    organization: me.organization.slug,
    bugReport: filed.report.id,
    bugReportImage: filed.report.attachments[0]?.id ?? "",
    webhookDestination: webhook.destination.id,
    trackerDestination: tracker.destination.id,
    webhook: outgoing.id,
    forge: "github",
  };
}

const REDIRECT = "http://127.0.0.1:7777/callback";

test("a GET parameter the fixture cannot fill is named, with its route", () => {
  const fixture = {
    handle: "gabriel",
    agent: "1",
    project: "2",
    task: "3",
    comment: "9",
    attachment: "4",
    media: "5",
    view: "6",
    consent: "r q",
    authorize: "client_id=c",
    photo: "7",
    icon: "8",
    workflow: "10",
    invite: "11",
    export: "12",
    import: "13",
    organization: "time-azul",
    bugReport: "14",
    bugReportImage: "15",
    webhookDestination: "16",
    trackerDestination: "17",
    webhook: "18",
    forge: "github",
  };
  expect(
    [
      "/api/v1/tasks/:id/comments",
      "/api/v1/people/:handle/tasks",
      "/api/v1/attachments/:id/preview",
      "/api/mcp/oauth/consent/:req",
      "/api/mcp/oauth/authorize",
      "/api/*",
      "/api/v1/widgets/:id",
      "/api/v1/tasks/:id/widgets/:widgetId",
    ].map((route) => filled(route, fixture)),
  ).toEqual([
    { url: "/api/v1/tasks/3/comments" },
    { url: "/api/v1/people/gabriel/tasks" },
    { url: "/api/v1/attachments/5/preview" },
    { url: "/api/mcp/oauth/consent/r%20q" },
    { url: "/api/mcp/oauth/authorize?client_id=c" },
    { url: "/api/nope" },
    { unfilled: "GET /api/v1/widgets/:id (:id)" },
    { unfilled: "GET /api/v1/tasks/:id/widgets/:widgetId (:widgetId)" },
  ]);
});

describeWithBucket("Cache-Control under /api, signed in, every GET", () => {
  describeIntegration("REST, MCP and OAuth", () => {
    test("every GET the app registers answers no-store at its handler", async () => {
      expect(reads.length).toBeGreaterThan(60);
      // NOTE: fazer-ai/projects#654. Off, the bug-report routes answer 404 before their handlers.
      const bugReportsBefore = config.bugReports.enabled;
      (config.bugReports as { enabled: boolean }).enabled = true;
      try {
        const { cookie } = await signedIn();
        const fixture = await fixtureFor(cookie);
        expect(Object.values(fixture).filter((value) => !value)).toEqual([]);
        const unfilled: string[] = [];
        const answers: string[] = [];
        const expected: string[] = [];
        for (const route of reads) {
          const target = filled(route, fixture);
          if ("unfilled" in target) {
            unfilled.push(target.unfilled);
            continue;
          }
          const res = await api(target.url, { headers: withCookie(cookie) });
          const reached = res.status < 400 ? "handled" : `${res.status}`;
          const own = OWN_POLICY[route];
          const header = res.headers.get("cache-control") ?? "";
          answers.push(
            `GET ${route} ${reached} ${own?.shape.test(header) ? own.label : header}`,
          );
          const refused = REFUSED[route];
          expected.push(
            `GET ${route} ${refused ? refused.status : "handled"} ${own ? own.label : "no-store"}`,
          );
        }
        expect(unfilled).toEqual([]);
        expect(answers).toEqual(expected);
      } finally {
        (config.bugReports as { enabled: boolean }).enabled = bugReportsBefore;
      }
    });
  });
});

describeIntegration("Cache-Control under /api, signed in", () => {
  test("a created task, the MCP transport and a replayed key creation answer no-store", async () => {
    const { cookie } = await signedIn();
    const created = await json(
      "/api/v1/tasks",
      "POST",
      { title: "guardar não" },
      withCookie(cookie),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");

    const key = await createKeyByCookie(cookie, {
      name: "claude",
      scopes: ["read"],
    });
    const listed = await api("/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        Authorization: `Bearer ${key.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toBe("no-store");
    expect((await rpc(key.token, "tools/list")).status).toBe(200);

    const agents = (await (
      await api("/api/v1/agents", { headers: withCookie(cookie) })
    ).json()) as { data: { id: string; isDefault: boolean }[] };
    const agentId = agents.data.find((agent) => agent.isDefault)?.id;
    const mint = () =>
      json(
        `/api/v1/agents/${agentId}/api-keys`,
        "POST",
        { name: "replay", scopes: ["read"] },
        withCookie(cookie, { "Idempotency-Key": "no-store-replay" }),
      );
    expect((await mint()).status).toBe(201);
    const replayed = await mint();
    expect(replayed.headers.get("idempotent-replayed")).toBe("true");
    expect(replayed.headers.get("cache-control")).toBe("no-store");
  });
});
