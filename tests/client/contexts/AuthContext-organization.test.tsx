/// <reference lib="dom" />

import { afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#647 (S4c). The organization a pasted address is matched against comes
// from /auth/me, and a sign-in as someone else drops the last one's until the next answer lands, so
// a link is never read in the previous person's organization.
let meAnswer: unknown = { user: null };
const me = { get: async () => ({ data: meAnswer, error: null }) };

await stubModule("@/client/lib/api", {
  api: { api: { auth: { me, logout: { post: async () => ({ data: {} }) } } } },
});

const { AuthProvider, useAuth, useSessionOrganization } = await import(
  "@/client/contexts/AuthContext"
);
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const {
  organizationIdOfSlug,
  rememberOrganizations,
  resetOrganizationDirectoryForTests,
  setPageOrganizationSlugForTests,
} = await import("@/client/lib/pageOrganization");

function Probe() {
  const { login, user } = useAuth();
  const organization = useSessionOrganization();
  return (
    <>
      <p>{user ? `user ${user.id}` : "nobody"}</p>
      <p>organization {JSON.stringify(organization)}</p>
      <button
        type="button"
        onClick={() => login({ id: "2", email: "b@example.com" } as never)}
      >
        in
      </button>
    </>
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  // NOTE: tests replace the /auth/me answer; the next one starts from the default, whatever the
  // order the files' tests run in.
  meAnswer = { user: null };
  me.get = async () => ({ data: meAnswer, error: null });
  // NOTE: the organizations the answers named stay in the page's directory otherwise, and a later
  // file's logout would drop their stores too.
  resetOrganizationDirectoryForTests();
});

test("the session's organization is the one /auth/me names, and a sign-in drops it until the reread brings it back", async () => {
  let release: () => void = () => {};
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "owner" },
  };
  render(
    <ThemeProvider>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(
    await screen.findByText('organization {"id":"1","slug":"org"}'),
  ).toBeInTheDocument();
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answered = { ...(meAnswer as object) };
  meAnswer = answered;
  me.get = async () => {
    await gate;
    return { data: answered, error: null };
  };
  await act(async () => {
    screen.getByText("in").click();
  });
  expect(screen.getByText("organization null")).toBeInTheDocument();
  release();
  expect(
    await screen.findByText('organization {"id":"1","slug":"org"}'),
  ).toBeInTheDocument();
});

test("an answer with no slug names no organization", async () => {
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: null, role: "owner" },
  };
  me.get = async () => ({ data: meAnswer, error: null });
  render(
    <ThemeProvider>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("user 1")).toBeInTheDocument();
  expect(screen.getByText("organization null")).toBeInTheDocument();
});

// NOTE: fazer-ai/projects#649 (Codex r1 on #771). Removed from the page's organization while the
// page is open: the session stays, the page says it found no organization, and the switcher no
// longer lists the one that was lost.
test("losing the page's organization keeps the session and shows it as not found", async () => {
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member" },
      { id: "7", slug: "acme", name: "Acme", role: "owner" },
    ],
  };
  me.get = async () => ({ data: meAnswer, error: null });
  function Lost() {
    const { user, organizationNotFound, organizations } = useAuth();
    return (
      <p>
        {user ? `user ${user.id}` : "nobody"} lost{" "}
        {String(organizationNotFound)}{" "}
        {organizations.map((o) => o.slug).join(",")}
      </p>
    );
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <Lost />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(
    await screen.findByText("user 1 lost false org,acme"),
  ).toBeInTheDocument();
  // NOTE: what the server answers once the person is out of organization 1 (Codex r13 on #771:
  // the loss reads /auth/me again).
  const removed = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: null },
    organizations: [{ id: "7", slug: "acme", name: "Acme", role: "owner" }],
    organizationNotFound: true,
  };
  me.get = async () => ({ data: removed, error: null });
  // NOTE: fazer-ai/projects#654 (Codex r5 on #1015). The lost organization's bug report draft goes too.
  localStorage.setItem("bug-report-draft:1@1", '{"description":"in Org"}');
  await act(async () => {
    window.dispatchEvent(new CustomEvent("organization:lost"));
  });
  expect(await screen.findByText("user 1 lost true acme")).toBeInTheDocument();
  expect(localStorage.getItem("bug-report-draft:1@1")).toBeNull();
});

// NOTE: fazer-ai/projects#654 (Codex r6 on #1015). Removed while the tab was closed, the page learns
// it only from the session's live read: the draft of the member it names, for the page's own
// organization, goes then, and another account's stays.
test("a live read that the page's organization is not the person's drops their draft for it", async () => {
  localStorage.setItem("bug-report-draft:1@1", '{"description":"in Org"}');
  localStorage.setItem("bug-report-draft:2@1", '{"description":"Bia in Org"}');
  localStorage.setItem("bug-report-draft:1@7", '{"description":"in Acme"}');
  try {
    meAnswer = {
      user: { id: "1", email: "a@example.com" },
      organization: { id: "7", slug: "acme", role: "owner" },
      organizations: [{ id: "7", slug: "acme", name: "Acme", role: "owner" }],
      organizationNotFound: true,
    };
    me.get = async () => ({ data: meAnswer, error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {});
    expect(localStorage.getItem("bug-report-draft:1@1")).toBeNull();
    // NOTE: the fallback organization the answer acts in keeps its draft.
    expect(localStorage.getItem("bug-report-draft:1@7")).not.toBeNull();
    expect(localStorage.getItem("bug-report-draft:2@1")).not.toBeNull();
  } finally {
    localStorage.removeItem("bug-report-draft:2@1");
    localStorage.removeItem("bug-report-draft:1@7");
  }
});

// NOTE: Codex r6 on #771. An answer from before the list (a server mid-deploy, a copy kept before
// S6) names the session's organization only: the person is in that one, not in none.
test("an answer with no organization list keeps the session's organization as the person's", async () => {
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
  };
  me.get = async () => ({ data: meAnswer, error: null });
  function List() {
    const { user, organizations } = useAuth();
    return (
      <p>
        {user ? "in" : "out"}:{organizations.map((o) => o.slug).join(",")}
      </p>
    );
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <List />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("in:org")).toBeInTheDocument();
});

