// NOTE: Boots the DEVELOPMENT server and probes the routing table the same way a browser would.
// docker-smoke covers only the production image, and dev has its own path for the document: the
// HTMLBundle goes straight onto Bun's routes table (see docs/routing.md), which
// is exactly what Elysia 1.4.30 broke while lint, type-check, the whole test suite and the
// production smoke stayed green (#226). Every SPA path answered `{}` as JSON. Runs in CI and as
// `bun dev:smoke` locally; exits non-zero naming each probe that came back wrong.
//
// NOTE: `SMOKE_ENV=production` (`bun smoke:prod`, after `bun run build`) boots the production
// server instead and adds the cache policy to each probe. That path is where #253 lived: deep
// routes served the shell with no cache-control, and a missing asset got the shell with the
// asset's cache policy, `immutable` for a hashed name, while every test ran in development.
// `SMOKE_URL` probes a server that is already running instead of booting one, which is how
// docker-smoke runs the same probes against the built image.
import { spawn } from "bun";

const MODE =
  process.env.SMOKE_ENV === "production" ? "production" : "development";

const PORT = Number(
  process.env.DEV_SMOKE_PORT ?? 3000 + Math.floor(Math.random() * 2000),
);
const BOOT_TIMEOUT_MS = 30_000;

interface Probe {
  method?: "GET" | "POST";
  path: string;
  status: number;
  contentType: RegExp;
  cacheControl?: string;
  body?: RegExp;
}

// NOTE: Each row is one thing the dev routing has to get right: the document for `/` and for a
// deep route (BrowserRouter refresh), a favicon and an /assets/ file as their real media types
// (the carve-outs derived from public/), and the API as JSON for a registered path, a missing
// path and the bare prefix (the /api carve-outs plus the GET 404 guards).
const DEV_PROBES: Probe[] = [
  { path: "/", status: 200, contentType: /^text\/html/ },
  { path: "/settings/profile", status: 200, contentType: /^text\/html/ },
  { path: "/favicon-dark.png", status: 200, contentType: /^image\/png/ },
  { path: "/assets/logo.png", status: 200, contentType: /^image\/png/ },
  { path: "/api/health", status: 200, contentType: /^application\/json/ },
  { path: "/api/nope", status: 404, contentType: /^application\/json/ },
  { path: "/api", status: 404, contentType: /^application\/json/ },
  {
    method: "POST",
    path: "/api/nope",
    status: 404,
    contentType: /^application\/json/,
  },
  // NOTE: /sw.js is not a file in public/, so it is not carved out of the dev document's `/*`;
  // the exact route Elysia registers wins over the wildcard on Bun's table (measured: removing
  // the route is what makes this probe fail, not a missing carve-out). A worker served as HTML
  // is refused by the browser. In dev it is always the passthrough worker (docs/pwa.md).
  {
    path: "/sw.js",
    status: 200,
    contentType: /^text\/javascript/,
    cacheControl: "no-cache",
    body: /caches\.delete/,
  },
  {
    path: "/manifest.webmanifest",
    status: 200,
    contentType: /^application\/manifest\+json/,
    cacheControl: "no-cache",
  },
  // NOTE: the syntax highlighter's worker, built from source in dev (fazer-ai/projects#304); served
  // as HTML, the browser would refuse to start it and every code block would stay plain.
  {
    path: "/highlight-worker.js",
    status: 200,
    contentType: /^text\/javascript/,
    cacheControl: "no-cache",
    body: /onmessage/,
  },
];

