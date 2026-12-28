/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#433 (Codex r1 on #437). Logging out with no server still drops this
// person's offline copy, and a sign-in rereads /auth/me, which is what names the store and what an
// offline boot opens with.
let meCalls = 0;
let logoutFails = false;
let logoutStatus: number | null = null;
let logoutHangs = false;
let logoutGate: Promise<void> | null = null;
let meGate: Promise<void> | null = null;
const me = {
  get: async () => {
    meCalls += 1;
    if (meGate) await meGate;
    return { data: { user: { id: "1", email: "a@example.com" } }, error: null };
  },
};
let logoutPosts = 0;
const logout = {
  post: async (
    _body?: unknown,
    options?: { fetch?: { signal?: AbortSignal } },
  ) => {
    logoutPosts += 1;
    const signal = options?.fetch?.signal;
    if (logoutHangs)
      await new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () =>
          reject(new TypeError("Failed to fetch")),
        ),
      );
    if (logoutGate) await logoutGate;
    if (logoutFails) throw new TypeError("Failed to fetch");
    if (logoutStatus !== null)
      return { data: null, error: { status: logoutStatus, value: {} } };
    return { data: { ok: true }, error: null };
  },
};

let forgetGate: Promise<void> | null = null;
const forgotten: string[] = [];
const v1 = {
  me: {
    "push-subscription": {
      delete: async ({ endpoint }: { endpoint: string }) => {
        await forgetGate;
        forgotten.push(endpoint);
        return { data: null, error: null };
      },
    },
  },
};

await stubModule("@/client/lib/api", {
  api: { api: { auth: { me, logout }, v1 } },
});

const AuthModule = await import("@/client/contexts/AuthContext");
const { AuthProvider, useAuth } = AuthModule;
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { noteBrowserPushEndpoint } = await import("@/client/lib/push");
const { resetOrganizationDirectoryForTests } = await import(
  "@/client/lib/pageOrganization"
);
const { setAnswerStoreForTests, setOfflineUser } = await import(
  "@/client/lib/offlineCache"
);

const dropped: string[] = [];
setAnswerStoreForTests({
  get: async () => undefined,
  put: async () => {},
  drop: async (user) => {
    dropped.push(user);
  },
});

function Probe() {
  const { user, logout: signOut, login, refresh } = useAuth();
  return (
    <>
      <p>{user ? `user ${user.id}` : "nobody"}</p>
      <button type="button" onClick={() => void signOut()}>
        out
      </button>
      <button type="button" onClick={() => void refresh()}>
        reread
      </button>
      <button
        type="button"
        onClick={() => login({ id: "2", email: "b@example.com" } as never)}
      >
        in
      </button>
    </>
  );
}

const show = () =>
  render(
    <ThemeProvider>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </ThemeProvider>,
  );

const refusedBySocket = () =>
  act(async () => {
    window.dispatchEvent(
      new CustomEvent("auth:unauthorized", { detail: { from: "socket" } }),
    );
  });

/** What the server says of the session when a closed socket makes the page ask. */
async function withSession(
  answer: () => Promise<Response>,
  run: () => Promise<void>,
) {
  const ownFetch = globalThis.fetch;
  globalThis.fetch = answer as unknown as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = ownFetch;
  }
}