// NOTE: Codex r9 on #771. After a sign-in the organizations arrive with the reread of /auth/me; while
// it runs the list is `loading`, a failed read leaves it `failed` rather than an empty answer, and a
// retry that lands makes it `loaded`.
test("the organizations a sign-in brings are loading until the reread lands, and failed when it does not", async () => {
  meAnswer = { user: null };
  me.get = async () => ({ data: meAnswer, error: null });
  function Load() {
    const { login, organizationsLoad, organizations, loadSignInMethods } =
      useAuth();
    return (
      <>
        <p>
          load {organizationsLoad} {organizations.map((o) => o.slug).join(",")}
        </p>
        <button
          type="button"
          onClick={() => login({ id: "2", email: "b@example.com" } as never)}
        >
          in
        </button>
        <button type="button" onClick={() => void loadSignInMethods()}>
          again
        </button>
      </>
    );
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <Load />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("load loaded")).toBeInTheDocument();
  me.get = async () => ({
    data: null as never,
    error: { status: 503 } as never,
  });
  await act(async () => {
    screen.getByText("in").click();
  });
  expect(await screen.findByText("load failed")).toBeInTheDocument();
  me.get = async () => ({
    data: {
      user: { id: "2", email: "b@example.com" },
      organization: { id: "7", slug: "acme", role: "member" },
      organizations: [{ id: "7", slug: "acme", name: "Acme", role: "member" }],
    },
    error: null,
  });
  await act(async () => {
    screen.getByText("again").click();
  });
  expect(await screen.findByText("load loaded acme")).toBeInTheDocument();
});

// NOTE: Codex r11 on #771. A read of /auth/me answered before the removal and landing after the loss
// is dropped: applied, it would bring the organization back, and the loss is handled once per page.
test("an /auth/me answer in flight when the organization is lost does not bring it back", async () => {
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member" },
      { id: "7", slug: "acme", name: "Acme", role: "owner" },
    ],
  };
  me.get = async () => ({ data: meAnswer, error: null });
  function Lost() {
    const { organizationNotFound, organizations, refresh } = useAuth();
    return (
      <>
        <p>
          lost {String(organizationNotFound)}{" "}
          {organizations.map((o) => o.slug).join(",")}
        </p>
        <button type="button" onClick={() => void refresh()}>
          reread
        </button>
      </>
    );
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <Lost />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("lost false org,acme")).toBeInTheDocument();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const before = meAnswer;
  me.get = async () => {
    await gate;
    return { data: before, error: null };
  };
  await act(async () => {
    screen.getByText("reread").click();
  });
  // NOTE: what the server answers once the person is out of organization 1 (Codex r13 on #771:
  // the loss reads /auth/me again).
  const removed = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: null },
    organizations: [{ id: "7", slug: "acme", name: "Acme", role: "owner" }],
    organizationNotFound: true,
  };
  me.get = async () => ({ data: removed, error: null });
  await act(async () => {
    window.dispatchEvent(new CustomEvent("organization:lost"));
  });
  expect(screen.getByText("lost true acme")).toBeInTheDocument();
  await act(async () => {
    release();
    await gate;
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(screen.getByText("lost true acme")).toBeInTheDocument();
});