// NOTE: Bundle names change with every build, so the real ones are read from the document the
// server actually serves. The missing names are shaped like the real ones: a hashed bundle a
// deploy removed, and a plain file under /assets/, both of which used to come back as the shell.
async function productionProbes(baseUrl: string): Promise<Probe[]> {
  const html = await (await fetch(`${baseUrl}/`)).text();
  // NOTE: every hashed file is under /assets/build/ on the app's own origin (fazer-ai/projects#1163,
  // docs/cdn-r2-setup.md), which is what a CDN worker in front of the app serves from its bucket.
  const bundle = html.match(
    /src="(\/assets\/build\/index-[a-z0-9]+\.js)"/i,
  )?.[1];
  const stylesheet = html.match(
    /href="(\/assets\/build\/index-[a-z0-9]+\.css)"/i,
  )?.[1];
  if (!bundle || !stylesheet) {
    throw new Error(
      "could not find the hashed bundle and stylesheet under /assets/build/ in the served document",
    );
  }
  // NOTE: the highlighter's worker under the hashed name build.ts handed the bundle
  // (fazer-ai/projects#304).
  const highlightWorker = (
    await (await fetch(`${baseUrl}${bundle}`)).text()
  ).match(/\/assets\/build\/highlight-worker-[a-z0-9]+\.js/)?.[0];
  if (!highlightWorker) {
    throw new Error("could not find the highlighter's worker in the bundle");
  }
  // NOTE: the install icons as the built manifest names them, `?v=` included (docs/pwa.md).
  const manifest = (await (
    await fetch(`${baseUrl}/manifest.webmanifest`)
  ).json()) as { icons?: { src: string }[] };
  const icons = (manifest.icons ?? []).map((icon) => icon.src);
  if (!icons.length || icons.some((src) => !/\?v=[0-9a-f]{8}$/.test(src))) {
    throw new Error(
      `the served manifest's icons are not versioned by content: ${icons.join(", ")}`,
    );
  }
  const immutable = "public, max-age=31536000, immutable";
  const missing = {
    status: 404,
    contentType: /^text\/plain/,
    cacheControl: "no-store",
  };
  return [
    {
      path: "/",
      status: 200,
      contentType: /^text\/html/,
      cacheControl: "no-cache",
      // NOTE: pinned to a fixed name on the app origin by build.ts (docs/pwa.md).
      body: /<link rel="manifest" href="\/manifest\.webmanifest"/,
    },
    {
      path: "/settings/profile",
      status: 200,
      contentType: /^text\/html/,
      cacheControl: "no-cache",
    },
    // NOTE: a person's page under a handle that ends like a file is a deep route, not a missing
    // bundle (fazer-ai/projects#248).
    {
      path: "/pessoas/ana.js",
      status: 200,
      contentType: /^text\/html/,
      cacheControl: "no-cache",
    },
    {
      path: bundle,
      status: 200,
      contentType: /javascript/,
      cacheControl: immutable,
    },
    {
      path: highlightWorker,
      status: 200,
      contentType: /javascript/,
      cacheControl: immutable,
      body: /onmessage/,
    },
    { path: "/highlight-worker.js", ...missing },
    {
      path: stylesheet,
      status: 200,
      contentType: /^text\/css/,
      cacheControl: immutable,
    },
    {
      path: "/assets/logo.png",
      status: 200,
      contentType: /^image\/png/,
      cacheControl: "public, max-age=86400",
    },
    // NOTE: copied verbatim from public/assets, so it can change under the same name; its
    // `-variable` suffix is shaped like a build hash and once got it cached as immutable.
    {
      path: "/assets/fonts/inter-variable.woff2",
      status: 200,
      contentType: /font\/woff2/,
      cacheControl: "public, max-age=86400",
    },
    // NOTE: the built worker, not the passthrough one, unless PWA_SERVICE_WORKER=false.
    {
      path: "/sw.js",
      status: 200,
      contentType: /^text\/javascript/,
      cacheControl: "no-cache",
      body:
        process.env.PWA_SERVICE_WORKER === "false"
          ? /caches\.delete/
          : /precache/,
    },
    {
      path: "/manifest.webmanifest",
      status: 200,
      contentType: /^application\/manifest\+json/,
      cacheControl: "no-cache",
    },
    ...icons.map((path) => ({
      path,
      status: 200,
      contentType: /^image\/png/,
    })),
    { path: "/assets/build/index-deadbeef1234.js", ...missing },
    { path: "/assets/does-not-exist.png", ...missing },
    { path: "/api/health", status: 200, contentType: /^application\/json/ },
    { path: "/api/nope", status: 404, contentType: /^application\/json/ },
  ];
}

// NOTE: fazer-ai/projects#1027. Production takes a bucket or ATTACHMENTS_ENABLED=false, and refuses both
// together: with no bucket in the environment the smoke says it runs without attachments.
const hasBucket = ["ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"]
  .map((name) => process.env[`ATTACHMENTS_S3_${name}`]?.trim())
  .some(Boolean);

