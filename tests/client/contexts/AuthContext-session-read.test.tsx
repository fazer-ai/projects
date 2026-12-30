/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#1548. The server extends the session on `/auth/me`, so a page nobody reloads has
// to read it again when the person comes back to it, and a hidden one must not keep the session alive.
type Answer = {
  data: { user: unknown } | null;
  error: unknown;
  response?: Response;
};
const signedIn: Answer = {
  data: { user: { id: "1", email: "ana@example.com" } },
  error: null,
};
let answer: Answer = signedIn;
const get = mock(async () => answer);
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: { me: { get }, logout: { post: async () => ({ data: {} }) } },
    },
  },
});

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");

function Who() {
  return <p>who {useAuth().user?.id ?? "nobody"}</p>;
}

let hidden = false;
const ownHidden = Object.getOwnPropertyDescriptor(document, "hidden");
afterAll(() => {
  if (ownHidden) Object.defineProperty(document, "hidden", ownHidden);
  else Reflect.deleteProperty(document, "hidden");
});
const show = (visible: boolean) =>
  act(async () => {
    hidden = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  });
const HOUR = 60 * 60 * 1000;

async function open() {
  render(
    <ThemeProvider>
      <AuthProvider>
        <Who />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("who 1")).toBeInTheDocument();
  // NOTE: the text is on screen before the effect that listens for the person coming back has run.
  await act(async () => {});
  get.mockClear();
}

describe("an open page reads the session again (#1548)", () => {
  beforeEach(async () => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    hidden = false;
    answer = signedIn;
    await open();
  });
  afterEach(() => {
    setSystemTime();
    cleanup();
    localStorage.clear();
  });

  test("on the way back after a while, not on every glance, and never while hidden", async () => {
    await show(false);
    await show(true);
    expect(get).toHaveBeenCalledTimes(0);

    setSystemTime(new Date(Date.now() + 2 * HOUR));
    await show(false);
    expect(get).toHaveBeenCalledTimes(0);
    await show(true);
    expect(get).toHaveBeenCalledTimes(1);
    await show(true);
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("a read the server fails keeps the person signed in and is tried at the next return", async () => {
    setSystemTime(new Date(Date.now() + 2 * HOUR));
    answer = { data: null, error: { status: 503 } };
    await show(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.getByText("who 1")).toBeInTheDocument();
    await show(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  test("a page opened in the background reads when it is first shown", async () => {
    cleanup();
    hidden = true;
    await open();
    await show(true);
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("an answer from the offline copy is not a read: the next return tries again", async () => {
    setSystemTime(new Date(Date.now() + 2 * HOUR));
    answer = {
      ...signedIn,
      response: new Response(null, { headers: { "X-Offline-Cached-At": "1" } }),
    };
    await show(true);
    answer = signedIn;
    await show(true);
    await show(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  test("a page opened from the offline copy reads when the person comes back", async () => {
    cleanup();
    answer = {
      ...signedIn,
      response: new Response(null, { headers: { "X-Offline-Cached-At": "1" } }),
    };
    await open();
    answer = signedIn;
    await show(true);
    await show(true);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