// NOTE: Codex r13 on #771. Signed in under a slug the person is not in, a refusal can arrive before the
// sign-in's /auth/me read: that read is dropped with the loss, and a new one brings the person's
// organizations anyway.
test("a loss announced before the sign-in's read lands still ends with the person's organizations", async () => {
  meAnswer = { user: null };
  me.get = async () => ({ data: meAnswer, error: null });
  function Load() {
    const { login, organizationsLoad, organizations, organizationNotFound } =
      useAuth();
    return (
      <>
        <p>
          load {organizationsLoad} {String(organizationNotFound)}{" "}
          {organizations.map((o) => o.slug).join(",")}
        </p>
        <button
          type="button"
          onClick={() => login({ id: "2", email: "b@example.com" } as never)}
        >
          in
        </button>
      </>
    );
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <Load />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("load loaded false")).toBeInTheDocument();
  const answer = {
    user: { id: "2", email: "b@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [{ id: "7", slug: "acme", name: "Acme", role: "member" }],
    organizationNotFound: true,
  };
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  me.get = async () => {
    await gate;
    return { data: answer, error: null };
  };
  await act(async () => {
    screen.getByText("in").click();
  });
  await act(async () => {
    window.dispatchEvent(new CustomEvent("organization:lost"));
  });
  await act(async () => {
    release();
    await gate;
  });
  expect(await screen.findByText("load loaded true acme")).toBeInTheDocument();
});

// NOTE: fazer-ai/projects#851 (Codex r1 on #864). The page's slug names another organization by now:
// the page forgets the slug and opens again at it, once, keeping the session and every offline copy.
test("a moved organization reloads the page once, with its slug forgotten and the session kept", async () => {
  setPageOrganizationSlugForTests("acme");
  rememberOrganizations([{ id: "7", slug: "acme" }]);
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "7", slug: "acme", role: "member" },
    organizations: [{ id: "7", slug: "acme", name: "Acme", role: "member" }],
  };
  const reload = spyOn(window.location, "reload").mockImplementation(() => {});
  const lost = { count: 0 };
  const onLost = () => {
    lost.count += 1;
  };
  window.addEventListener("organization:lost", onLost);
  try {
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("organization:moved"));
      window.dispatchEvent(new CustomEvent("organization:moved"));
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(organizationIdOfSlug("acme")).toBeNull();
    expect(lost.count).toBe(0);
    expect(screen.getByText("user 1")).toBeInTheDocument();
  } finally {
    reload.mockRestore();
    window.removeEventListener("organization:lost", onLost);
    setPageOrganizationSlugForTests(null);
  }
});

// NOTE: fazer-ai/projects#887. The instance operator suspends the page's organization while it is open:
// the session stays, the page draws the suspension notice at once, the switcher keeps the
// organization (marked), and the support address comes with the session's answer.
test("a suspension announced while the page is open keeps the session and marks the organization", async () => {
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
      { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: false },
    ],
    supportEmail: "help@example.com",
  };
  me.get = async () => ({ data: meAnswer, error: null });
  function Suspended() {
    const { user, organizationSuspended, organizations, supportEmail } =
      useAuth();
    return (
      <p>
        {user ? `user ${user.id}` : "nobody"} suspended{" "}
        {String(organizationSuspended)}{" "}
        {organizations.map((o) => `${o.slug}:${o.suspended}`).join(",")}{" "}
        {supportEmail}
      </p>
    );
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <Suspended />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(
    await screen.findByText(
      "user 1 suspended false org:false,acme:false help@example.com",
    ),
  ).toBeInTheDocument();
  const after = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    supportEmail: "help@example.com",
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended: true },
      { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: false },
    ],
    organizationSuspended: true,
  };
  // NOTE: Codex r1 on #895. A refusal naming another organization (the consent screen asks in the one
  // its link names) marks that one in the switcher and leaves the page's organization as it is. The
  // session read again (Codex r32) says the same.
  me.get = async () => ({
    data: {
      ...(meAnswer as Record<string, unknown>),
      organizations: [
        { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
    },
    error: null,
  });
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("organization:suspended", {
        detail: { organizationId: "7" },
      }),
    );
  });
  expect(
    await screen.findByText(
      "user 1 suspended false org:false,acme:true help@example.com",
    ),
  ).toBeInTheDocument();
  me.get = async () => ({ data: after, error: null });
  await act(async () => {
    window.dispatchEvent(new CustomEvent("organization:suspended"));
  });
  expect(
    await screen.findByText(
      "user 1 suspended true org:true,acme:false help@example.com",
    ),
  ).toBeInTheDocument();
});

