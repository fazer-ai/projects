import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { SignJWT } from "jose";
import config from "@/config";
import { until } from "@/tests/utils/poll";
import {
  mockFindUnique,
  mockOrganizationFindUnique,
  mockOrganizationMemberFindUnique,
  mockUser,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { realtimeController } = await import(
  "@/api/features/realtime/realtime.controller"
);
const { closeUserSockets, publishStatusesChange, setPublisher, socketUserIds } =
  await import("@/api/features/realtime/realtime.service");
const { backgroundSettled } = await import("@/api/lib/background");
const { LEGACY_COOKIE_NAME } = await import("@/api/lib/auth");

// NOTE: tests/happy-dom.ts captures Bun's native WebSocket and Response classes
// before happy-dom replaces them globally. Bun.serve needs the native
// Response (happy-dom's spec one is unrecognized by Bun's TCP layer);
// WebSocket tests need the Bun-only `{ headers }` constructor option that
// the spec WebSocket rejects. We restore `Response` to the native one only
// for the duration of this file.
const { BunWebSocket, BunResponse } = globalThis;
const happyResponse = globalThis.Response;

// NOTE: `Elysia.listen()` returns the Elysia instance whose runtime shape
// exposes the underlying `Bun.Server` via `.server`, but TS surfaces a wider
// type that doesn't include `server`. Cast at the boundary.
interface ListeningApp {
  server: {
    port: number;
    stop(force: boolean): void;
  };
}
let server: ListeningApp["server"] | null = null;
let baseUrl = "";

beforeAll(() => {
  (globalThis as { Response: typeof Response }).Response = BunResponse;
  const app = new Elysia().group("/api", (a) => a.use(realtimeController));
  const listening = app.listen(0) as unknown as ListeningApp;
  server = listening.server;
  if (!server?.port) throw new Error("Failed to start test server");
  baseUrl = `ws://localhost:${server.port}/api/realtime/echo`;
});

afterAll(() => {
  server?.stop(true);
  (globalThis as { Response: typeof Response }).Response = happyResponse;
});

function tryConnect(
  cookie?: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ opened: boolean; closeCode: number }> {
  return new Promise((resolve, reject) => {
    // NOTE: Bun extends WebSocket constructor with a `{ headers }` option.
    // Not part of the WHATWG WebSocket type, so we cast through `any`.
    const WS = BunWebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const headers: Record<string, string> = { ...extraHeaders };
    if (cookie) headers.Cookie = cookie;
    const ws = new WS(
      baseUrl,
      Object.keys(headers).length > 0 ? { headers } : undefined,
    );
    // Reject if neither handshake nor close ever fires — otherwise a
    // misbehaving server (or an upgrade that hangs at the TCP level)
    // would make the test hang until Bun's default test timeout, with no
    // hint as to which assertion was waiting.
    const timeout = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // ignore — connection might already be in a terminal state.
      }
      reject(new Error("WebSocket handshake/close timed out after 5s"));
    }, 5_000);
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      ws.close(1000, "test");
    });
    ws.addEventListener("close", (event) => {
      clearTimeout(timeout);
      resolve({ opened, closeCode: event.code });
    });
    ws.addEventListener("error", () => {
      // Resolution happens on close.
    });
  });
}

// NOTE: The handshake gate is what matters here: `requireAuth` must abort
// the upgrade for any request that arrives without a valid `auth_token`
// cookie. The full message round-trip (echo, ticks, validation close) is
// verified end-to-end during the `bun dev` smoke test described in the
// plan's verification section. The macro itself has full HTTP coverage in
// `auth.controller.test.ts` and `admin.controller.test.ts`.
describe("realtimeController WS auth gate", () => {
  test("rejects upgrade without an auth cookie", async () => {
    const result = await tryConnect();
    expect(result.opened).toBe(false);
    // NOTE: Pre-upgrade rejection (HTTP 401 from `requireAuth`) surfaces as
    // CloseEvent.code 1002 (Protocol Error) in Bun's WebSocket client,
    // because the handshake didn't receive a 101 Switching Protocols. The
    // custom 4xxx codes (4401, 4402) only apply once the upgrade has
    // succeeded. Browsers may surface this as 1006 instead.
    expect([1002, 1006]).toContain(result.closeCode);
  });

  test("rejects upgrade with an invalid cookie", async () => {
    const result = await tryConnect("auth_token=not-a-real-jwt");
    expect(result.opened).toBe(false);
    expect([1002, 1006]).toContain(result.closeCode);
  });
});

