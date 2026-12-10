import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateVAPIDKeys } from "web-push";
import {
  PUSH_REQUEST_TIMEOUT_MS,
  PUSH_TTL_SECONDS,
  type PushSendOptions,
  pushTransport,
} from "@/api/features/notifications/push/push.service";

// NOTE: fazer-ai/projects#1115. The real transport, with the real web-push, against a push service
// listening on this machine: every other push test swaps `pushTransport.send`, so a web-push upgrade
// that changes how the module loads or what it sends (4.0.0 dropped the default export and broke the
// server at import) passed all of them. The push service speaks TLS because web-push always does, with
// a certificate made for this run and trusted through the request's own agent.

interface Received {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

const received: Received[] = [];
let status = 201;
let server: Server;
let port: number;
let agent: Agent;
let certDir: string;

beforeAll(async () => {
  certDir = mkdtempSync(join(tmpdir(), "push-transport-"));
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  const made = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost",
    "-keyout",
    keyPath,
    "-out",
    certPath,
  ]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  const cert = await Bun.file(certPath).text();
  // NOTE: node's server, not `Bun.serve`: the unit suite swaps the global `Response` for the DOM's.
  server = createServer(
    { key: await Bun.file(keyPath).text(), cert },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received.push({
          method: request.method ?? "",
          path: request.url ?? "",
          headers: request.headers,
          body: Buffer.concat(chunks),
        });
        // NOTE: a push service that accepted the push and never answers.
        if (request.url?.startsWith("/stall")) return;
        response.writeHead(status).end();
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  agent = new Agent({ ca: cert });
});

afterAll(() => {
  server?.close();
  agent?.destroy();
  rmSync(certDir, { recursive: true, force: true });
});

// NOTE: a browser's subscription keys: a P-256 public key and a 16-byte auth secret, as a browser
// hands them out, which web-push encrypts the payload to.
const browserKeys = {
  p256dh: generateVAPIDKeys().publicKey,
  auth: Buffer.from("0123456789abcdef").toString("base64url"),
};
const vapid = generateVAPIDKeys();

function options(
  urgency: "normal" | "high",
  timeout = PUSH_REQUEST_TIMEOUT_MS,
): PushSendOptions {
  // NOTE: the agent is an option web-push reads and the server never passes: it only lets this run
  // trust the certificate it made.
  return {
    TTL: PUSH_TTL_SECONDS,
    timeout,
    urgency,
    vapidDetails: {
      subject: "mailto:ops@example.test",
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
    },
    agent,
  } as PushSendOptions;
}

const endpoint = () => `https://localhost:${port}/sub/browser-1?v=2`;

describe("pushTransport.send", () => {
  test("posts the encrypted payload, signed with the VAPID key, with the TTL and urgency asked", async () => {
    received.length = 0;
    status = 201;
    const payload = JSON.stringify({ title: "Ana mentioned you" });
    const answer = await pushTransport.send(
      { endpoint: endpoint(), keys: browserKeys },
      payload,
      options("high"),
    );
    expect(answer.statusCode).toBe(201);
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/sub/browser-1?v=2");
    expect(request?.headers.ttl).toBe(String(PUSH_TTL_SECONDS));
    expect(request?.headers.urgency).toBe("high");
    expect(request?.headers["content-encoding"]).toBe("aes128gcm");
    expect(request?.headers.authorization).toStartWith("vapid t=");
    expect(request?.headers.authorization).toEndWith(`, k=${vapid.publicKey}`);
    // NOTE: the body is the ciphertext, never the payload in clear.
    expect(request?.body.byteLength).toBeGreaterThan(payload.length);
    expect(request?.body.includes(payload)).toBe(false);
  });

  test("a push service's 410 comes back as an error carrying the status, which removes the subscription", async () => {
    received.length = 0;
    status = 410;
    const sending = pushTransport.send(
      { endpoint: endpoint(), keys: browserKeys },
      "{}",
      options("normal"),
    );
    await expect(sending).rejects.toMatchObject({ statusCode: 410 });
    expect(received[0]?.headers.urgency).toBe("normal");
  });

  test("a push service that never answers fails at the request's timeout instead of holding the job", async () => {
    const sending = pushTransport.send(
      {
        endpoint: `https://localhost:${port}/stall/browser-2`,
        keys: browserKeys,
      },
      "{}",
      options("normal", 200),
    );
    // NOTE: a transport that drops the timeout would wait forever: past two seconds the push service
    // hangs up, which fails this test with another error instead of hanging the run.
    const hangUp = setTimeout(() => server.closeAllConnections(), 2_000);
    await expect(sending).rejects.toThrow("Socket timeout");
    clearTimeout(hangUp);
  });
});