// NOTE: fazer-ai/projects#887 (Codex r1 on #895). The membership list says another organization of the
// person's is suspended: its offline copy goes, so the page opened at it offline never boots from a
// copy kept before the suspension. The page's own organization keeps its copy.
test("the offline copy of another organization the list reports suspended is dropped, the page's kept", async () => {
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
  try {
    await setOfflineUser("1");
    localStorage.setItem("bug-report-draft:1@7", '{"description":"in Acme"}');
    localStorage.setItem("bug-report-draft:1@1", '{"description":"in Org"}');
    meAnswer = {
      user: { id: "1", email: "a@example.com" },
      organization: { id: "1", slug: "org", role: "member" },
      organizations: [
        { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
    };
    me.get = async () => ({ data: meAnswer, error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {});
    expect(dropped).toContain("1~o7");
    expect(dropped).not.toContain("1");
    // NOTE: fazer-ai/projects#654 (Codex r3 on #1015). The bug report draft kept for the suspended
    // organization goes with its copy, the page's stays.
    expect(localStorage.getItem("bug-report-draft:1@7")).toBeNull();
    expect(localStorage.getItem("bug-report-draft:1@1")).not.toBeNull();
  } finally {
    localStorage.removeItem("bug-report-draft:1@1");
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: fazer-ai/projects#654 (Codex r4 on #1015). The drafts a suspension drops are the member's the
// answer names, not the shared offline owner's: with no offline owner recorded (IndexedDB off), the
// suspended organization's draft still goes, and another account's draft stays.
test("a suspension drops the bug report draft of the member the answer names", async () => {
  localStorage.setItem("bug-report-draft:1@7", '{"description":"in Acme"}');
  localStorage.setItem("bug-report-draft:2@7", '{"description":"Bia in Acme"}');
  try {
    meAnswer = {
      user: { id: "1", email: "a@example.com" },
      organization: { id: "1", slug: "org", role: "member" },
      organizations: [
        { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
    };
    me.get = async () => ({ data: meAnswer, error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {});
    expect(localStorage.getItem("bug-report-draft:1@7")).toBeNull();
    expect(localStorage.getItem("bug-report-draft:2@7")).not.toBeNull();
  } finally {
    localStorage.removeItem("bug-report-draft:2@7");
  }
});

// NOTE: Codex r29 on #895. Another tab saw Acme active in a read sent after this one (a reactivation
// landed in between, and it may have queued writes there since): this older answer's suspension drops
// nothing. A read sent after that sighting drops it as before.
test("a suspension read sent before another tab saw the organization active drops nothing", async () => {
  const { setAnswerStoreForTests, setOfflineUser, noteOrganizationActive } =
    await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  try {
    await setOfflineUser("1");
    meAnswer = {
      user: { id: "1", email: "a@example.com" },
      organization: { id: "1", slug: "org", role: "member" },
      organizations: [
        { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
    };
    let answer: (value: { data: unknown; error: null }) => void = () => {};
    me.get = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    // NOTE: the sighting is stamped later than any send this test makes.
    noteOrganizationActive("7", Date.now() + 60_000);
    await act(async () => {
      answer({ data: meAnswer, error: null });
    });
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {});
    expect(dropped).not.toContain("1~o7");
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r29 on #895. A suspension refusal that names no organization reads the session again and
// does not latch the page's organization.
test("an unnamed suspension refusal rereads the session instead of suspending the page", async () => {
  let reads = 0;
  meAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
    ],
    organizationSuspended: false,
  };
  me.get = async () => {
    reads += 1;
    return { data: meAnswer, error: null };
  };
  let suspended = null as boolean | null;
  function SuspendedProbe() {
    suspended = useAuth().organizationSuspended;
    return null;
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <Probe />
        <SuspendedProbe />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("user 1")).toBeInTheDocument();
  const before = reads;
  await act(async () => {
    window.dispatchEvent(new CustomEvent("organization:suspension-unnamed"));
  });
  await waitFor(() => expect(reads).toBe(before + 1));
  expect(suspended).toBe(false);
});

// NOTE: Codex r2 on #895. A copy of /auth/me served offline may name a suspension lifted since: it marks
// the switcher and drops nothing, since another organization's newer copy may hold unsent writes. A live
// refusal naming another organization drops that one's copy, never the page's.
test("a kept /auth/me drops no other organization's copy, a live refusal of another organization drops it", async () => {
  const { setAnswerStoreForTests, setOfflineUser, OFFLINE_CACHED_HEADER } =
    await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  try {
    await setOfflineUser("1");
    meAnswer = {
      user: { id: "1", email: "a@example.com" },
      organization: { id: "1", slug: "org", role: "member" },
      organizations: [
        { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
    };
    me.get = async () =>
      ({
        data: meAnswer,
        error: null,
        response: new Response(null, {
          headers: { [OFFLINE_CACHED_HEADER]: "2026-11-20T12:00:00.000Z" },
        }),
      }) as never;
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {});
    expect(dropped).toEqual([]);
    // NOTE: Codex r32 on #895. The refusal drops nothing by itself: the session read again, live, does.
    me.get = async () => ({ data: meAnswer, error: null });
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("organization:suspended", {
          detail: { organizationId: "7" },
        }),
      );
    });
    await waitFor(() => expect(dropped).toEqual(["1~o7"]));
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r3 on #895. The page's organization suspended since its copy was kept may learn it only from
// the live /auth/me at boot, with no screen mounted to be refused later: its copy goes then. And once a
// live answer said so, a copy of /auth/me kept offline does not lift the notice; a live one does.
test("a live boot into a suspended organization drops its copy, and only a live answer lifts the notice", async () => {
  const { setAnswerStoreForTests, setOfflineUser, OFFLINE_CACHED_HEADER } =
    await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  const answer = (suspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended },
    ],
    organizationSuspended: suspended,
  });
  function Notice() {
    const { user, organizationSuspended, refresh } = useAuth();
    return (
      <>
        <p>
          {user ? `user ${user.id}` : "nobody"} suspended{" "}
          {String(organizationSuspended)}
        </p>
        <button type="button" onClick={() => void refresh()}>
          reread
        </button>
      </>
    );
  }
  try {
    await setOfflineUser("1");
    localStorage.setItem("bug-report-draft:1@1", '{"description":"in Org"}');
    me.get = async () => ({ data: answer(true), error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Notice />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(
      await screen.findByText("user 1 suspended true"),
    ).toBeInTheDocument();
    await waitFor(() => expect(dropped).toContain("1"));
    // NOTE: fazer-ai/projects#654 (Codex r3 on #1015). The page's bug report draft goes with its copy.
    await waitFor(() =>
      expect(localStorage.getItem("bug-report-draft:1@1")).toBeNull(),
    );
    me.get = async () =>
      ({
        data: answer(false),
        error: null,
        response: new Response(null, {
          headers: { [OFFLINE_CACHED_HEADER]: "2026-11-20T12:00:00.000Z" },
        }),
      }) as never;
    await act(async () => {
      screen.getByRole("button", { name: "reread" }).click();
    });
    expect(screen.getByText("user 1 suspended true")).toBeInTheDocument();
    me.get = async () => ({ data: answer(false), error: null });
    await act(async () => {
      screen.getByRole("button", { name: "reread" }).click();
    });
    expect(
      await screen.findByText("user 1 suspended false"),
    ).toBeInTheDocument();
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r30 on #895. A live suspension of the page's organization whose drop a newer sighting held
// back keeps the drop owed: the next live confirmation, once no sighting is newer, drops the copy.
test("a page drop held back by a newer sighting is done by the next live confirmation", async () => {
  const { setAnswerStoreForTests, setOfflineUser, noteOrganizationActive } =
    await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  const suspendedAnswer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended: true },
    ],
    organizationSuspended: true,
  };
  function Notice() {
    const { user, organizationSuspended, refresh } = useAuth();
    return (
      <>
        <p>
          {user ? `user ${user.id}` : "nobody"} suspended{" "}
          {String(organizationSuspended)}
        </p>
        <button type="button" onClick={() => void refresh()}>
          reread
        </button>
      </>
    );
  }
  try {
    await setOfflineUser("1");
    noteOrganizationActive("1", Date.now() + 60_000);
    me.get = async () => ({ data: suspendedAnswer, error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Notice />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(
      await screen.findByText("user 1 suspended true"),
    ).toBeInTheDocument();
    await act(async () => {});
    expect(dropped).not.toContain("1");
    // NOTE: Codex r31 on #895. Nor are the other tabs told of a suspension the sighting supersedes.
    expect(localStorage.getItem("@app:organization-suspended")).toBeNull();
    localStorage.removeItem("@app:organization-active-seen:1~1");
    await act(async () => {
      screen.getByRole("button", { name: "reread" }).click();
    });
    await waitFor(() => expect(dropped).toContain("1"));
    expect(localStorage.getItem("@app:organization-suspended")).toContain(
      '"orgId":"1"',
    );
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r31 on #895. A membership without the `suspended` field (a replica from before #887) is
// not a sighting: only an explicit `false` is noted.
test("only an explicit suspended: false is noted as seen active", async () => {
  const { setOfflineUser } = await import("@/client/lib/offlineCache");
  try {
    await setOfflineUser("1");
    meAnswer = {
      user: { id: "1", email: "a@example.com" },
      organization: { id: "1", slug: "org", role: "member" },
      organizations: [
        { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
        { id: "7", slug: "acme", name: "Acme", role: "owner" },
      ],
    };
    me.get = async () => ({ data: meAnswer, error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {});
    expect(
      localStorage.getItem("@app:organization-active-seen:1~1"),
    ).not.toBeNull();
    expect(
      localStorage.getItem("@app:organization-active-seen:1~7"),
    ).toBeNull();
  } finally {
    await setOfflineUser(null);
  }
});

// NOTE: Codex r30 and r32 on #895. A refusal of another organization drops nothing itself: the session
// read again does, unless a read sent after it saw that organization active.
test("a refusal of another organization drops its copy only through a live reread with no newer sighting", async () => {
  const { setAnswerStoreForTests, setOfflineUser, noteOrganizationActive } =
    await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  const answer = (acmeSuspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
      {
        id: "7",
        slug: "acme",
        name: "Acme",
        role: "owner",
        suspended: acmeSuspended,
      },
    ],
  });
  const refuse = () =>
    act(async () => {
      window.dispatchEvent(
        new CustomEvent("organization:suspended", {
          detail: { organizationId: "7" },
        }),
      );
    });
  try {
    await setOfflineUser("1");
    me.get = async () => ({ data: answer(false), error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await act(async () => {});
    me.get = async () => ({ data: answer(true), error: null });
    noteOrganizationActive("7", Date.now() + 60_000);
    await refuse();
    await act(async () => {});
    expect(dropped).not.toContain("1~o7");
    localStorage.removeItem("@app:organization-active-seen:1~7");
    await refuse();
    await waitFor(() => expect(dropped).toContain("1~o7"));
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r4 on #895. An answer that does not carry `organizationSuspended` (a replica from before
// #887, mid-deploy) does not lift a known suspension. Another tab of the same person that found this
// page's organization suspended tells this one through `localStorage`, and it draws the notice.
test("a known suspension survives an answer without the field, and another tab's signal draws the notice", async () => {
  const {
    setAnswerStoreForTests,
    setOfflineUser,
    ORGANIZATION_SUSPENDED_SIGNAL,
  } = await import("@/client/lib/offlineCache");
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async () => {},
  });
  const base = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended: false },
    ],
  };
  function Notice() {
    const { user, organizationSuspended, refresh } = useAuth();
    return (
      <>
        <p>
          {user ? `user ${user.id}` : "nobody"} suspended{" "}
          {String(organizationSuspended)}
        </p>
        <button type="button" onClick={() => void refresh()}>
          reread
        </button>
      </>
    );
  }
  try {
    await setOfflineUser("1");
    me.get = async () => ({
      data: { ...base, organizationSuspended: false },
      error: null,
    });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Notice />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(
      await screen.findByText("user 1 suspended false"),
    ).toBeInTheDocument();
    // NOTE: another tab of person 1 found organization 1 suspended. The reread the notice starts reaches
    // a replica that does not carry the field.
    me.get = async () => ({ data: base, error: null });
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ORGANIZATION_SUSPENDED_SIGNAL,
          newValue: JSON.stringify({ user: "1", orgId: "1", at: 1 }),
        }),
      );
    });
    expect(screen.getByText("user 1 suspended true")).toBeInTheDocument();
    await act(async () => {
      screen.getByRole("button", { name: "reread" }).click();
    });
    expect(screen.getByText("user 1 suspended true")).toBeInTheDocument();
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r5 on #895. A tab that learns its own organization is suspended tells the person's other
// tabs, so a second tab open at it stops writing to its store now.
test("a page that learns its organization is suspended tells the other tabs", async () => {
  const {
    setAnswerStoreForTests,
    setOfflineUser,
    ORGANIZATION_SUSPENDED_SIGNAL,
  } = await import("@/client/lib/offlineCache");
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async () => {},
  });
  try {
    await setOfflineUser("1");
    me.get = async () => ({
      data: {
        user: { id: "1", email: "a@example.com" },
        organization: { id: "1", slug: "org", role: "member" },
        organizations: [
          {
            id: "1",
            slug: "org",
            name: "Org",
            role: "member",
            suspended: false,
          },
        ],
        organizationSuspended: false,
      },
      error: null,
    });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    expect(localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL)).toBeNull();
    // NOTE: Codex r32 on #895. Told once the session read again confirms it.
    me.get = async () => ({
      data: {
        user: { id: "1", email: "a@example.com" },
        organization: { id: "1", slug: "org", role: "member" },
        organizations: [
          {
            id: "1",
            slug: "org",
            name: "Org",
            role: "member",
            suspended: true,
          },
        ],
        organizationSuspended: true,
      },
      error: null,
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("organization:suspended"));
    });
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL) ?? "{}"),
      ).toMatchObject({ user: "1", orgId: "1" }),
    );
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r6 on #895. Another tab's signal landing while the boot read is in flight: the boot still
// signs the person in, so the notice shows instead of the sign-in screen, and its answer, older than
// the signal, does not lift the suspension.
test("a suspension signal during the boot read keeps the session and the notice", async () => {
  const {
    setAnswerStoreForTests,
    setOfflineUser,
    ORGANIZATION_SUSPENDED_SIGNAL,
  } = await import("@/client/lib/offlineCache");
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async () => {},
  });
  const answer = (suspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended },
    ],
    organizationSuspended: suspended,
  });
  function Notice() {
    const { user, organizationSuspended } = useAuth();
    return (
      <p>
        {user ? `user ${user.id}` : "nobody"} suspended{" "}
        {String(organizationSuspended)}
      </p>
    );
  }
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  try {
    await setOfflineUser("1");
    // NOTE: the boot read answers from before the suspension; every read after it, after.
    me.get = async () => {
      reads += 1;
      if (reads === 1) {
        await gate;
        return { data: answer(false), error: null };
      }
      return { data: answer(true), error: null };
    };
    render(
      <ThemeProvider>
        <AuthProvider>
          <Notice />
        </AuthProvider>
      </ThemeProvider>,
    );
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ORGANIZATION_SUSPENDED_SIGNAL,
          newValue: JSON.stringify({ user: "1", orgId: "1", at: 1 }),
        }),
      );
    });
    await act(async () => {
      release();
    });
    expect(
      await screen.findByText("user 1 suspended true"),
    ).toBeInTheDocument();
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r7 on #895. `recheck` reports whether the server itself answered: a saved copy or a
// failure is inconclusive, so the notice never says "still suspended" on it.
test("recheck reports what the server itself said of the organization", async () => {
  const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
  const answer = {
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended: true },
    ],
    organizationSuspended: true,
  };
  let outcome = "";
  function Recheck() {
    const { user, recheck } = useAuth();
    return (
      <>
        <p>{user ? `user ${user.id}` : "nobody"}</p>
        <button
          type="button"
          onClick={() => void recheck().then((value) => (outcome = value))}
        >
          recheck
        </button>
      </>
    );
  }
  me.get = async () => ({ data: answer, error: null });
  render(
    <ThemeProvider>
      <AuthProvider>
        <Recheck />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("user 1")).toBeInTheDocument();
  await act(async () => {
    screen.getByRole("button", { name: "recheck" }).click();
  });
  await waitFor(() => expect(outcome).toBe("suspended"));
  // NOTE: Codex r8 on #895. A live answer without the field (a replica from before #887) says nothing.
  me.get = async () => ({
    data: { ...answer, organizationSuspended: undefined },
    error: null,
  });
  outcome = "";
  await act(async () => {
    screen.getByRole("button", { name: "recheck" }).click();
  });
  await waitFor(() => expect(outcome).toBe("inconclusive"));
  me.get = async () => ({
    data: { ...answer, organizationSuspended: false },
    error: null,
  });
  outcome = "";
  await act(async () => {
    screen.getByRole("button", { name: "recheck" }).click();
  });
  await waitFor(() => expect(outcome).toBe("active"));
  me.get = async () =>
    ({
      data: answer,
      error: null,
      response: new Response(null, {
        headers: { [OFFLINE_CACHED_HEADER]: "2026-11-20T12:00:00.000Z" },
      }),
    }) as never;
  outcome = "";
  await act(async () => {
    screen.getByRole("button", { name: "recheck" }).click();
  });
  await waitFor(() => expect(outcome).toBe("inconclusive"));
  me.get = async () => {
    throw new Error("offline");
  };
  outcome = "";
  await act(async () => {
    screen.getByRole("button", { name: "recheck" }).click();
  });
  await waitFor(() => expect(outcome).toBe("inconclusive"));
});

