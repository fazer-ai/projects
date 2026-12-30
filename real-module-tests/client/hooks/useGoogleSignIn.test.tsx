/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

const mockLogin = mock((_: unknown) => {});

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ login: mockLogin }),
});

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
});

interface GoogleUser {
  id: string;
  email: string | null;
  name: string | null;
  role: string;
}

const mockGooglePost = mock(
  async (_body: { credential: string; setupToken?: string }) =>
    ({ data: null, error: null }) as {
      data: { user: GoogleUser } | null;
      error: { value?: { error?: string; code?: string } } | null;
    },
);

const mockGoogleCodePost = mock(
  async (
    _body: { code: string; setupToken?: string },
    _options?: { headers?: Record<string, string> },
  ) =>
    ({ data: null, error: null }) as {
      data: { user: GoogleUser } | null;
      error: { value?: { error?: string; code?: string } } | null;
    },
);

await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        google: { post: mockGooglePost, code: { post: mockGoogleCodePost } },
      },
    },
  },
});

const { useGoogleSignIn } = await import("@/client/hooks/useGoogleSignIn");
const { resolveSafeRedirect } = await import("@/client/lib/safeRedirect");

const USER: GoogleUser = {
  id: "u1",
  email: "a@example.com",
  name: "A",
  role: "USER",
};

// Drives the real hook (not stubbed, unlike LoginPage.test.tsx) so its own
// post-login navigation is under test, not just what callers pass it.
function Harness({ redirectTo }: { redirectTo?: string }) {
  const { signIn } = useGoogleSignIn({ onError: () => {}, redirectTo });
  return (
    <button type="button" onClick={() => void signIn("credential")}>
      Sign in with Google
    </button>
  );
}

// A "Go back" button proves push vs. replace: with `replace: true` the /login
// entry is gone from history, so one Back from here lands on whatever came
// before it (Home in the test below), not back on the login form.
function TaskPage() {
  const navigate = useNavigate();
  return (
    <div>
      Task page
      <button type="button" onClick={() => navigate(-1)}>
        Go back
      </button>
    </div>
  );
}

