/// <reference lib="dom" />

import { afterAll, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

const me = {
  get: async () => ({
    data: { user: { id: "1", email: "lucas@example.com" } },
    error: null,
  }),
};
const order: string[] = [];
const logout = {
  post: async () => {
    order.push("logout");
    return { data: { ok: true }, error: null };
  },
};
// NOTE: when set, the server's answer to the forget request never comes.
let forgetHangs = false;
const pushSubscription = {
  delete: async (body: { endpoint: string }) => {
    order.push(`forget ${body.endpoint}`);
    if (forgetHangs) await new Promise(() => {});
    return { data: { subscribed: false }, error: null };
  },
};

await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: { me, logout },
      v1: { me: { "push-subscription": pushSubscription } },
    },
  },
});

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");

// NOTE: fazer-ai/projects#705, Codex r1 on #758. The push subscription of this browser goes with the
// session: the next person on the device must not receive the previous one's pushes.
let unsubscribed = 0;
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";
let endpoint = ENDPOINT;
let endpointReads = 0;
// NOTE: when set, the browser refuses to end its own subscription.
let unsubscribeFails = false;
const had = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
Object.defineProperty(navigator, "serviceWorker", {
  configurable: true,
  value: {
    getRegistration: async () => ({
      pushManager: {
        getSubscription: async () => ({
          get endpoint() {
            endpointReads++;
            return endpoint;
          },
          unsubscribe: async () => {
            unsubscribed++;
            if (unsubscribeFails) return false;
            order.push("browser dropped");
            return true;
          },
        }),
      },
    }),
  },
});
afterAll(() => {
  if (had) Object.defineProperty(navigator, "serviceWorker", had);
  else delete (navigator as unknown as Record<string, unknown>).serviceWorker;
});

// NOTE: the browser as push sees it: PushManager there, the permission granted. Its endpoint becomes
// known once the app has looked at the subscription, as PushOpener does on each signed-in mount.
const hadPushManager = "PushManager" in window;
const hadNotification = Object.getOwnPropertyDescriptor(window, "Notification");
Object.defineProperty(window, "PushManager", {
  configurable: true,
  value: function PushManager() {},
});
Object.defineProperty(window, "Notification", {
  configurable: true,
  value: { permission: "granted" },
});
afterAll(() => {
  if (!hadPushManager) delete (window as { PushManager?: unknown }).PushManager;
  if (hadNotification)
    Object.defineProperty(window, "Notification", hadNotification);
  else delete (window as { Notification?: unknown }).Notification;
});
const { pushCarriesThisBrowser } = await import("@/client/lib/push");

function Probe() {
  const { user, logout: signOut } = useAuth();
  return (
    <>
      <p>{user ? `user ${user.id}` : "nobody"}</p>
      <button type="button" onClick={() => void signOut()}>
        out
      </button>
    </>
  );
}

describe("signing out", () => {
  // NOTE: each test starts signed in with a subscription nobody dropped yet: the suite runs with
  // `--randomize`, and a logout from the test that ran first must not count in the next.
  beforeEach(() => {
    cleanup();
    order.length = 0;
    unsubscribed = 0;
    forgetHangs = false;
    unsubscribeFails = false;
    endpoint = ENDPOINT;
    endpointReads = 0;
  });

  test("the server is asked to forget this browser's push subscription before the session cookie goes, and the browser drops it (Codex r10 and r11 on #758)", async () => {
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await pushCarriesThisBrowser();
    expect(unsubscribed).toBe(0);
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    expect(unsubscribed).toBe(1);
    // NOTE: the server is told first, while the session still authenticates (#1548).
    expect(order[0]).toBe("forget https://fcm.googleapis.com/fcm/send/abc");
    expect(order).toContain("browser dropped");
    await waitFor(() => expect(order).toContain("logout"));
  });

  test("a forget request that never answers holds neither the page nor, past its limit, the end of the session (Codex r11 on #758)", async () => {
    forgetHangs = true;
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await pushCarriesThisBrowser();
    jest.useFakeTimers();
    try {
      await act(async () => {
        screen.getByRole("button", { name: "out" }).click();
      });
      expect(screen.getByText("nobody")).toBeInTheDocument();
      expect(order).not.toContain("logout");
      await act(async () => {
        jest.advanceTimersByTime(3000);
      });
      expect(order).toContain("logout");
    } finally {
      jest.useRealTimers();
    }
  });

  // NOTE: the suspension notice takes the workspace's place, so nothing inside it (`PushOpener`) looks
  // at the subscription. The endpoint is this test's own: the last one seen outlives a test.
  test("with no workspace on the page and a browser that keeps its subscription, the server is still asked to forget it (#1047)", async () => {
    endpoint = "https://fcm.googleapis.com/fcm/send/notice";
    unsubscribeFails = true;
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    // NOTE: the browser answers the session's look a few ticks after the name is on screen.
    await waitFor(() => expect(endpointReads).toBeGreaterThan(0));
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    await waitFor(() =>
      expect(order).toEqual([
        "forget https://fcm.googleapis.com/fcm/send/notice",
        "logout",
      ]),
    );
  });
});