// NOTE: Codex r8 on #895. Another tab's signal may arrive late, after a reactivation, while a third tab
// writes to the same store again: the store is dropped only once the live reread confirms the
// suspension.
test("another tab's suspension signal drops the store only when the live reread confirms it", async () => {
  const {
    setAnswerStoreForTests,
    setOfflineUser,
    ORGANIZATION_SUSPENDED_SIGNAL,
  } = await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  const answer = (suspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended },
    ],
    organizationSuspended: suspended,
  });
  function Notice() {
    const { user, organizationSuspended } = useAuth();
    return (
      <p>
        {user ? `user ${user.id}` : "nobody"} suspended{" "}
        {String(organizationSuspended)}
      </p>
    );
  }
  const signal = () =>
    act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ORGANIZATION_SUSPENDED_SIGNAL,
          newValue: JSON.stringify({ user: "1", orgId: "1", at: 1 }),
        }),
      );
    });
  try {
    await setOfflineUser("1");
    me.get = async () => ({ data: answer(false), error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Notice />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(
      await screen.findByText("user 1 suspended false"),
    ).toBeInTheDocument();
    // NOTE: a late signal: the organization is active again.
    await signal();
    expect(
      await screen.findByText("user 1 suspended false"),
    ).toBeInTheDocument();
    expect(dropped).toEqual([]);
    // NOTE: Codex r32 on #895 (replacing r11). With the reread failing, not even this tab's own refusal
    // drops the store: it may be as old as the signal. The drop stays owed for a live answer.
    me.get = async () => {
      throw new Error("offline");
    };
    await signal();
    expect(
      await screen.findByText("user 1 suspended true"),
    ).toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("organization:suspended"));
    });
    await act(async () => {});
    expect(dropped).toEqual([]);
    // NOTE: a signal the live reread confirms.
    me.get = async () => ({ data: answer(true), error: null });
    await signal();
    expect(
      await screen.findByText("user 1 suspended true"),
    ).toBeInTheDocument();
    await waitFor(() => expect(dropped).toContain("1"));
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r33 on #895. A drop confirmed for another tab's signal is not sent back: two tabs at the
// same organization would otherwise wake each other for as long as both stay open.
test("a signal's confirmed drop is not announced back to the other tabs", async () => {
  const {
    setAnswerStoreForTests,
    setOfflineUser,
    ORGANIZATION_SUSPENDED_SIGNAL,
  } = await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  const answer = (suspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended },
    ],
    organizationSuspended: suspended,
  });
  try {
    await setOfflineUser("1");
    me.get = async () => ({ data: answer(false), error: null });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    me.get = async () => ({ data: answer(true), error: null });
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ORGANIZATION_SUSPENDED_SIGNAL,
          newValue: JSON.stringify({ user: "1", orgId: "1", at: 1 }),
        }),
      );
    });
    await waitFor(() => expect(dropped).toContain("1"));
    expect(localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL)).toBeNull();
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r16 on #895. A sign-in drops the last account's organizations and its suspension at once:
// the next person never sees the previous one's notice or organization names.
test("a sign-in drops the last account's suspension and organizations until its own list lands", async () => {
  me.get = async () => ({
    data: {
      user: { id: "1", email: "a@example.com" },
      organization: { id: "1", slug: "org", role: "member" },
      organizations: [
        { id: "1", slug: "org", name: "Org", role: "member", suspended: true },
      ],
      organizationSuspended: true,
    },
    error: null,
  });
  function Probe2() {
    const { user, login, organizationSuspended, organizations } = useAuth();
    return (
      <>
        <p>
          {user ? `user ${user.id}` : "nobody"} suspended{" "}
          {String(organizationSuspended)} orgs {organizations.length}
        </p>
        <button
          type="button"
          onClick={() => login({ id: "2", email: "b@example.com" } as never)}
        >
          in
        </button>
      </>
    );
  }
  render(
    <ThemeProvider>
      <AuthProvider>
        <Probe2 />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(
    await screen.findByText("user 1 suspended true orgs 1"),
  ).toBeInTheDocument();
  me.get = () => new Promise(() => {});
  await act(async () => {
    screen.getByText("in").click();
  });
  expect(screen.getByText("user 2 suspended false orgs 0")).toBeInTheDocument();
});

// NOTE: Codex r17 on #895. Two reads of the session in flight: the older one, answering last, does not
// lift the suspension the newer one found.
test("an older session read answering last does not lift a newer read's suspension", async () => {
  const answer = (suspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended },
    ],
    organizationSuspended: suspended,
  });
  function Reader() {
    const { user, organizationSuspended, loadSignInMethods } = useAuth();
    return (
      <>
        <p>
          {user ? `user ${user.id}` : "nobody"} suspended{" "}
          {String(organizationSuspended)}
        </p>
        <button type="button" onClick={() => void loadSignInMethods()}>
          read
        </button>
      </>
    );
  }
  me.get = async () => ({ data: answer(false), error: null });
  render(
    <ThemeProvider>
      <AuthProvider>
        <Reader />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("user 1 suspended false")).toBeInTheDocument();
  let releaseOld: () => void = () => {};
  const old = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  me.get = async () => {
    await old;
    return { data: answer(false), error: null };
  };
  await act(async () => {
    screen.getByRole("button", { name: "read" }).click();
  });
  me.get = async () => ({ data: answer(true), error: null });
  await act(async () => {
    screen.getByRole("button", { name: "read" }).click();
  });
  expect(await screen.findByText("user 1 suspended true")).toBeInTheDocument();
  await act(async () => {
    releaseOld();
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByText("user 1 suspended true")).toBeInTheDocument();
});