describe("the offline copy follows the session", () => {
  // NOTE: fazer-ai/projects#649. A logout drops every organization's store the device knows; the
  // organizations an earlier file left in the page's directory are not this device's.
  beforeEach(() => {
    resetOrganizationDirectoryForTests();
  });
  afterEach(() => {
    cleanup();
    logoutFails = false;
    logoutStatus = null;
    logoutHangs = false;
    logoutGate = null;
    meGate = null;
    (
      AuthModule as { resetLogoutForTests?: () => void }
    ).resetLogoutForTests?.();
    dropped.length = 0;
    localStorage.clear();
  });

  test("logging out with no server still drops the copy and signs out here", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await setOfflineUser("1");
    logoutFails = true;
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    expect(dropped).toEqual(["1"]);
  });

  // NOTE: Codex r31 on #437. A logout whose request hangs signs out here at once, and is kept pending
  // already, so a tab closed while it hangs still boots signed out.
  test("a logout whose request hangs signs out here and is kept pending at once", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await setOfflineUser("1");
    logoutHangs = true;
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(localStorage.getItem("projects:logout-pending")).not.toBeNull();
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    expect(dropped).toEqual(["1"]);
  });

  // NOTE: Codex r32 on #437. A logout that fails after the person signed in again does not mark
  // the new session's logout pending.
  test("a logout failing after a new sign-in leaves no pending logout", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    let release: () => void = () => {};
    logoutGate = new Promise((resolve) => {
      release = resolve;
    });
    logoutFails = true;
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
    });
    expect(await screen.findByText("user 2")).toBeInTheDocument();
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(localStorage.getItem("projects:logout-pending")).toBeNull();
  });

  // NOTE: Codex r33 on #437. Another tab signing in while this tab's logout is in flight: the
  // logout failing afterwards does not mark the new session's logout pending.
  test("a logout failing after another tab signed in leaves no pending logout", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    let release: () => void = () => {};
    logoutGate = new Promise((resolve) => {
      release = resolve;
    });
    logoutFails = true;
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    // NOTE: what another tab's sign-in leaves in the storage every tab shares.
    localStorage.removeItem("projects:logout-pending");
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(localStorage.getItem("projects:logout-pending")).toBeNull();
  });

  // NOTE: Codex r38 on #437. A sign-in waits for a logout still on its way, whose answer would
  // clear the cookie the sign-in sets.
  test("a sign-in waits for a logout still on its way", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    let release: () => void = () => {};
    logoutGate = new Promise((resolve) => {
      release = resolve;
    });
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    const settled = (AuthModule as { logoutSettled?: () => Promise<void> })
      .logoutSettled;
    expect(settled).toBeDefined();
    let done = false;
    const waiting = settled?.().then(() => {
      done = true;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(done).toBe(false);
    await act(async () => {
      release();
      await waiting;
    });
    expect(done).toBe(true);
  });

  // NOTE: Codex r39 on #437. Retries while a logout is out wait for it instead of sending another.
  test("a pending logout retried while one is out sends no second one", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    let release: () => void = () => {};
    logoutGate = new Promise((resolve) => {
      release = resolve;
    });
    const before = logoutPosts;
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(logoutPosts - before).toBe(1);
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  // NOTE: Codex r41 on #437. A logout another tab has out holds the lock every tab shares, and a
  // sign-in here waits for it.
  test("a sign-in waits for a logout another tab has out", async () => {
    const held = new Map<string, Promise<unknown>>();
    const fakeLocks = {
      request: (
        name: string,
        options: unknown,
        given?: () => Promise<unknown>,
      ) => {
        const run = (given ?? options) as () => Promise<unknown>;
        const before = held.get(name) ?? Promise.resolve();
        const mine = before.then(run, run);
        held.set(
          name,
          mine.catch(() => undefined),
        );
        return mine;
      },
    };
    const original = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", {
      value: fakeLocks,
      configurable: true,
    });
    try {
      let releaseOther: () => void = () => {};
      void fakeLocks.request(
        "projects:logout",
        () =>
          new Promise<void>((resolve) => {
            releaseOther = resolve;
          }),
      );
      const settled = (AuthModule as { logoutSettled?: () => Promise<void> })
        .logoutSettled;
      let done = false;
      const waiting = settled?.().then(() => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(done).toBe(false);
      releaseOther();
      await waiting;
      expect(done).toBe(true);
    } finally {
      if (original) Object.defineProperty(navigator, "locks", original);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });

  // NOTE: Codex r42 on #437. A pending logout retried while a sign-in holds the lock checks the mark
  // again once it gets the lock: the sign-in cleared it, and no logout goes.
  test("a pending logout retried during a sign-in sends nothing once the sign-in cleared it", async () => {
    const held = new Map<string, Promise<unknown>>();
    const fakeLocks = {
      request: (
        name: string,
        options: unknown,
        given?: () => Promise<unknown>,
      ) => {
        const run = (given ?? options) as () => Promise<unknown>;
        const before = held.get(name) ?? Promise.resolve();
        const mine = before.then(run, run);
        held.set(
          name,
          mine.catch(() => undefined),
        );
        return mine;
      },
    };
    const original = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", {
      value: fakeLocks,
      configurable: true,
    });
    try {
      let releaseSignIn: () => void = () => {};
      void fakeLocks.request(
        "projects:logout",
        () =>
          new Promise<void>((resolve) => {
            releaseSignIn = resolve;
          }),
      );
      localStorage.setItem("projects:logout-pending", "x");
      const before = logoutPosts;
      show();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      localStorage.removeItem("projects:logout-pending");
      await act(async () => {
        releaseSignIn();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(logoutPosts - before).toBe(0);
    } finally {
      if (original) Object.defineProperty(navigator, "locks", original);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });

  // NOTE: Codex r43 on #437. A logout waiting for the lock another tab holds is already pending,
  // and a sign-in asked for after it does not wait on it while holding the lock.
  test("a logout waiting for the lock is pending already, and a sign-in queued after it does not deadlock", async () => {
    const held = new Map<string, Promise<unknown>>();
    const fakeLocks = {
      request: (
        name: string,
        options: unknown,
        given?: () => Promise<unknown>,
      ) => {
        const run = (given ?? options) as () => Promise<unknown>;
        const before = held.get(name) ?? Promise.resolve();
        const mine = before.then(run, run);
        held.set(
          name,
          mine.catch(() => undefined),
        );
        return mine;
      },
    };
    const original = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", {
      value: fakeLocks,
      configurable: true,
    });
    try {
      show();
      expect(await screen.findByText("user 1")).toBeInTheDocument();
      let releaseOther: () => void = () => {};
      void fakeLocks.request(
        "projects:logout",
        () =>
          new Promise<void>((resolve) => {
            releaseOther = resolve;
          }),
      );
      await act(async () => {
        screen.getByRole("button", { name: "out" }).click();
      });
      expect(localStorage.getItem("projects:logout-pending")).not.toBeNull();
      const exclusive = (
        AuthModule as {
          signInExclusive?: <T>(run: () => Promise<T>) => Promise<T>;
        }
      ).signInExclusive;
      let signedIn = false;
      const signing = exclusive?.(async () => {
        signedIn = true;
      });
      await act(async () => {
        releaseOther();
        await signing;
      });
      expect(signedIn).toBe(true);
    } finally {
      if (original) Object.defineProperty(navigator, "locks", original);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });

  // NOTE: Codex r67 on #437. Another tab suspended while it holds the lock: a sign-in here goes on
  // without it once the wait for it ends.
  test("a sign-in does not wait forever for a lock another tab holds", async () => {
    const module = AuthModule as {
      signInExclusive?: (run: () => Promise<unknown>) => Promise<unknown>;
      setLockWaitForTests?: (ms: number | null) => void;
    };
    const fakeLocks = {
      request: (
        _name: string,
        options: { signal?: AbortSignal } | (() => Promise<unknown>),
        given?: () => Promise<unknown>,
      ) => {
        if (typeof options === "function" || !given)
          return new Promise(() => {});
        // NOTE: held for good by the suspended tab: only the wait's end answers.
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () =>
            reject(new DOMException("timed out", "TimeoutError")),
          );
        });
      },
    };
    const original = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", {
      value: fakeLocks,
      configurable: true,
    });
    module.setLockWaitForTests?.(20);
    try {
      let signedIn = false;
      await module.signInExclusive?.(async () => {
        signedIn = true;
      });
      expect(signedIn).toBe(true);
    } finally {
      module.setLockWaitForTests?.(null);
      if (original) Object.defineProperty(navigator, "locks", original);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });

  // NOTE: Codex r44 on #437. A sign-in that hangs is cut, so it does not hold the lock every tab's
  // logout and sign-in take.
  test("a sign-in that hangs is cut past its limit", async () => {
    const module = AuthModule as {
      signInExclusive?: (
        run: (signal?: AbortSignal) => Promise<unknown>,
      ) => Promise<unknown>;
      setSignInWaitForTests?: (ms: number | null) => void;
    };
    module.setSignInWaitForTests?.(20);
    try {
      let signal: AbortSignal | undefined;
      const signing = module.signInExclusive?.(
        (given) =>
          new Promise((_resolve, reject) => {
            signal = given;
            given?.addEventListener("abort", () => reject(new Error("cut")));
            setTimeout(() => reject(new Error("never cut")), 300);
          }),
      );
      await expect(signing).rejects.toThrow(/^cut$/);
      expect(signal?.aborted).toBe(true);
    } finally {
      module.setSignInWaitForTests?.(null);
    }
  });

  // NOTE: Codex r48 on #437. A logout that waited for the lock clears the copy again once it ran: a
  // sign-in another tab finished meanwhile cached its answers.
  test("a logout that waited for the lock clears the copy again once it ran", async () => {
    const held = new Map<string, Promise<unknown>>();
    const fakeLocks = {
      request: (
        name: string,
        options: unknown,
        given?: () => Promise<unknown>,
      ) => {
        const run = (given ?? options) as () => Promise<unknown>;
        const before = held.get(name) ?? Promise.resolve();
        const mine = before.then(run, run);
        held.set(
          name,
          mine.catch(() => undefined),
        );
        return mine;
      },
    };
    const original = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", {
      value: fakeLocks,
      configurable: true,
    });
    try {
      show();
      expect(await screen.findByText("user 1")).toBeInTheDocument();
      let releaseSignIn: () => void = () => {};
      void fakeLocks.request(
        "projects:logout",
        () =>
          new Promise<void>((resolve) => {
            releaseSignIn = resolve;
          }),
      );
      await act(async () => {
        screen.getByRole("button", { name: "out" }).click();
      });
      await setOfflineUser("2");
      dropped.length = 0;
      await act(async () => {
        releaseSignIn();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(dropped).toContain("2");
    } finally {
      if (original) Object.defineProperty(navigator, "locks", original);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });

  // NOTE: Codex r22 on #437. The session cookie a failed logout left valid does not sign the person
  // back in on the next boot: the logout goes first, and only then the session is read.
  test("a logout that never reached the server is sent again before the next boot reads the session", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    logoutFails = true;
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    cleanup();
    // NOTE: still offline: the next boot does not read the old session; it keeps trying the logout
    // (Codex r24 on #437).
    const before = meCalls;
    show();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByText("user 1")).toBeNull();
    expect(meCalls).toBe(before);
    cleanup();
    // NOTE: back online: the logout lands, and only then is the session read.
    logoutFails = false;
    show();
    await act(async () => {});
    expect(meCalls).toBe(before + 1);
    expect(localStorage.getItem("projects:logout-pending")).toBeNull();
  });

  // NOTE: Codex r23 on #437.
  test("a logout refused for its rate stays pending; one the server says is already gone does not", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    logoutStatus = 429;
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    expect(localStorage.getItem("projects:logout-pending")).not.toBeNull();
    cleanup();
    logoutStatus = 401;
    show();
    await act(async () => {});
    expect(localStorage.getItem("projects:logout-pending")).toBeNull();
  });

  // NOTE: Codex r2 on #437. The store is named before the signed-in screens mount, so their first
  // answers are kept, not only after the reread lands.
  test("a sign-in names the store before the screens mount", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    let ownerAtRender: string | null = null;
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
      ownerAtRender = localStorage.getItem("@app:offline-user");
    });
    expect(ownerAtRender as string | null).toBe("2");
  });

  test("a sign-in rereads /auth/me", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    const before = meCalls;
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
    });
    expect(await screen.findByText("user 2")).toBeInTheDocument();
    expect(meCalls).toBe(before + 1);
  });

  // NOTE: Codex r19 on #996. A read of /auth/me in flight when a 401 signs the person out (the Admin
  // reads one on each section entered, beside the section's own request) was answered before the
  // session lapsed: applying it would sign them back in.
  test("a 401 drops a read of the session already in flight", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    let answer: () => void = () => {};
    meGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await act(async () => {
      screen.getByRole("button", { name: "reread" }).click();
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("auth:unauthorized"));
    });
    expect(screen.getByText("nobody")).toBeInTheDocument();
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByText("nobody")).toBeInTheDocument();
  });

  // NOTE: Codex r12 on #437. The socket refusing the session drops the copy like an HTTP 401.
  test("the socket refusing the session drops the copy; another 401 leaves it to offlineCaching", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await setOfflineUser("1");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("auth:unauthorized"));
    });
    expect(dropped).toEqual([]);
    await withSession(
      async () => Response.json({ user: null }),
      refusedBySocket,
    );
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    expect(dropped).toEqual(["1"]);
  });

  // NOTE: fazer-ai/projects#1548. A sign-out closes the other tabs' sockets, and a tab suspended meanwhile
  // hears it after the person signed in again: the copy holds the new session's unsent writes.
  test("a socket closed by an old sign-out leaves the session signed in since alone", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await setOfflineUser("1");
    await withSession(
      async () => Response.json({ user: { id: "1" } }),
      refusedBySocket,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    expect(dropped).toEqual([]);
  });

  // NOTE: fazer-ai/projects#1548. Unsent writes exist mostly while the connection is down, so a question
  // nobody answered must not drop them: it is asked again.
  test("a closed socket drops the copy only once the server answers that nobody is signed in", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await setOfflineUser("1");
    jest.useFakeTimers();
    try {
      let reply = async (): Promise<Response> => {
        throw new TypeError("offline");
      };
      await withSession(
        () => reply(),
        async () => {
          await refusedBySocket();
          expect(dropped).toEqual([]);
          reply = async () => new Response(null, { status: 503 });
          await act(async () => jest.advanceTimersByTime(10_000));
          expect(dropped).toEqual([]);
          reply = async () => Response.json({ user: null });
          await act(async () => jest.advanceTimersByTime(10_000));
          await act(async () => {});
          expect(dropped).toEqual(["1"]);
        },
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("the copy of whoever signed in while the server was asked stays", async () => {
    show();
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await setOfflineUser("1");
    await withSession(async () => {
      await setOfflineUser("2");
      dropped.length = 0;
      return Response.json({ user: null });
    }, refusedBySocket);
    expect(dropped).toEqual([]);
  });

  // NOTE: fazer-ai/projects#1548. The sign-in's cookie replaces the only one that names the old session.
  test("a sign-in sends the pending sign-out first, and does not run while it fails", async () => {
    localStorage.setItem("projects:logout-pending", "x");
    logoutStatus = 503;
    const posts = logoutPosts;
    let ran = 0;
    const signIn = () =>
      AuthModule.signInExclusive(async () => {
        expect(localStorage.getItem("projects:logout-pending")).toBeNull();
        ran += 1;
      });
    await expect(signIn()).rejects.toThrow();
    expect({ ran, posts: logoutPosts - posts }).toEqual({ ran: 0, posts: 1 });
    logoutStatus = null;
    await signIn();
    expect({ ran, posts: logoutPosts - posts }).toEqual({ ran: 1, posts: 2 });
  });

  // NOTE: fazer-ai/projects#1548. The server refuses an ended session, so a logout that overtook the request
  // to forget this browser would leave the person's notifications arriving on a shared device.
  test("the logout goes only after the server forgot this browser's push", async () => {
    const own = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const subscription = {
      endpoint: "https://push.example.com/1",
      unsubscribe: async () => true,
    };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: async () => ({
          active: {},
          pushManager: { getSubscription: async () => subscription },
        }),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
    forgotten.length = 0;
    let forget = () => {};
    forgetGate = new Promise((resolve) => {
      forget = resolve;
    });
    try {
      show();
      expect(await screen.findByText("user 1")).toBeInTheDocument();
      noteBrowserPushEndpoint();
      await act(async () => {});
      const posts = logoutPosts;
      await act(async () => {
        screen.getByRole("button", { name: "out" }).click();
      });
      expect(await screen.findByText("nobody")).toBeInTheDocument();
      expect(logoutPosts - posts).toBe(0);
      expect(localStorage.getItem("projects:logout-pending")).not.toBeNull();
      await act(async () => forget());
      await waitFor(() =>
        expect({ forgotten, posts: logoutPosts - posts }).toEqual({
          forgotten: [subscription.endpoint],
          posts: 1,
        }),
      );
    } finally {
      forgetGate = null;
      if (own) Object.defineProperty(navigator, "serviceWorker", own);
      else Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });
});