function renderAt(
  path: string | string[],
  redirectTo?: string,
  initialIndex?: number,
) {
  return render(
    <MemoryRouter
      initialEntries={Array.isArray(path) ? path : [path]}
      initialIndex={initialIndex}
    >
      <Routes>
        <Route path="/login" element={<Harness redirectTo={redirectTo} />} />
        <Route path="/t/:id" element={<TaskPage />} />
        <Route path="/" element={<div>Home page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

// Mirrors LoginPage's own composition (`?redirect=` -> resolveSafeRedirect ->
// useGoogleSignIn's redirectTo) with the real function on both ends, so a
// malicious `?redirect=` is proven to never reach the real hook's `navigate`
// call, not just to be dropped by a mock LoginPage.test.tsx captures. This
// sidesteps rendering the real <GoogleSignInButton>, which needs the GSI
// script and never renders under jsdom/happy-dom (see LoginPage.test.tsx);
// the button click is the only part standing in for it.
function LoginHarness() {
  const [searchParams] = useSearchParams();
  const redirectTo =
    resolveSafeRedirect(searchParams.get("redirect"), window.location.origin) ??
    "/";
  const { signIn } = useGoogleSignIn({ onError: () => {}, redirectTo });
  return (
    <button type="button" onClick={() => void signIn("credential")}>
      Sign in with Google
    </button>
  );
}

// Reports the full landed location (path + query + hash), so the deep-link
// case can assert the whole destination survived, not just the route match.
function LocationTaskPage() {
  const location = useLocation();
  return (
    <div>
      Task page
      <div data-testid="location">
        {location.pathname + location.search + location.hash}
      </div>
    </div>
  );
}

function renderLoginAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<LoginHarness />} />
        <Route path="/t/:id" element={<LocationTaskPage />} />
        <Route path="/" element={<div>Home page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function clickSignIn() {
  await act(async () => {
    fireEvent.click(screen.getByText("Sign in with Google"));
    await mockGooglePost.mock.results.at(-1)?.value;
  });
}

describe("useGoogleSignIn", () => {
  beforeEach(() => {
    // NOTE: happy-dom defaults to an opaque `about:blank` origin
    // (`window.location.origin === "null"`), but LoginHarness resolves
    // `?redirect=` against the real origin, same as LoginPage itself.
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL("http://localhost/login");
    mockLogin.mockClear();
    mockGooglePost.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  test("defaults to / when no redirectTo is given", async () => {
    mockGooglePost.mockResolvedValueOnce({ data: { user: USER }, error: null });
    renderAt("/login");

    await clickSignIn();

    await waitFor(() => {
      expect(screen.getByText("Home page")).toBeDefined();
    });
    expect(mockLogin).toHaveBeenCalledWith(USER);
  });

  test("navigates to the given redirectTo on success", async () => {
    mockGooglePost.mockResolvedValueOnce({ data: { user: USER }, error: null });
    renderAt("/login", "/t/42");

    await clickSignIn();

    await waitFor(() => {
      expect(screen.getByText("Task page")).toBeDefined();
    });
  });

  test("replaces the login entry, so Back after sign-in does not return to /login", async () => {
    mockGooglePost.mockResolvedValueOnce({ data: { user: USER }, error: null });
    renderAt(["/", "/login"], "/t/42", 1);

    await clickSignIn();
    await waitFor(() => {
      expect(screen.getByText("Task page")).toBeDefined();
    });

    fireEvent.click(screen.getByText("Go back"));

    await waitFor(() => {
      expect(screen.getByText("Home page")).toBeDefined();
    });
  });

  test("navigates to the full internal deep link (path, query and hash) on success", async () => {
    mockGooglePost.mockResolvedValueOnce({ data: { user: USER }, error: null });
    renderLoginAt("/login?redirect=%2Ft%2F42%3Fx%3D1%23h");

    await clickSignIn();

    await waitFor(() => {
      expect(screen.getByText("Task page")).toBeDefined();
    });
    expect(screen.getByTestId("location").textContent).toBe("/t/42?x=1#h");
  });

  test("falls back to / when the redirect param is an external URL", async () => {
    mockGooglePost.mockResolvedValueOnce({ data: { user: USER }, error: null });
    renderLoginAt("/login?redirect=https%3A%2F%2Fevil.example");

    await clickSignIn();

    await waitFor(() => {
      expect(screen.getByText("Home page")).toBeDefined();
    });
  });
});

// NOTE: fazer-ai/projects#239. The code flow lands like the ID-token one, and carries the header the
// server requires on `/auth/google/code` (Google's guidance against CSRF for the popup code flow).
describe("useGoogleSignIn with an authorization code", () => {
  function CodeHarness({ onError }: { onError: (message: string) => void }) {
    const { signInWithCode } = useGoogleSignIn({ onError, redirectTo: "/t/7" });
    return (
      <button
        type="button"
        onClick={() => void signInWithCode("4/code", "setup-token")}
      >
        Continue with Google
      </button>
    );
  }

  const renderCode = (onError: (message: string) => void = () => {}) =>
    render(
      <MemoryRouter initialEntries={["/login"]}>
        <Routes>
          <Route path="/login" element={<CodeHarness onError={onError} />} />
          <Route path="/t/:id" element={<div>Task page</div>} />
        </Routes>
      </MemoryRouter>,
    );

  const click = async () => {
    await act(async () => {
      fireEvent.click(screen.getByText("Continue with Google"));
      await mockGoogleCodePost.mock.results.at(-1)?.value;
    });
  };

  beforeEach(() => {
    mockLogin.mockClear();
    mockGooglePost.mockClear();
    mockGoogleCodePost.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  test("posts the code with the setup token and X-Requested-With, then lands", async () => {
    mockGoogleCodePost.mockResolvedValueOnce({
      data: { user: USER },
      error: null,
    });
    renderCode();

    await click();

    expect(mockGoogleCodePost).toHaveBeenCalledWith(
      { code: "4/code", setupToken: "setup-token" },
      {
        headers: { "x-requested-with": "XmlHttpRequest" },
        fetch: { signal: expect.any(AbortSignal) },
      },
    );
    expect(mockGooglePost).not.toHaveBeenCalled();
    expect(mockLogin).toHaveBeenCalledWith(USER);
    await waitFor(() => {
      expect(screen.getByText("Task page")).toBeDefined();
    });
  });

  test("a refusal reaches onError with the server's message and code", async () => {
    mockGoogleCodePost.mockResolvedValueOnce({
      data: null,
      error: { value: { error: "Refused", code: "invalid_setup_token" } },
    });
    const onError = mock((_message: string, _code?: string) => {});
    renderCode(onError);

    await click();

    expect(onError).toHaveBeenCalledWith("Refused", "invalid_setup_token");
    expect(mockLogin).not.toHaveBeenCalled();
  });
});
