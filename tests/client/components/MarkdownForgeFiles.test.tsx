/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { MarkdownView } from "@/client/components/MarkdownView";
import { ForgeDirectoryContext } from "@/client/contexts/AuthContext";
import {
  resetForgeConnections,
  useForgeConnections,
} from "@/client/lib/forgeConnections";
import { claimOfflineUser } from "@/client/lib/offlineCache";
import { setPageOrganizationSlugForTests } from "@/client/lib/pageOrganization";
import type { ForgeDirectory } from "@/shared/forge-files";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). A link to a file on a configured forge keeps its
// anchor and gets a card under it; with the viewer's account connected the file shows inside the
// card, read once, and without it the card invites to connect and reads nothing.

const DIRECTORY: ForgeDirectory = {
  github: { origin: "https://github.com" },
  forgejo: [],
};

const connection = (connected: boolean) => ({
  forges: [
    {
      forge: "github",
      kind: "github",
      label: "GitHub",
      origin: "https://github.com",
      connected,
      login: connected ? "ana" : null,
      needsReconnect: false,
    },
  ],
});

function renderMarkdown(
  markdown: string,
  directory = DIRECTORY,
  entry = "/t/12",
) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <TooltipProvider>
        <ForgeDirectoryContext.Provider value={directory}>
          <MarkdownView markdown={markdown} />
        </ForgeDirectoryContext.Provider>
      </TooltipProvider>
    </MemoryRouter>,
  );
}

function lineTexts(): string[][] {
  return [...document.querySelectorAll("[data-forge-file-text] > div")].map(
    (row) => [...row.children].map((cell) => cell.textContent ?? ""),
  );
}

let calls: FakeCall[];
let restore: () => void;

function fake(connected: boolean, file: unknown) {
  const api = installFakeApi({
    "GET /api/forges": () => reply(200, connection(connected)),
    "GET /api/forges/file": () => reply(200, file),
  });
  calls = api.calls;
  restore = api.restore;
}

// NOTE: the card reads its file once it comes into view; the test DOM lays nothing out, so its
// IntersectionObserver never reports one. Without the observer the card counts as in view.
const observer = globalThis.IntersectionObserver;

beforeEach(() => {
  resetForgeConnections();
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver =
    undefined;
});

afterEach(() => {
  cleanup();
  globalThis.IntersectionObserver = observer;
  setPageOrganizationSlugForTests(null);
  restore?.();
});

const LINK =
  "[Roteiro](https://github.com/equipe/video/blob/main/docs/roteiro.md#L2)";