// NOTE: Codex r18 on #895. And the other way: an older read saying suspended, answering after a newer
// one that said active, does not close the workspace.
test("an older session read answering last does not suspend after a newer read said active", async () => {
  const answer = (suspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended },
    ],
    organizationSuspended: suspended,
  });
  function Reader() {
    const { user, organizationSuspended, loadSignInMethods } = useAuth();
    return (
      <>
        <p>
          {user ? `user ${user.id}` : "nobody"} suspended{" "}
          {String(organizationSuspended)}
        </p>
        <button type="button" onClick={() => void loadSignInMethods()}>
          read
        </button>
      </>
    );
  }
  me.get = async () => ({ data: answer(false), error: null });
  render(
    <ThemeProvider>
      <AuthProvider>
        <Reader />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("user 1 suspended false")).toBeInTheDocument();
  let releaseOld: () => void = () => {};
  const old = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  me.get = async () => {
    await old;
    return { data: answer(true), error: null };
  };
  await act(async () => {
    screen.getByRole("button", { name: "read" }).click();
  });
  me.get = async () => ({ data: answer(false), error: null });
  await act(async () => {
    screen.getByRole("button", { name: "read" }).click();
  });
  await act(async () => {
    releaseOld();
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByText("user 1 suspended false")).toBeInTheDocument();
});

