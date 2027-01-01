import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import packageInfo from "@/../package.json";

// NOTE: the SDK keeps process-wide state once started, so each case reports from a fresh process
// (the same reason tests/api/mail-config.test.ts boots one per case). The ingest it reports to is a
// real HTTP server in this process, so the SDK's own transport and envelope format are exercised.

const NativeResponse =
  (globalThis as { BunResponse?: typeof Response }).BunResponse ?? Response;

interface Received {
  projectPath: string;
  events: Record<string, unknown>[];
}

const received: Received[] = [];
let ingest: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  ingest = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const lines = (await req.text()).split("\n").filter(Boolean);
      const events: Record<string, unknown>[] = [];
      // NOTE: an envelope is a header line, then (item header, item payload) pairs.
      for (let i = 1; i + 1 < lines.length; i += 2) {
        const header = JSON.parse(lines[i] ?? "{}") as { type?: string };
        if (header.type === "event")
          events.push(JSON.parse(lines[i + 1] ?? "{}"));
      }
      received.push({ projectPath: url.pathname, events });
      return new NativeResponse("{}", { status: 200 });
    },
  });
});

afterAll(() => {
  ingest.stop(true);
});

const PROBE = "./tests/fixtures/error-reporting/report.probe.ts";

async function spawn(command: string[], env: Record<string, string>) {
  const proc = Bun.spawn(command, {
    env: {
      ...process.env,
      NODE_ENV: "production",
      JWT_SECRET: "x".repeat(32),
      ENCRYPTION_KEY: "y".repeat(32),
      LOG_LEVEL: "silent",
      MAIL_PROVIDER: "none",
      // NOTE: fazer-ai/projects#1032. With no mail the sign-up cannot verify by code, and production
      // takes no default: the probe says so on purpose.
      ACCOUNT_VERIFICATION: "admin",
      ATTACHMENTS_ENABLED: "false",
      SENTRY_DSN: "",
      SENTRY_ENVIRONMENT: "",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function run(env: Record<string, string>) {
  const { exitCode, stdout, stderr } = await spawn(["bun", PROBE], env);
  if (exitCode !== 0) throw new Error(`probe exited ${exitCode}: ${stderr}`);
  const out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as {
    on: boolean;
    answers: ({ status: number; body: string } | null)[];
  };
  return { ...out, log: stdout + stderr };
}

const unchangedAnswers = [
  { status: 404, body: JSON.stringify({ error: "Not Found" }) },
  { status: 503, body: JSON.stringify({ error: "db blip" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 401, body: JSON.stringify({ error: "Unauthorized" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  null,
];

describe("server error reporting", () => {
  test("each unexpected error is one event, repeats included, with release, environment and the route", async () => {
    received.length = 0;
    const out = await run({
      SENTRY_DSN: `http://pubkey@127.0.0.1:${ingest.port}/7`,
      SENTRY_ENVIRONMENT: "staging",
    });
    expect(out.on).toBe(true);
    expect(out.answers).toEqual(unchangedAnswers);

    const events = received.flatMap((r) => r.events);
    expect(events).toHaveLength(7);
    expect(received[0]?.projectPath).toBe("/api/7/envelope/");
    const event = events.find(
      (e) =>
        (
          e as { exception: { values: { value: string }[] } }
        ).exception.values.at(-1)?.value === "probe server boom",
    ) as {
      exception: {
        values: { value: string; stacktrace?: { frames: unknown[] } }[];
      };
      release: string;
      environment: string;
      tags: Record<string, string>;
      user: Record<string, unknown>;
    };
    expect(event.exception.values.at(-1)?.value).toBe("probe server boom");
    // NOTE: the Prisma error keeps its class and stack, and loses the query it quoted.
    type Value = {
      type?: string;
      value?: string;
      stacktrace?: { frames: unknown[] };
    };
    const prisma = events.find(
      (e) =>
        (e as { exception: { values: Value[] } }).exception.values.at(-1)
          ?.type === "PrismaClientValidationError",
    ) as { exception: { values: Value[] } } | undefined;
    expect(prisma).toBeDefined();
    expect(
      prisma?.exception.values.at(-1)?.stacktrace?.frames.length,
    ).toBeGreaterThan(0);
    expect(prisma?.exception.values.map((v) => v.value)).toEqual([
      "Prisma error P2009 (message withheld)",
    ]);
    expect(JSON.stringify(prisma)).not.toContain("leak-458@example.com");
    expect(
      event.exception.values.at(-1)?.stacktrace?.frames.length,
    ).toBeGreaterThan(0);
    expect(event.release).toBe(`${packageInfo.name}@${packageInfo.version}`);
    expect(event.environment).toBe("staging");
    expect(event.tags).toMatchObject({
      path: "/api/probe/:token",
      method: "POST",
    });
    expect(JSON.stringify(events)).not.toContain("TOKEN-458");
    expect(event.user).toEqual({ ip_address: null });
  });

  test("what a message quotes and the address requested stay out of the events, causes included", async () => {
    received.length = 0;
    await run({ SENTRY_DSN: `http://pubkey@127.0.0.1:${ingest.port}/7` });
    const events = received.flatMap((r) => r.events) as {
      exception: {
        values: {
          type: string;
          value: string;
          stacktrace?: { frames: unknown[] };
        }[];
      };
      tags: Record<string, string>;
    }[];
    expect(JSON.stringify(events)).not.toContain("private-");

    const quoting = events.find((e) => e.tags.method === "DELETE");
    expect(quoting?.tags.path).toBe("/api/invites/:token");
    expect(
      quoting?.exception.values.map((v) => `${v.type} ${v.value}`).sort(),
    ).toEqual([
      "Error import failed: (withheld)",
      "Error row refused: (withheld)",
      "SyntaxError (message withheld)",
    ]);
    const outer = quoting?.exception.values.find((v) =>
      v.value.startsWith("import"),
    );
    expect(outer?.stacktrace?.frames.length).toBeGreaterThan(0);

    const gate = events.find((e) => e.tags.method === "PATCH");
    expect(gate?.tags.path).toBe("unmatched");
    expect(gate?.exception.values[0]?.value).toBe("gate failed");

    // NOTE: a stack here would be the one of the copy, which says nothing of where it was thrown.
    const thrown = events.find((e) => e.tags.method === "PUT");
    expect(thrown?.exception.values).toHaveLength(1);
    expect(thrown?.exception.values[0]).toMatchObject({
      value: "a value was thrown (string)",
    });
    expect(thrown?.exception.values[0]?.stacktrace).toBeUndefined();
  });

  test("the log keeps the message and the calls of an unexpected error, and no calls of a 404", async () => {
    const { log } = await run({ LOG_LEVEL: "error" });
    expect(log).toContain("private-detail");
    expect(log).toMatch(/caused by: Error: row refused: private-row/);
    expect(log).toMatch(/probe server boom\\n +at [^\n]*report\.probe\.ts/);
    expect(log).toMatch(/Error: gate failed\\nError: before\\n +at /);
    expect(log).toContain("Error: nf");
    expect(log).not.toMatch(/Error: nf\\n +at /);
  });

  test.each([
    ["throw", "boot failed: private-detail", ["Error (message withheld)"]],
    ["reject", "boot failed: private-detail", ["Error (message withheld)"]],
    [
      "linked",
      "RangeError: row of private-person refused",
      [
        "AggregateError (message withheld)",
        "RangeError (message withheld)",
        "TypeError (message withheld)",
      ],
    ],
    [
      "prisma",
      "where email is private-email",
      ["PrismaClientKnownRequestError Prisma error P2002 (message withheld)"],
    ],
    ["401", "the account no longer exists", null],
    ["503", "Service temporarily unavailable", null],
  ])(
    "an error nothing caught (%s) is logged whole, reported with no message, and still ends the process",
    async (how, logged, reported) => {
      received.length = 0;
      const { exitCode, stdout } = await spawn(
        ["bun", "./tests/fixtures/error-reporting/crash.probe.ts", how],
        {
          SENTRY_DSN: `http://pubkey@127.0.0.1:${ingest.port}/7`,
          LOG_LEVEL: "error",
        },
      );
      expect(exitCode).toBe(1);
      expect(stdout).toContain(logged);
      expect(stdout.match(/the process is ending/g)).toHaveLength(1);
      expect(stdout).toMatch(/\\n +at /);
      const events = received.flatMap((r) => r.events) as {
        release: string;
        tags: Record<string, string>;
        exception: {
          values: {
            type: string;
            value: string;
            stacktrace?: { frames: unknown[] };
          }[];
        };
      }[];
      expect(events).toHaveLength(reported ? 1 : 0);
      expect(JSON.stringify(events)).not.toContain("private-");
      if (!reported) return;
      const [event] = events;
      expect(event?.tags).toEqual({ process: "crash" });
      expect(event?.release).toBe(`${packageInfo.name}@${packageInfo.version}`);
      const values = event?.exception.values ?? [];
      expect(values.map((v) => `${v.type} ${v.value}`).sort()).toEqual(
        reported,
      );
      for (const { stacktrace } of values)
        expect(stacktrace?.frames.length).toBeGreaterThan(0);
    },
  );

  test("a handler that answers 500 itself is identified by its request, and what the request left behind is not", async () => {
    received.length = 0;
    const { exitCode, stdout, stderr } = await spawn(
      ["bun", "./tests/fixtures/error-reporting/request.probe.ts"],
      { SENTRY_DSN: `http://pubkey@127.0.0.1:${ingest.port}/7` },
    );
    if (exitCode !== 0) throw new Error(stderr);
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")).toEqual([
      500, 500, 500, 500, 200, 200,
    ]);
    const events = received.flatMap((r) => r.events) as {
      tags?: Record<string, string>;
      exception: { values: { value: string }[] };
    }[];
    expect(JSON.stringify(events)).not.toContain("private-");
    expect(
      events
        .map(({ exception, tags }) => [exception.values[0]?.value, tags ?? {}])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ["early caught", { path: "unmatched", method: "PATCH" }],
      ["job failed", {}],
      ["later job failed", {}],
      ["left behind failed", {}],
      ["out of a request", {}],
      ["quick caught", { path: "/api/quick/:token", method: "POST" }],
      ["slow caught", { path: "/api/slow/:token", method: "GET" }],
      ["thrown", { path: "/api/thrown/:token", method: "PUT" }],
    ]);
  });

  test("under bun --hot every error nothing caught is logged once, and the process goes on", async () => {
    received.length = 0;
    const { exitCode, stdout } = await spawn(
      ["bun", "--hot", "./tests/fixtures/error-reporting/hot.probe.ts"],
      {
        SENTRY_DSN: `http://pubkey@127.0.0.1:${ingest.port}/7`,
        LOG_LEVEL: "error",
      },
    );
    expect(exitCode).toBe(0);
    expect(stdout.match(/Error: hot (?:reject|throw)/g)?.sort()).toEqual([
      "Error: hot reject",
      "Error: hot throw",
    ]);
    expect(received).toHaveLength(0);
  });

  test("the environment defaults to NODE_ENV", async () => {
    received.length = 0;
    await run({ SENTRY_DSN: `http://pubkey@127.0.0.1:${ingest.port}/7` });
    expect(received.flatMap((r) => r.events)[0]?.environment).toBe(
      "production",
    );
  });

  test("without a DSN reporting stays off and the answers are the same", async () => {
    received.length = 0;
    const out = await run({});
    expect(out.on).toBe(false);
    expect(out.answers).toEqual(unchangedAnswers);
    expect(received).toHaveLength(0);
  });

  test("an unreachable service changes no answer and does not kill the process", async () => {
    const out = await run({ SENTRY_DSN: "http://pubkey@127.0.0.1:9/1" });
    expect(out.on).toBe(true);
    expect(out.answers).toEqual(unchangedAnswers);
  });
});