// NOTE: Codex r1 on #642 (fazer-ai/projects#632). A socket is authenticated at the upgrade and then
// trusted, so a password reset closes the ones the person has open: the open socket registers itself
// under its person, `closeUserSockets` reaches it with SESSION_EXPIRED (which the client reads as
// "sign in again"), and once closed it is no longer registered.
describe("a person's open sockets can be closed by the server", () => {
  test("closeUserSockets closes an authenticated socket with 4402, and then finds nothing", async () => {
    mockFindUnique.mockImplementation(() =>
      Promise.resolve({ ...mockUser, passwordHash: null }),
    );
    const token = await new SignJWT({ userId: mockUser.id.toString() })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(config.jwtSecret));
    const WS = BunWebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new WS(baseUrl, {
      headers: { Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
    });
    const closed = new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("no close within 5s")),
        5_000,
      );
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve(event.code);
      });
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("close", () =>
        reject(new Error("closed before open")),
      );
    });
    // NOTE: the client can see "open" before the server's open hook registered the socket.
    await until("the socket to be registered", () =>
      socketUserIds().includes(mockUser.id),
    );
    expect(closeUserSockets(mockUser.id)).toBe(1);
    expect(await closed).toBe(4402);
    expect(closeUserSockets(mockUser.id)).toBe(0);
  });

  // NOTE: Codex r3 on #642. A socket whose session was revoked between the upgrade and its
  // registration (a reset that swept before this socket was in the registry) is closed by the read
  // the open hook makes once it is registered.
  test("a socket whose session was revoked by the time it opened is closed with 4402", async () => {
    // NOTE: the upgrade reads the session twice (the `requireAuth` guard and the resolve); the
    // third read is the open hook's. Counted for a user of this test's own: the re-check of a socket
    // an earlier test opened can land late and read too, and counted with these it moved the
    // revocation onto the upgrade, which then answered no 101 (1002 on the client).
    const userId = 4242n;
    let reads = 0;
    mockFindUnique.mockImplementation((args?: unknown) => {
      const where = (args as { where?: { id?: bigint } } | undefined)?.where;
      if (where?.id !== userId) {
        return Promise.resolve({ ...mockUser, passwordHash: null });
      }
      reads += 1;
      return Promise.resolve(
        reads <= 2
          ? { ...mockUser, id: userId, passwordHash: null }
          : {
              ...mockUser,
              id: userId,
              passwordHash: "$2b$10$changedmeanwhile",
            },
      );
    });
    const token = await new SignJWT({ userId: userId.toString() })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(config.jwtSecret));
    const WS = BunWebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new WS(baseUrl, {
      headers: { Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
    });
    const code = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("no close within 5s")),
        5_000,
      );
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve(event.code);
      });
    });
    expect(code).toBe(4402);
    expect(reads).toBe(3);
  });

  // NOTE: Codex r9 on #642. When that read fails, nothing says the session survived a reset that
  // may have swept before the registration, so the socket is closed with a code the client retries
  // (1011), and the next upgrade reads the session again.
  test("a socket whose session re-check fails is closed with 1011, not kept", async () => {
    const userId = 4343n;
    let reads = 0;
    mockFindUnique.mockImplementation((args?: unknown) => {
      const where = (args as { where?: { id?: bigint } } | undefined)?.where;
      if (where?.id !== userId) {
        return Promise.resolve({ ...mockUser, passwordHash: null });
      }
      reads += 1;
      return reads <= 2
        ? Promise.resolve({ ...mockUser, id: userId, passwordHash: null })
        : Promise.reject(new Error("connection terminated"));
    });
    const token = await new SignJWT({ userId: userId.toString() })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(config.jwtSecret));
    const WS = BunWebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new WS(baseUrl, {
      headers: { Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
    });
    const code = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("no close within 5s")),
        5_000,
      );
      ws.addEventListener("close", (event) => {
        clearTimeout(timeout);
        resolve(event.code);
      });
    });
    expect(code).toBe(1011);
    expect(reads).toBe(3);
  });

  // NOTE: fazer-ai/projects#649 (Codex r2 on #771). A removal that swept the organization's sockets
  // between the upgrade and the registration is caught by the membership re-check, which closes with
  // the organization-lost code: the session stands, so the client must not read it as a lost one.
  test("a socket whose membership ended by the time it opened is closed with 4403, not 4401", async () => {
    const userId = 4444n;
    let memberships = 0;
    mockFindUnique.mockImplementation((args?: unknown) => {
      const where = (args as { where?: { id?: bigint } } | undefined)?.where;
      return Promise.resolve(
        where?.id === userId
          ? { ...mockUser, id: userId, passwordHash: null }
          : { ...mockUser, passwordHash: null },
      );
    });
    mockOrganizationMemberFindUnique.mockImplementation((args?: unknown) => {
      const key = (
        args as { where?: { orgId_userId?: { userId?: bigint } } } | undefined
      )?.where?.orgId_userId;
      if (key?.userId !== userId) return Promise.resolve({ role: "member" });
      memberships += 1;
      return Promise.resolve(memberships <= 1 ? { role: "member" } : null);
    });
    const token = await new SignJWT({ userId: userId.toString() })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(config.jwtSecret));
    const WS = BunWebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new WS(baseUrl, {
      headers: { Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
    });
    try {
      const code = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("no close within 5s")),
          5_000,
        );
        ws.addEventListener("close", (event) => {
          clearTimeout(timeout);
          resolve(event.code);
        });
      });
      expect(code).toBe(4403);
      expect(memberships).toBe(2);
    } finally {
      mockOrganizationMemberFindUnique.mockImplementation(() =>
        Promise.resolve({ role: "member" }),
      );
    }
  });
  // NOTE: fazer-ai/projects#887 (Codex r7 on #895). A suspension that commits between the upgrade's read
  // and the socket's registration is caught by the read after it, and the socket hears nothing of the
  // organization before it is closed with 4423.
  test("a socket whose organization was suspended by the time it opened hears nothing and is closed with 4423", async () => {
    let suspensionReads = 0;
    mockFindUnique.mockImplementation(() =>
      Promise.resolve({ ...mockUser, passwordHash: null }),
    );
    mockOrganizationFindUnique.mockImplementation((args?: unknown) => {
      const select = (args as { select?: Record<string, unknown> } | undefined)
        ?.select;
      if (!select?.suspendedAt) return Promise.resolve({ slug: "org" });
      suspensionReads += 1;
      return Promise.resolve({
        suspendedAt: suspensionReads <= 1 ? null : new Date(),
      });
    });
    const token = await new SignJWT({ userId: mockUser.id.toString() })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(config.jwtSecret));
    const WS = BunWebSocket as unknown as new (
      url: string,
      options?: { headers?: Record<string, string> },
    ) => WebSocket;
    const ws = new WS(baseUrl, {
      headers: { Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
    });
    const heard: string[] = [];
    ws.addEventListener("message", (event) => heard.push(String(event.data)));
    try {
      const code = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("no close within 5s")),
          5_000,
        );
        ws.addEventListener("close", (event) => {
          clearTimeout(timeout);
          resolve(event.code);
        });
      });
      expect(code).toBe(4423);
      expect(heard).toEqual([]);
      expect(suspensionReads).toBe(2);
    } finally {
      mockOrganizationFindUnique.mockImplementation(() =>
        Promise.resolve({ slug: "org" }),
      );
    }
  });
});

