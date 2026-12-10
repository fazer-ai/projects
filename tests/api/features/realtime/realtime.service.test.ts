import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  type AdminBroadcast,
  broadcastAdminMessage,
  broadcastChatMessage,
  type ChatMessage,
  currentUserCount,
  detachUser,
  presenceSnapshot,
  publishProjectChange,
  publishStatusesChange,
  publishTaskChange,
  sendToUser,
  setPublisher,
  TOPICS,
  tryAttachUser,
} from "@/api/features/realtime/realtime.service";
import { enterLiveOrigin } from "@/api/lib/live-origin";
import { realtimeConfig } from "@/api/lib/realtime";

const ORG = 1n;

interface PublishCall {
  topic: string;
  data: string;
}

function newRecorder() {
  const calls: PublishCall[] = [];
  const fn = mock((topic: string, data: string) => {
    calls.push({ topic, data });
  });
  return { fn, calls };
}

describe("realtime.service", () => {
  let recorder: ReturnType<typeof newRecorder>;

  beforeEach(() => {
    recorder = newRecorder();
    setPublisher(recorder.fn);
  });

  afterEach(() => {
    // Reset publisher so cross-test side effects can't leak through it.
    setPublisher(() => undefined);
  });

  describe("connection tracking", () => {
    afterEach(() => {
      // Drain any leftover connections so tests stay independent.
      for (let id = 1; id <= 10; id++) {
        for (let i = 0; i < realtimeConfig.maxConnectionsPerUser; i++) {
          detachUser(ORG, BigInt(id));
        }
      }
    });

    test("currentUserCount counts distinct users, not sockets", () => {
      // Same user with multiple connections counts as one — the metric is
      // "people online", not "tabs open".
      tryAttachUser(ORG, BigInt(1));
      tryAttachUser(ORG, BigInt(1));
      tryAttachUser(ORG, BigInt(2));
      expect(currentUserCount()).toBe(2);
    });

    test("detachUser is a no-op for unknown ids", () => {
      tryAttachUser(ORG, BigInt(1));
      detachUser(ORG, BigInt(999));
      expect(currentUserCount()).toBe(1);
    });

    test("detachUser only changes the user count when the last tab drops", () => {
      tryAttachUser(ORG, BigInt(1));
      tryAttachUser(ORG, BigInt(1));
      detachUser(ORG, BigInt(1));
      // User still has one tab open → distinct count unchanged.
      expect(currentUserCount()).toBe(1);
      detachUser(ORG, BigInt(1));
      // Last tab dropped → user goes offline.
      expect(currentUserCount()).toBe(0);
    });

    test("tryAttachUser refuses past the per-user cap", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++) {
        expect(tryAttachUser(ORG, BigInt(1))).toBe(true);
      }
      expect(tryAttachUser(ORG, BigInt(1))).toBe(false);
      // Other users are unaffected by another user hitting the cap.
      expect(tryAttachUser(ORG, BigInt(2))).toBe(true);
    });

    test("freeing a slot lets the user reconnect", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++) tryAttachUser(ORG, BigInt(1));
      expect(tryAttachUser(ORG, BigInt(1))).toBe(false);
      detachUser(ORG, BigInt(1));
      expect(tryAttachUser(ORG, BigInt(1))).toBe(true);
    });
  });

  describe("presence ticker (shared)", () => {
    // NOTE: The service owns ONE process-wide setInterval that publishes
    // a presence tick to CHAT_GLOBAL. It is started on the 0→1 user
    // transition and stopped on the 1→0 transition so an idle server
    // keeps no live timer and the test suite does not leak intervals
    // across files. This block stubs setInterval/clearInterval to assert
    // that lifecycle without waiting on real wall-clock time.
    let originalSetInterval: typeof setInterval;
    let originalClearInterval: typeof clearInterval;
    let intervalIds: ReturnType<typeof setInterval>[];
    let intervalFns: (() => void)[];
    let intervalDelays: number[];
    let clearedIds: ReturnType<typeof setInterval>[];

    beforeEach(() => {
      originalSetInterval = globalThis.setInterval;
      originalClearInterval = globalThis.clearInterval;
      intervalIds = [];
      intervalFns = [];
      intervalDelays = [];
      clearedIds = [];

      let nextId = 1;
      globalThis.setInterval = ((fn: () => void, delay: number) => {
        const id = nextId++ as unknown as ReturnType<typeof setInterval>;
        intervalIds.push(id);
        intervalFns.push(fn);
        intervalDelays.push(delay);
        return id;
      }) as typeof setInterval;
      globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
        clearedIds.push(id);
      }) as typeof clearInterval;
    });

    afterEach(() => {
      // Drain users so the ticker stops via the real production path
      // before we restore the globals. Otherwise the next test inherits
      // a "running" interval handle that points at our stub.
      for (let id = 1; id <= 10; id++) {
        for (let i = 0; i < realtimeConfig.maxConnectionsPerUser; i++) {
          detachUser(ORG, BigInt(id));
        }
      }
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    });

    test("starts a single shared interval on the first user attach", () => {
      tryAttachUser(ORG, BigInt(1));
      expect(intervalDelays).toEqual([realtimeConfig.tickIntervalMs]);
      // Second user must NOT spawn another interval; the ticker is
      // shared at the process level.
      tryAttachUser(ORG, BigInt(2));
      expect(intervalIds).toHaveLength(1);
      // Same user opening a second tab is also a no-op for the ticker.
      tryAttachUser(ORG, BigInt(2));
      expect(intervalIds).toHaveLength(1);
    });

    test("each tick publishes a fresh snapshot to CHAT_GLOBAL", () => {
      tryAttachUser(ORG, BigInt(1));
      // Reset publisher recorder to isolate the periodic-tick publishes
      // from the attach-time broadcast.
      recorder.calls.length = 0;

      // Fire two ticks; both should publish to CHAT_GLOBAL with the
      // current user count.
      intervalFns[0]?.();
      intervalFns[0]?.();

      expect(recorder.calls).toHaveLength(2);
      expect(recorder.calls.map((c) => c.topic)).toEqual([
        TOPICS.chat(ORG),
        TOPICS.chat(ORG),
      ]);
      for (const call of recorder.calls) {
        expect(JSON.parse(call.data)).toMatchObject({
          type: "tick",
          userCount: 1,
        });
      }
    });

    test("stops the shared interval when the last user detaches", () => {
      tryAttachUser(ORG, BigInt(1));
      tryAttachUser(ORG, BigInt(2));
      const startedId = intervalIds[0];
      if (!startedId) throw new Error("expected the ticker to be running");

      // Detaching one user when another is still attached must NOT
      // clear the shared interval.
      detachUser(ORG, BigInt(1));
      expect(clearedIds).toEqual([]);

      // Detaching the last user clears it.
      detachUser(ORG, BigInt(2));
      expect(clearedIds).toEqual([startedId]);
    });

    test("restarts the ticker after a 1→0→1 transition", () => {
      tryAttachUser(ORG, BigInt(1));
      detachUser(ORG, BigInt(1));
      tryAttachUser(ORG, BigInt(1));
      // Two distinct intervals across the lifecycle, the first cleared
      // before the second was installed.
      expect(intervalIds).toHaveLength(2);
      expect(clearedIds).toHaveLength(1);
    });
  });

  describe("presence broadcasts", () => {
    afterEach(() => {
      for (let id = 1; id <= 10; id++) {
        for (let i = 0; i < realtimeConfig.maxConnectionsPerUser; i++) {
          detachUser(ORG, BigInt(id));
        }
      }
    });

    test("publishes a tick to CHAT_GLOBAL on a user's first connection", () => {
      tryAttachUser(ORG, BigInt(1));
      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe(TOPICS.chat(ORG));
      const decoded = JSON.parse(call?.data ?? "{}");
      expect(decoded).toEqual({
        type: "tick",
        at: expect.any(Number),
        userCount: 1,
      });
    });

    test("does NOT publish when the same user opens a second connection", () => {
      tryAttachUser(ORG, BigInt(1));
      // Discard the first-attach publish to isolate the second-attach assertion.
      recorder.calls.length = 0;
      tryAttachUser(ORG, BigInt(1));
      // Distinct user count did not change → no broadcast.
      expect(recorder.calls).toHaveLength(0);
    });

    test("publishes only when the user's last tab drops, not earlier", () => {
      tryAttachUser(ORG, BigInt(1));
      tryAttachUser(ORG, BigInt(1));
      recorder.calls.length = 0;

      // First detach: user still has another tab open → no change.
      detachUser(ORG, BigInt(1));
      expect(recorder.calls).toHaveLength(0);

      // Second detach: user is fully offline now → broadcast fires with
      // the new (decremented) count.
      detachUser(ORG, BigInt(1));
      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe(TOPICS.chat(ORG));
      expect(JSON.parse(call?.data ?? "{}")).toMatchObject({
        type: "tick",
        userCount: 0,
      });
    });

    test("does not publish when tryAttachUser is refused (cap hit)", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++) tryAttachUser(ORG, BigInt(1));
      recorder.calls.length = 0;
      expect(tryAttachUser(ORG, BigInt(1))).toBe(false);
      expect(recorder.calls).toHaveLength(0);
    });

    test("does not publish when detachUser is called for an unknown id", () => {
      detachUser(ORG, BigInt(999));
      expect(recorder.calls).toHaveLength(0);
    });

    test("presenceSnapshot reflects the current count without publishing", () => {
      tryAttachUser(ORG, BigInt(1));
      tryAttachUser(ORG, BigInt(2));
      recorder.calls.length = 0;

      const snap = presenceSnapshot(ORG);
      expect(snap.type).toBe("tick");
      expect(snap.userCount).toBe(2);
      expect(recorder.calls).toHaveLength(0);
    });
  });

  describe("topic-targeted publishes", () => {
    test("broadcastChatMessage publishes to CHAT_GLOBAL with the serialized message", () => {
      const msg: ChatMessage = {
        type: "message",
        at: 1,
        from: { userId: "42", displayName: "alice" },
        payload: "hello",
      };
      broadcastChatMessage(ORG, msg);

      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe(TOPICS.chat(ORG));
      expect(JSON.parse(call?.data ?? "{}")).toEqual(msg);
    });

    test("sendToUser publishes to the user-scoped topic, not the global one", () => {
      sendToUser(ORG, BigInt(42), { type: "private-ping", at: 7 });

      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe("org:1:user:42");
      expect(call?.topic).not.toBe(TOPICS.chat(ORG));
      expect(JSON.parse(call?.data ?? "{}")).toEqual({
        type: "private-ping",
        at: 7,
      });
    });

    test("publishTaskChange publishes a public project's task change, ids and the verb as strings, to the tasks topic", () => {
      publishTaskChange({
        taskId: 12n,
        projectId: 3n,
        action: "created",
        audience: { orgId: ORG, everyone: true },
      });

      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe(TOPICS.tasks(ORG));
      expect(TOPICS.tasks(ORG)).toBe("org:1:tasks");
      expect(JSON.parse(call?.data ?? "{}")).toEqual({
        type: "tasks.changed",
        taskId: "12",
        projectId: "3",
        action: "created",
      });
    });

    test("publishTaskChange carries the request's live origin when it has a valid one, and nothing otherwise", async () => {
      // NOTE: each timer callback runs in its own async context, as each request does.
      const publishFrom = (header: string | null) =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            enterLiveOrigin(header);
            publishTaskChange({
              taskId: 1n,
              projectId: 2n,
              action: "updated",
              audience: { orgId: ORG, everyone: true },
            });
            resolve();
          }),
        );
      await publishFrom("tab-3f2a");
      await publishFrom("not a token!");
      await publishFrom(null);
      const origins = recorder.calls.map(
        (call) => (JSON.parse(call.data) as { origin?: string }).origin,
      );
      expect(origins).toEqual(["tab-3f2a", undefined, undefined]);
    });

    // NOTE: fazer-ai/projects#59. A public project's change goes to the topic every socket joins;
    // a private one's only to the per-user topics of who can see it.
    test("publishProjectChange sends a public project's change to the projects topic, ids and verb only", () => {
      publishProjectChange({
        projectId: 5n,
        action: "moved",
        audience: { orgId: ORG, everyone: true },
      });

      expect(recorder.calls.map((call) => call.topic)).toEqual([
        TOPICS.projects(ORG),
      ]);
      expect(TOPICS.projects(ORG)).toBe("org:1:projects");
      expect(JSON.parse(recorder.calls[0]?.data ?? "{}")).toEqual({
        type: "projects.changed",
        projectId: "5",
        action: "moved",
      });
    });

    test("publishProjectChange sends a private project's change to each person who sees it, once, and never to the projects topic", () => {
      publishProjectChange({
        projectId: 8n,
        action: "updated",
        audience: { orgId: ORG, everyone: false, userIds: [3n, 4n, 3n] },
      });

      expect(recorder.calls.map((call) => call.topic)).toEqual([
        "org:1:user:3",
        "org:1:user:4",
      ]);
    });

    // NOTE: fazer-ai/projects#141. A task in a private or personal project is routed like the
    // project itself; a move also reaches the readers of the project it left, named by that one.
    test("publishTaskChange sends a private project's task change to each person who sees it, once, and never to the tasks topic", () => {
      publishTaskChange({
        taskId: 12n,
        projectId: 8n,
        action: "updated",
        audience: { orgId: ORG, everyone: false, userIds: [3n, 4n, 3n] },
      });

      expect(recorder.calls.map((call) => call.topic)).toEqual([
        "org:1:user:3",
        "org:1:user:4",
      ]);
      expect(JSON.parse(recorder.calls[0]?.data ?? "{}")).toEqual({
        type: "tasks.changed",
        taskId: "12",
        projectId: "8",
        action: "updated",
      });
    });

    test("publishTaskChange tells whoever sees only the project a task left, by that project, and nobody twice", () => {
      publishTaskChange({
        taskId: 12n,
        projectId: 9n,
        action: "moved",
        audience: { orgId: ORG, everyone: false, userIds: [3n] },
        from: {
          projectId: 8n,
          audience: { orgId: ORG, everyone: false, userIds: [3n, 4n] },
        },
      });

      expect(
        recorder.calls.map((call) => [
          call.topic,
          (JSON.parse(call.data) as { projectId: string }).projectId,
        ]),
      ).toEqual([
        ["org:1:user:3", "9"],
        ["org:1:user:4", "8"],
      ]);
    });

    test("publishTaskChange into a public project goes to the tasks topic alone, even from a private one", () => {
      publishTaskChange({
        taskId: 12n,
        projectId: 9n,
        action: "moved",
        audience: { orgId: ORG, everyone: true },
        from: {
          projectId: 8n,
          audience: { orgId: ORG, everyone: false, userIds: [3n] },
        },
      });

      expect(recorder.calls.map((call) => call.topic)).toEqual([
        TOPICS.tasks(ORG),
      ]);
    });

    test("publishProjectChange carries the request's live origin", async () => {
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          enterLiveOrigin("tab-9");
          publishProjectChange({
            projectId: 1n,
            action: "created",
            audience: { orgId: ORG, everyone: true },
          });
          resolve();
        }),
      );
      expect(
        (JSON.parse(recorder.calls[0]?.data ?? "{}") as { origin?: string })
          .origin,
      ).toBe("tab-9");
    });

    test("broadcastAdminMessage publishes to ADMIN_BROADCASTS, not CHAT_GLOBAL", () => {
      // The service is permission-agnostic: it routes by topic. Auth
      // gating is the controller's job (role check before this is
      // called). What we assert here is the routing: an admin message
      // must NOT leak into chat:global, and must land on the
      // auth-gated topic where only joined admin sockets listen.
      const msg: AdminBroadcast = {
        type: "admin-broadcast",
        at: 1,
        from: { userId: "1", displayName: "root" },
        payload: "deploy in 5",
      };
      broadcastAdminMessage(msg);

      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe(TOPICS.ADMIN_BROADCASTS);
      expect(call?.topic).not.toBe(TOPICS.chat(ORG));
      expect(JSON.parse(call?.data ?? "{}")).toEqual(msg);
    });

    test("a throwing publisher does not propagate the error to callers", () => {
      // If the underlying server.publish ever throws (future runtime change,
      // partially-bound server, etc.), an in-flight chat broadcast or
      // attach/detach must not propagate the error. The service swallows
      // and relies on Bun to clean up dead subscribers.
      setPublisher(() => {
        throw new Error("publish blew up");
      });

      expect(() => {
        broadcastChatMessage(ORG, {
          type: "message",
          at: 1,
          from: { userId: "1", displayName: "x" },
          payload: "hi",
        });
      }).not.toThrow();
      expect(() =>
        sendToUser(ORG, BigInt(1), { type: "private-ping", at: 2 }),
      ).not.toThrow();
      expect(() => tryAttachUser(ORG, BigInt(99))).not.toThrow();
      detachUser(ORG, BigInt(99));
    });
  });

  // NOTE: fazer-ai/projects#646, docs/organizations.md section 10: every topic is an organization's,
  // so a write in one never reaches a socket opened in another.
  describe("organizations", () => {
    afterEach(() => {
      for (const org of [1n, 2n])
        for (let id = 1; id <= 3; id++)
          for (let i = 0; i < realtimeConfig.maxConnectionsPerUser; i++)
            detachUser(org, BigInt(id));
    });

    test("a change in organization 2 goes on organization 2's topics only", () => {
      publishTaskChange({
        taskId: 1n,
        projectId: 5n,
        action: "created",
        audience: { orgId: 2n, everyone: true },
      });
      publishProjectChange({
        projectId: 6n,
        action: "updated",
        audience: { orgId: 2n, everyone: false, userIds: [3n] },
      });
      publishStatusesChange(2n);
      publishTaskChange({
        taskId: 2n,
        projectId: 6n,
        action: "comments",
        audience: { orgId: 2n, everyone: false, userIds: [3n] },
        inboxOf: [4n],
      });
      expect(recorder.calls.map((call) => call.topic)).toEqual([
        "org:2:tasks",
        "org:2:user:3",
        "org:2:tasks",
        "org:2:user:4",
        "org:2:user:3",
      ]);
    });

    test("presence counts and ticks each organization's people apart", () => {
      tryAttachUser(1n, 1n);
      tryAttachUser(2n, 2n);
      tryAttachUser(2n, 3n);
      expect(presenceSnapshot(1n).userCount).toBe(1);
      expect(presenceSnapshot(2n).userCount).toBe(2);
      const ticks = recorder.calls
        .filter((call) => JSON.parse(call.data).type === "tick")
        .map((call) => [call.topic, JSON.parse(call.data).userCount]);
      expect(ticks).toEqual([
        ["org:1:chat", 1],
        ["org:2:chat", 1],
        ["org:2:chat", 2],
      ]);
      detachUser(2n, 3n);
      expect(presenceSnapshot(2n).userCount).toBe(1);
      expect(presenceSnapshot(1n).userCount).toBe(1);
    });

    // NOTE: Codex r1 on #729: a release in an organization the person has no socket in spent a
    // slot of another, whose presence entry then stayed for good.
    test("releasing a socket in an organization the person is not in releases nothing", () => {
      tryAttachUser(2n, 1n);
      detachUser(1n, 1n);
      expect(presenceSnapshot(2n).userCount).toBe(1);
      expect(currentUserCount()).toBe(1);
      detachUser(2n, 1n);
      expect(presenceSnapshot(2n).userCount).toBe(0);
      expect(currentUserCount()).toBe(0);
    });

    test("the per-person cap counts sockets in every organization", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++)
        expect(tryAttachUser(i % 2 === 0 ? 1n : 2n, 1n)).toBe(true);
      expect(tryAttachUser(2n, 1n)).toBe(false);
    });
  });
});

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 8.4). A person removed from an
// organization stops hearing it at once: their sockets there close, and the ones in another
// organization stay open.
describe("closeUserSocketsIn", () => {
  test("closes only the person's sockets in that organization", async () => {
    const { registerUserSocket, unregisterUserSocket, closeUserSocketsIn } =
      await import("@/api/features/realtime/realtime.service");
    const closed: string[] = [];
    const closer = (name: string) => (code: number, reason: string) =>
      closed.push(`${name} ${code} ${reason}`);
    registerUserSocket(7n, "a", closer("a"), 2n);
    registerUserSocket(7n, "b", closer("b"), 1n);
    registerUserSocket(8n, "c", closer("c"), 2n);
    try {
      expect(closeUserSocketsIn(2n, 7n)).toBe(1);
      expect(closed).toEqual(["a 4403 removed from this organization"]);
      expect(closeUserSocketsIn(3n, 7n)).toBe(0);
    } finally {
      unregisterUserSocket(7n, "a");
      unregisterUserSocket(7n, "b");
      unregisterUserSocket(8n, "c");
    }
  });
});
