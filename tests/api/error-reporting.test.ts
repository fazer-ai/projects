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

async function run(env: Record<string, string>) {
  const proc = Bun.spawn(["bun", PROBE], {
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
  if (exitCode !== 0) throw new Error(`probe exited ${exitCode}: ${stderr}`);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as {
    on: boolean;
    answers: ({ status: number; body: string } | null)[];
  };
}

const unchangedAnswers = [
  { status: 404, body: JSON.stringify({ error: "Not Found" }) },
  { status: 503, body: JSON.stringify({ error: "db blip" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
  { status: 500, body: JSON.stringify({ error: "Something went wrong" }) },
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
    expect(events).toHaveLength(3);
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
    type Value = { type?: string; stacktrace?: { frames: unknown[] } };
    const prisma = events.find(
      (e) =>
        (e as { exception: { values: Value[] } }).exception.values.at(-1)
          ?.type === "PrismaClientValidationError",
    ) as { exception: { values: Value[] } } | undefined;
    expect(prisma).toBeDefined();
    expect(
      prisma?.exception.values.at(-1)?.stacktrace?.frames.length,
    ).toBeGreaterThan(0);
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
