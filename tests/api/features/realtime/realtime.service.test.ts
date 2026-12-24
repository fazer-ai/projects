import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  detachUser,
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
          detachUser(BigInt(id));
        }
      }
    });

    test("tryAttachUser refuses past the per-user cap", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++) {
        expect(tryAttachUser(BigInt(1))).toBe(true);
      }
      expect(tryAttachUser(BigInt(1))).toBe(false);
      // Other users are unaffected by another user hitting the cap.
      expect(tryAttachUser(BigInt(2))).toBe(true);
    });

    test("closing one socket frees one slot, and another person's or an unknown one frees none", () => {
      const cap = realtimeConfig.maxConnectionsPerUser;
      for (let i = 0; i < cap; i++) tryAttachUser(BigInt(1));
      tryAttachUser(BigInt(2));
      detachUser(BigInt(2));
      detachUser(BigInt(999));
      expect(tryAttachUser(BigInt(1))).toBe(false);
      detachUser(BigInt(1));
      expect(tryAttachUser(BigInt(1))).toBe(true);
      expect(tryAttachUser(BigInt(1))).toBe(false);
    });

    // NOTE: fazer-ai/projects#1400. Who comes and goes is nobody else's to hear.
    test("a person connecting or leaving publishes nothing", () => {
      tryAttachUser(BigInt(1));
      detachUser(BigInt(1));
      expect(recorder.calls).toEqual([]);
    });
  });

  describe("topic-targeted publishes", () => {
    test("sendToUser publishes to the person's topic in the organization", () => {
      sendToUser(ORG, BigInt(42), {
        type: "notifications.changed",
        created: ["7"],
      });

      expect(recorder.calls).toHaveLength(1);
      const [call] = recorder.calls;
      expect(call?.topic).toBe("org:1:user:42");
      expect(JSON.parse(call?.data ?? "{}")).toEqual({
        type: "notifications.changed",
        created: ["7"],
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

    test("a throwing publisher does not propagate the error to callers", () => {
      // If the underlying server.publish ever throws (future runtime change,
      // partially-bound server, etc.), the write that publishes must not
      // fail with it. The service swallows and relies on Bun to clean up
      // dead subscribers.
      setPublisher(() => {
        throw new Error("publish blew up");
      });

      expect(() => publishStatusesChange(ORG)).not.toThrow();
      expect(() =>
        sendToUser(ORG, BigInt(1), { type: "notifications.changed" }),
      ).not.toThrow();
    });
  });

  // NOTE: fazer-ai/projects#646, docs/organizations.md section 10: every topic is an organization's,
  // so a write in one never reaches a socket opened in another.
  describe("organizations", () => {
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