// NOTE: fazer-ai/projects#1400. The socket only delivers the app's own events: what a client sends has
// no effect, so nobody can reach another person, or an administrators' channel, through it.
describe("what a client sends through the socket", () => {
  test("reaches nobody, the sender included, and leaves the connection open", async () => {
    const senderId = 5501n;
    const listenerId = 5502n;
    mockFindUnique.mockImplementation((args?: unknown) => {
      const id = (args as { where?: { id?: bigint } } | undefined)?.where?.id;
      return Promise.resolve({
        ...mockUser,
        id: id ?? senderId,
        role: "ADMIN" as const,
        passwordHash: null,
      });
    });
    const connect = async (userId: bigint) => {
      const token = await new SignJWT({ userId: userId.toString() })
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("1h")
        .sign(new TextEncoder().encode(config.jwtSecret));
      const WS = BunWebSocket as unknown as new (
        url: string,
        options?: { headers?: Record<string, string> },
      ) => WebSocket & { ping(): void };
      const ws = new WS(baseUrl, {
        headers: { Cookie: `${LEGACY_COOKIE_NAME}=${token}` },
      });
      const heard: string[] = [];
      ws.addEventListener("message", (event) =>
        heard.push((JSON.parse(String(event.data)) as { type: string }).type),
      );
      return { ws, heard };
    };
    const bound = server as unknown as {
      publish(topic: string, data: string): void;
    };
    setPublisher((topic, data) => bound.publish(topic, data));
    const sender = await connect(senderId);
    const listener = await connect(listenerId);
    const live = (of: { heard: string[] }) =>
      of.heard.filter((type) => type === "statuses.changed").length;
    try {
      // NOTE: joined once an event of the app arrives, asked again until both hear one.
      await until("both sockets to hear the app's event", () => {
        publishStatusesChange(1n);
        return live(sender) > 0 && live(listener) > 0;
      });
      for (const type of [
        "ping",
        "ping-self",
        "join-admin",
        "admin-broadcast",
        "message",
      ])
        sender.ws.send(JSON.stringify({ type, payload: "oi" }));
      sender.ws.send("not json");
      // NOTE: the protocol's own ping, answered by the server after the frames before it were read.
      const read = new Promise<void>((resolve) =>
        sender.ws.addEventListener("pong" as "message", () => resolve(), {
          once: true,
        }),
      );
      sender.ws.ping();
      await read;
      await backgroundSettled();
      const before = [live(sender), live(listener)] as const;
      publishStatusesChange(1n);
      await until(
        "the event published after the messages",
        () => live(sender) > before[0] && live(listener) > before[1],
      );
      expect(new Set(sender.heard)).toEqual(new Set(["statuses.changed"]));
      expect(new Set(listener.heard)).toEqual(new Set(["statuses.changed"]));
      expect(sender.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      setPublisher(() => undefined);
      sender.ws.close(1000, "test");
      listener.ws.close(1000, "test");
    }
  });
});