async function bootServer(): Promise<{
  baseUrl: string;
  stop: () => Promise<void>;
}> {
  const server = spawn({
    cmd: ["bun", "src/index.ts"],
    env: {
      // NOTE: placeholders only, so the production boot does not warn about the defaults. The
      // probes never reach anything these protect.
      JWT_SECRET: "smoke-jwt-secret-not-a-real-secret",
      ENCRYPTION_KEY: "smoke-encryption-key-not-a-real-key",
      ...process.env,
      // NOTE: fazer-ai/projects#1032. Production takes no default for it, and the probes sign nobody up.
      // After the spread: a `.env` copied from `.env.example` carries it empty, which production refuses.
      ACCOUNT_VERIFICATION: process.env.ACCOUNT_VERIFICATION?.trim() || "admin",
      ...(!hasBucket && { ATTACHMENTS_ENABLED: "false" }),
      NODE_ENV: MODE,
      PORT: String(PORT),
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  // NOTE: The entrypoint walks to the next port on EADDRINUSE, so the bound port is read back from
  // its own log line rather than assumed. Everything the server prints is kept, because "exited
  // with code 1 before binding a port" on its own says nothing: the first derived project to run
  // this hit exactly that on a missing Prisma client, and the cause was only in the child's output.
  let serverOutput = "";
  const boundPort = await new Promise<number>((resolve, reject) => {
    const fail = (reason: string) => {
      const tail = serverOutput.trim().split("\n").slice(-20).join("\n");
      reject(
        new Error(
          `${reason}${tail ? `\n--- server output (last lines) ---\n${tail}` : ""}`,
        ),
      );
    };
    const timer = setTimeout(
      () => fail(`server did not report a port within ${BOOT_TIMEOUT_MS}ms`),
      BOOT_TIMEOUT_MS,
    );
    const scan = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) {
        serverOutput += new TextDecoder().decode(chunk);
        const match = serverOutput.match(/running on http:\/\/[^:\s]+:(\d+)/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      }
    };
    void scan(server.stdout);
    void scan(server.stderr);
    void server.exited.then((code) => {
      clearTimeout(timer);
      fail(`server exited with code ${code} before binding a port`);
    });
  }).catch((error: unknown) => {
    server.kill();
    throw error;
  });
  return {
    baseUrl: `http://localhost:${boundPort}`,
    stop: async () => {
      server.kill();
      await server.exited;
    },
  };
}

const target = process.env.SMOKE_URL
  ? { baseUrl: process.env.SMOKE_URL.replace(/\/$/, ""), stop: async () => {} }
  : await bootServer();

const failures: string[] = [];
let PROBES: Probe[] = [];
try {
  PROBES =
    MODE === "production" ? await productionProbes(target.baseUrl) : DEV_PROBES;
  for (const probe of PROBES) {
    const method = probe.method ?? "GET";
    const res = await fetch(`${target.baseUrl}${probe.path}`, {
      method,
    });
    const contentType = res.headers.get("content-type") ?? "";
    const cacheControl = res.headers.get("cache-control") ?? "(none)";
    const bodyOk =
      probe.body === undefined || probe.body.test(await res.text());
    const ok =
      res.status === probe.status &&
      probe.contentType.test(contentType) &&
      (probe.cacheControl === undefined ||
        probe.cacheControl === cacheControl) &&
      bodyOk;
    const got = `${res.status} ${contentType || "(no content-type)"}${probe.cacheControl === undefined ? "" : ` cache-control: ${cacheControl}`}${bodyOk ? "" : ` body not matching ${probe.body}`}`;
    console.log(`${ok ? "ok  " : "FAIL"} ${method} ${probe.path} → ${got}`);
    if (!ok) {
      const cache =
        probe.cacheControl === undefined
          ? ""
          : ` cache-control: ${probe.cacheControl}`;
      failures.push(
        `${method} ${probe.path}: expected ${probe.status} ${probe.contentType}${cache}, got ${got}`,
      );
    }
  }
} finally {
  await target.stop();
}

if (failures.length > 0) {
  console.error(`\n${MODE} smoke failed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(
  `\n${MODE} smoke passed (${PROBES.length} probes on ${target.baseUrl})`,
);
