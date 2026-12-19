// NOTE: fazer-ai/projects#1302. The file card wraps its long lines by default, and the viewer turns it
// off and on from the card. The layout itself (what scrolls, where the scrollbar sits) is measured in a
// real browser by the round's verifier; here is what the card decides.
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
import { MeContext } from "@/client/contexts/MeContext";
import { resetForgeConnections } from "@/client/lib/forgeConnections";
import type { ForgeDirectory } from "@/shared/forge-files";
import { stubLocalStorage } from "../../utils/stub-storage";
import { installFakeApi, reply } from "../utils/fakeApi";

const DIRECTORY: ForgeDirectory = {
  github: { origin: "https://github.com" },
  forgejo: [],
};

const LONG = "C".repeat(400);

function file(path: string, markdown: boolean, content: string) {
  return {
    status: "ok",
    forge: "github",
    label: "GitHub",
    owner: "equipe",
    repo: "video",
    ref: "main",
    path,
    markdown,
    content,
    webUrl: `https://github.com/equipe/video/blob/main/${path}`,
  };
}

let restore: (() => void) | undefined;

function fake(answer: unknown) {
  const api = installFakeApi({
    "GET /api/forges": () =>
      reply(200, {
        forges: [
          {
            forge: "github",
            kind: "github",
            label: "GitHub",
            origin: "https://github.com",
            connected: true,
            login: "ana",
            needsReconnect: false,
          },
        ],
      }),
    "GET /api/forges/file": () => reply(200, answer),
  });
  restore = api.restore;
}

function renderAs(userId: string, markdown: string) {
  const me = { user: { id: userId } } as never;
  return render(
    <MeContext.Provider
      value={{ me, timezone: "UTC", refresh: async () => undefined }}
    >
      <MemoryRouter initialEntries={["/t/12"]}>
        <TooltipProvider>
          <ForgeDirectoryContext.Provider value={DIRECTORY}>
            <MarkdownView markdown={markdown} />
          </ForgeDirectoryContext.Provider>
        </TooltipProvider>
      </MemoryRouter>
    </MeContext.Provider>,
  );
}

const wrapStates = () =>
  [...document.querySelectorAll("[data-forge-file-wrap]")].map((el) =>
    el.getAttribute("data-forge-file-wrap"),
  );

const toggles = () => screen.getAllByRole("button", { name: "Wrap lines" });

const observer = globalThis.IntersectionObserver;

beforeEach(() => {
  resetForgeConnections();
  localStorage.clear();
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver =
    undefined;
});

afterEach(() => {
  cleanup();
  globalThis.IntersectionObserver = observer;
  restore?.();
  restore = undefined;
});

const TWO_LINKS =
  "[a](https://github.com/equipe/video/blob/main/a.ts)\n\n[b](https://github.com/equipe/video/blob/main/b.ts)";

describe("wrapping long lines in a file card", () => {
  test("is on by default, and turning it off on one card turns it off on every card", async () => {
    fake(file("a.ts", false, `${LONG}\nshort`));
    renderAs("1", TWO_LINKS);
    await waitFor(() => expect(wrapStates()).toEqual(["on", "on"]));
    for (const toggle of toggles())
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const first = toggles()[0];
    if (!first) throw new Error("no toggle");
    fireEvent.click(first);
    await waitFor(() => expect(wrapStates()).toEqual(["off", "off"]));
    for (const toggle of toggles())
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
    const again = toggles()[1];
    if (!again) throw new Error("no toggle");
    fireEvent.click(again);
    await waitFor(() => expect(wrapStates()).toEqual(["on", "on"]));
  });

  test("is remembered for the same person and not for another one on the same browser", async () => {
    fake(file("a.ts", false, LONG));
    const LINK = "[a](https://github.com/equipe/video/blob/main/a.ts)";
    renderAs("1", LINK);
    await waitFor(() => expect(wrapStates()).toEqual(["on"]));
    fireEvent.click(toggles()[0] as HTMLElement);
    await waitFor(() => expect(wrapStates()).toEqual(["off"]));
    cleanup();
    resetForgeConnections();
    renderAs("1", LINK);
    await waitFor(() => expect(wrapStates()).toEqual(["off"]));
    cleanup();
    resetForgeConnections();
    renderAs("2", LINK);
    await waitFor(() => expect(wrapStates()).toEqual(["on"]));
  });

  test("still toggles when the browser refuses to store the choice", async () => {
    const undoSet = stubLocalStorage("setItem", () => {
      throw new Error("blocked");
    });
    const undoGet = stubLocalStorage("getItem", () => {
      throw new Error("blocked");
    });
    try {
      fake(file("a.ts", false, LONG));
      renderAs("3", "[a](https://github.com/equipe/video/blob/main/a.ts)");
      await waitFor(() => expect(wrapStates()).toEqual(["on"]));
      fireEvent.click(toggles()[0] as HTMLElement);
      await waitFor(() => expect(wrapStates()).toEqual(["off"]));
    } finally {
      undoSet();
      undoGet();
    }
  });

  test("turns back on when only writing failed, once removing the choice works", async () => {
    const undoSet = stubLocalStorage("setItem", () => {
      throw new Error("full");
    });
    try {
      fake(file("a.ts", false, LONG));
      renderAs("5", "[a](https://github.com/equipe/video/blob/main/a.ts)");
      await waitFor(() => expect(wrapStates()).toEqual(["on"]));
      fireEvent.click(toggles()[0] as HTMLElement);
      await waitFor(() => expect(wrapStates()).toEqual(["off"]));
      fireEvent.click(toggles()[0] as HTMLElement);
      await waitFor(() => expect(wrapStates()).toEqual(["on"]));
    } finally {
      undoSet();
    }
  });

  test("wraps fenced code in a formatted markdown file, and only inside the card", async () => {
    fake(file("notes.md", true, `# Title\n\n\`\`\`\n${LONG}\n\`\`\``));
    const { container } = renderAs(
      "4",
      `\`\`\`\n${LONG}\n\`\`\`\n\n[r](https://github.com/equipe/video/blob/main/notes.md)`,
    );
    await waitFor(() => expect(wrapStates()).toEqual(["on"]));
    const pres = [...container.querySelectorAll("pre")];
    const inCard = pres.filter((pre) => pre.closest("[data-forge-file-card]"));
    const outside = pres.filter(
      (pre) => !pre.closest("[data-forge-file-card]"),
    );
    expect(inCard.length).toBe(1);
    expect(outside.length).toBe(1);
    expect(
      inCard[0]
        ?.closest("[data-forge-file-wrap]")
        ?.getAttribute("data-forge-file-wrap"),
    ).toBe("on");
    expect(outside[0]?.closest("[data-forge-file-wrap]")).toBeNull();
    fireEvent.click(toggles()[0] as HTMLElement);
    await waitFor(() => expect(wrapStates()).toEqual(["off"]));
  });
});