// NOTE: Codex r21 on #895. Another tab's signal about another organization marks it in the switcher and
// drops nothing here.
test("another tab's signal about another organization marks it and drops nothing", async () => {
  const {
    setAnswerStoreForTests,
    setOfflineUser,
    ORGANIZATION_SUSPENDED_SIGNAL,
  } = await import("@/client/lib/offlineCache");
  const dropped: string[] = [];
  setAnswerStoreForTests({
    get: async () => undefined,
    put: async () => {},
    drop: async (user) => {
      dropped.push(user);
    },
  });
  function Marks() {
    const { organizations, organizationSuspended } = useAuth();
    return (
      <p>
        {organizations
          .map((o) => `${o.slug}:${o.suspended ? "s" : "a"}`)
          .join(",")}{" "}
        page {String(organizationSuspended)}
      </p>
    );
  }
  try {
    await setOfflineUser("1");
    me.get = async () => ({
      data: {
        user: { id: "1", email: "a@example.com" },
        organization: { id: "1", slug: "org", role: "member" },
        organizations: [
          {
            id: "1",
            slug: "org",
            name: "Org",
            role: "member",
            suspended: false,
          },
          {
            id: "2",
            slug: "outra",
            name: "Outra",
            role: "member",
            suspended: false,
          },
        ],
        organizationSuspended: false,
      },
      error: null,
    });
    render(
      <ThemeProvider>
        <AuthProvider>
          <Marks />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(
      await screen.findByText("org:a,outra:a page false"),
    ).toBeInTheDocument();
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ORGANIZATION_SUSPENDED_SIGNAL,
          newValue: JSON.stringify({ user: "1", orgId: "2", at: 1 }),
        }),
      );
    });
    expect(screen.getByText("org:a,outra:s page false")).toBeInTheDocument();
    expect(dropped).toEqual([]);
  } finally {
    await setOfflineUser(null);
    setAnswerStoreForTests(null);
  }
});