describe("a forge file link", () => {
  test("keeps its link and shows the markdown inside the card, read once, without raw HTML", async () => {
    fake(true, {
      status: "ok",
      forge: "github",
      label: "GitHub",
      owner: "equipe",
      repo: "video",
      ref: "main",
      path: "docs/roteiro.md",
      markdown: true,
      content: "# Cena um\n\n**forte** <mark>ensaio</mark>",
      webUrl: "https://github.com/equipe/video/blob/main/docs/roteiro.md",
    });
    const { container } = renderMarkdown(LINK);
    const anchor = screen.getByRole("link", { name: "Roteiro" });
    expect(anchor.getAttribute("href")).toBe(
      "https://github.com/equipe/video/blob/main/docs/roteiro.md#L2",
    );
    const card = container.querySelector("[data-forge-file-card]");
    expect(card?.textContent).toContain("equipe/video");
    expect(card?.textContent).toContain("docs/roteiro.md");
    expect(card?.textContent).toContain("Line 2");
    // NOTE: a link to a line opens on the source; the formatted view is one click away.
    fireEvent.click(await screen.findByRole("radio", { name: "Formatted" }));
    expect(
      await screen.findByRole("heading", { name: "Cena um" }),
    ).toBeTruthy();
    // NOTE: the card is a block, so the paragraph holding its link is not a `p` (a `p` cannot hold it).
    expect(card?.closest("p")).toBeNull();
    expect(screen.getByText("forte").tagName).toBe("STRONG");
    expect(document.querySelector("mark")).toBeNull();
    const reads = calls.filter((c) => c.path === "/api/forges/file");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.query.get("url")).toBe(
      "https://github.com/equipe/video/blob/main/docs/roteiro.md",
    );
  });

  test("a text file shows as written with its line numbers, and a line range shows only those lines", async () => {
    fake(true, {
      status: "ok",
      forge: "github",
      label: "GitHub",
      owner: "equipe",
      repo: "video",
      ref: "main",
      path: "notas.txt",
      markdown: false,
      content: "linha  um\n**literal**\nterceira\n",
      webUrl: "https://github.com/equipe/video/blob/main/notas.txt",
    });
    renderMarkdown("https://github.com/equipe/video/blob/main/notas.txt");
    await waitFor(() =>
      expect(lineTexts()).toEqual([
        ["1", "linha  um"],
        ["2", "**literal**"],
        ["3", "terceira"],
      ]),
    );
    cleanup();
    renderMarkdown("https://github.com/equipe/video/blob/main/notas.txt#L2-L3");
    await waitFor(() =>
      expect(lineTexts()).toEqual([
        ["2", "**literal**"],
        ["3", "terceira"],
      ]),
    );
  });

  test("a markdown file reads formatted, switches to its source, and a line range opens on the source", async () => {
    fake(true, {
      status: "ok",
      forge: "github",
      label: "GitHub",
      owner: "equipe",
      repo: "video",
      ref: "main",
      path: "docs/roteiro.md",
      markdown: true,
      content: "# Cena um\n\ntexto",
      webUrl: "https://github.com/equipe/video/blob/main/docs/roteiro.md",
    });
    renderMarkdown("https://github.com/equipe/video/blob/main/docs/roteiro.md");
    expect(
      await screen.findByRole("heading", { name: "Cena um" }),
    ).toBeTruthy();
    expect(document.querySelector("[data-forge-file-text]")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Source" }));
    await waitFor(() =>
      expect(lineTexts()).toEqual([
        ["1", "# Cena um"],
        ["2", " "],
        ["3", "texto"],
      ]),
    );
    expect(screen.queryByRole("heading", { name: "Cena um" })).toBeNull();
    cleanup();
    renderMarkdown(LINK);
    await waitFor(() => expect(lineTexts()).toEqual([["2", " "]]));
    expect(
      (screen.getByRole("radio", { name: "Source" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
  });

  test("expanding shows the same card with the whole file in a dialog, the range marked", async () => {
    fake(true, {
      status: "ok",
      forge: "github",
      label: "GitHub",
      owner: "equipe",
      repo: "video",
      ref: "main",
      path: "notas.txt",
      markdown: false,
      content: "um\ndois\ntres",
      webUrl: "https://github.com/equipe/video/blob/main/notas.txt",
    });
    renderMarkdown("https://github.com/equipe/video/blob/main/notas.txt#L2");
    fireEvent.click(await screen.findByRole("button", { name: "Expand" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("equipe/video");
    expect(dialog.textContent).toContain("Line 2");
    const rows = [...dialog.querySelectorAll("[data-forge-file-text] > div")];
    expect(rows.map((r) => r.lastElementChild?.textContent)).toEqual([
      "um",
      "dois",
      "tres",
    ]);
    expect(rows.map((r) => r.className.includes("bg-accent-soft"))).toEqual([
      false,
      true,
      false,
    ]);
  });

  test("without a connection the card invites to connect, back to this page", async () => {
    fake(false, { status: "notConnected" });
    renderMarkdown(LINK);
    const invite = await screen.findByRole("link", {
      name: "Connect GitHub",
    });
    expect(invite.getAttribute("href")).toBe(
      "/api/forges/github/connect?returnTo=%2Ft%2F12",
    );
    expect(
      screen.getByText("Connect your GitHub account to view this file here."),
    ).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/forges/file")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Expand" })).toBeNull();
  });

  test("inside an organization the way back keeps its slug and the comment it started from", async () => {
    setPageOrganizationSlugForTests("acme");
    fake(false, { status: "notConnected" });
    renderMarkdown(LINK, DIRECTORY, "/t/12#comment-7");
    const invite = await screen.findByRole("link", {
      name: "Connect GitHub",
    });
    expect(invite.getAttribute("href")).toBe(
      `/api/forges/github/connect?returnTo=${encodeURIComponent("/acme/t/12#comment-7")}`,
    );
  });

  test("a folder, an unconfigured forge and a server with no forge get no card", () => {
    fake(true, {});
    const { container } = renderMarkdown(
      "https://github.com/equipe/video/tree/main/docs https://codeberg.org/a/b/src/branch/main/x.md",
    );
    expect(container.querySelector("[data-forge-file-card]")).toBeNull();
    cleanup();
    const none = renderMarkdown(LINK, { github: null, forgejo: [] });
    expect(none.container.querySelector("[data-forge-file-card]")).toBeNull();
  });

  test("a refused read says why and keeps the way out to the forge", async () => {
    fake(true, {
      status: "noAccess",
      forge: "github",
      label: "GitHub",
      webUrl: "https://github.com/equipe/video/blob/main/docs/roteiro.md",
    });
    renderMarkdown(LINK);
    expect(
      await screen.findByText(
        "Your account does not have access to this file.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open on GitHub" })).toBeTruthy();
  });
});

describe("the connected accounts", () => {
  test("are read again for whoever signs in next, and an answer for the one who left is dropped", async () => {
    let answer = connection(true);
    let release: (() => void) | null = null;
    const api = installFakeApi({
      "GET /api/forges": () =>
        new Promise((resolve) => {
          const value = answer;
          release = () => resolve(reply(200, value));
        }),
    });
    calls = api.calls;
    restore = api.restore;
    claimOfflineUser("ana");
    function Login() {
      const state = useForgeConnections(true);
      return (
        <span>
          {state.status === "ready" ? (state.forges[0]?.login ?? "-") : "…"}
        </span>
      );
    }
    render(<Login />);
    await waitFor(() => expect(release).not.toBeNull());
    const anasAnswer = release as unknown as () => void;
    release = null;
    answer = connection(false);
    claimOfflineUser("bia");
    anasAnswer();
    await waitFor(() => expect(release).not.toBeNull());
    (release as unknown as () => void)();
    await screen.findByText("-");
    expect(screen.queryByText("ana")).toBeNull();
  });
});

describe("a shown file", () => {
  test("is read again for whoever signs in next, and the one who left never shows", async () => {
    let reader = "ana";
    const api = installFakeApi({
      "GET /api/forges": () => reply(200, connection(true)),
      "GET /api/forges/file": () =>
        reply(200, {
          status: "ok",
          forge: "github",
          label: "GitHub",
          owner: "equipe",
          repo: "video",
          ref: "main",
          path: "docs/roteiro.md",
          markdown: true,
          content: `arquivo de ${reader}`,
          size: 10,
        }),
    });
    calls = api.calls;
    restore = api.restore;
    claimOfflineUser("ana");
    renderMarkdown(LINK);
    await screen.findByText("arquivo de ana");
    reader = "bia";
    claimOfflineUser("bia");
    await screen.findByText("arquivo de bia");
    expect(screen.queryByText("arquivo de ana")).toBeNull();
  });
});