// NOTE: Codex r24 on #895. Nor a saved copy, answering after a newer live read said active.
test("an older saved copy answering last does not suspend after a newer live read said active", async () => {
  const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
  const answer = (suspended: boolean) => ({
    user: { id: "1", email: "a@example.com" },
    organization: { id: "1", slug: "org", role: "member" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member", suspended },
    ],
    organizationSuspended: suspended,
  });
  function Reader() {
    const { user, organizationSuspended, loadSignInMethods } = useAuth();
    return (
      <>
        <p>
          {user ? `user ${user.id}` : "nobody"} suspended{" "}
          {String(organizationSuspended)}
        </p>
        <button type="button" onClick={() => void loadSignInMethods()}>
          read
        </button>
      </>
    );
  }
  me.get = async () => ({ data: answer(false), error: null });
  render(
    <ThemeProvider>
      <AuthProvider>
        <Reader />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("user 1 suspended false")).toBeInTheDocument();
  let releaseOld: () => void = () => {};
  const old = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  me.get = async () => {
    await old;
    return {
      data: answer(true),
      error: null,
      response: new Response(null, {
        headers: { [OFFLINE_CACHED_HEADER]: "2026-11-20T12:00:00.000Z" },
      }),
    } as never;
  };
  await act(async () => {
    screen.getByRole("button", { name: "read" }).click();
  });
  me.get = async () => ({ data: answer(false), error: null });
  await act(async () => {
    screen.getByRole("button", { name: "read" }).click();
  });
  await act(async () => {
    releaseOld();
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByText("user 1 suspended false")).toBeInTheDocument();
});
