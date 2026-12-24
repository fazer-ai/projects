/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Paragraph, Root } from "mdast";
import { type ReactNode, useEffect, useRef } from "react";
import { MemoryRouter, useLocation, useNavigationType } from "react-router";
import {
  MarkdownView,
  remarkMentions,
  safeMarkdownUrl,
} from "@/client/components/MarkdownView";
import {
  Modal,
  type ModalController,
  useRequestClose,
} from "@/client/components/Modal";
import {
  TaskNavigationProvider,
  useTaskNavigation,
} from "@/client/lib/taskLinks";
import { autolinkLiteralStats } from "@/shared/autolinkLiteral";
import { extractMentionHandles } from "@/shared/markdown";
import { growthRatio, LINEAR_GROWTH } from "@/tests/utils/growth";

// Every attack below is asserted twice: nothing executable reached the DOM, AND the text the author
// typed is still visible. A renderer that silently drops the input would pass the first half.
function renderMarkdown(markdown: string, mentionHandles?: string[]) {
  return render(
    <MarkdownView markdown={markdown} mentionHandles={mentionHandles} />,
  );
}

// NOTE: the preload registers happy-dom on `about:blank`, against which no relative URL resolves.
// The policy is about what a real page would open, so the file runs on an http origin.
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

describe("MarkdownView", () => {
  // NOTE: before EACH test, not once: clicking a same-origin link that is not a task's address hands
  // it to happy-dom's navigation, which leaves the window on `about:blank`, and under `--randomize`
  // the tests after it would resolve every relative link against that (fazer-ai/projects#120).
  beforeEach(() => happyDom().setURL("http://localhost:3000/"));
  afterAll(() => happyDom().setURL("about:blank"));
  afterEach(() => cleanup());

  test("renders markdown as elements", () => {
    const { container } = renderMarkdown(
      "# Title\n\n**bold** and _it_\n\n- one\n- two\n\n`code`",
    );
    expect(container.querySelector("h1")?.textContent).toBe("Title");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("em")?.textContent).toBe("it");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("code")?.textContent).toBe("code");
  });

  test("pathological blockquote nesting shows as plain text instead of crashing (round 28 review)", () => {
    // NOTE: `react-markdown`/`remark-gfm` (this component's own pipeline) recurses per nesting level
    // the same way `shared/markdown.ts`'s own `fromMarkdown` call does, and neither bounds it: this
    // EXACT input (r16's repro, 49,995 characters, comfortably inside the API's 50,000-character
    // description limit) crashed this component with `RangeError: Maximum call stack size exceeded`
    // before `markdownTooComplexToRender` gated it. The raw text must still be visible (never
    // silently dropped), just not run through the real parse.
    const input = `${"> ".repeat(24_995)}@lucas`;
    const { container } = renderMarkdown(input);
    expect(container.textContent).toContain("@lucas");
    expect(container.querySelector("blockquote")).toBeNull();
  });

  // NOTE: round 37 review, finding 2. `".".repeat(50_000)` -- the description-length ceiling itself,
  // no `>`, list marker, `[` or `*`/`_`/`~` anywhere -- sails straight past every
  // `markdownTooComplexToRender` guard and DOES go through the real parse (unlike the blockquote
  // test above). `remark-gfm` bundled the quadratic autolink-literal resolver `shared/markdown.ts`'s
  // own `GFM_MDAST_EXTENSIONS` deliberately excludes (r23's repro, same input), which measured
  // ~900ms here before `remarkGfmSafe` replaced it; without it, rendering this input costs no more
  // than any other GFM feature. What is asserted is how the cost grows up to that ceiling (CPU time
  // at 6,250 and 200,000 periods, `growthRatio`), not a budget in milliseconds, which failed on a
  // loaded machine (fazer-ai/projects#96): the linear render grows about 32 times, the quadratic
  // resolver about 1,024.
  test("a pathological run of plain periods (the r23/autolink-literal shape) renders in linear time", () => {
    const input = ".".repeat(50_000);
    const { container } = renderMarkdown(input);
    expect(container.textContent).toContain(input);
    cleanup();
    const ratio = growthRatio((n) => {
      renderMarkdown(".".repeat(n));
      cleanup();
    }, 6_250);
    expect(ratio).toBeGreaterThan(LINEAR_GROWTH.min);
    expect(ratio).toBeLessThan(LINEAR_GROWTH.max);
  });

  test("renders GFM tables, strikethrough and task lists", () => {
    const { container } = renderMarkdown(
      "| a | b |\n| - | - |\n| 1 | 2 |\n\n~~gone~~\n\n- [x] done\n- [ ] open",
    );
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("del")?.textContent).toBe("gone");
    const boxes = container.querySelectorAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    expect((boxes[0] as HTMLInputElement).checked).toBe(true);
  });

  // NOTE: fazer-ai/projects#454. A box is a real checkbox named by its item, read-only unless the view
  // can tick it, and a click names the item as this markdown has it.
  test("a task list box is read-only without onToggleChecklist, and named by its item's text", () => {
    renderMarkdown("- [ ] revisar **contrato**\n- [x] enviar");
    const first = screen.getByRole("checkbox", { name: "revisar contrato" });
    expect(first).toBeDisabled();
    expect(first).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "enviar" })).toBeChecked();
  });

  test("with onToggleChecklist the boxes are enabled, and a click names the item clicked, counted as the parser does", () => {
    const clicked: unknown[] = [];
    render(
      <MarkdownView
        markdown={"- [ ] a\n\n```\n- [ ] no código\n```\n\n> - [X] citado"}
        onToggleChecklist={(item) => clicked.push(item)}
      />,
    );
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(box).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "citado" }));
    expect(clicked).toEqual([
      expect.objectContaining({ index: 1, checked: true, text: "citado" }),
    ]);
  });

  test("an <img onerror> is shown as text, never as an element", () => {
    const { container } = renderMarkdown(
      'before <img src=x onerror="window.__pwned=1"> after',
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(container.textContent).toContain(
      '<img src=x onerror="window.__pwned=1">',
    );
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });

  test("a <script> block is shown as text, never as an element", () => {
    const { container } = renderMarkdown(
      "<script>window.__pwned = 1</script>\n\nhello",
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain(
      "<script>window.__pwned = 1</script>",
    );
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });

  test("an inline event handler in HTML never becomes an attribute", () => {
    const { container } = renderMarkdown(
      '<a href="https://example.com" onclick="alert(1)">x</a>',
    );
    expect(container.querySelector("[onclick]")).toBeNull();
    expect(container.textContent).toContain('onclick="alert(1)"');
  });

  test("a javascript: link loses its href and stays readable", () => {
    const { container } = renderMarkdown("[click me](javascript:alert(1))");
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector('[href^="javascript"]')).toBeNull();
    expect(screen.getByText("click me")).toBeInTheDocument();
  });

  test("obfuscated schemes are refused like the plain one", () => {
    for (const href of [
      "JaVaScRiPt:alert(1)",
      "\u0001javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
    ]) {
      expect(safeMarkdownUrl(href)).toBeUndefined();
    }
  });

  test("a backslash path cannot escape to another origin", () => {
    // Browsers read `/\evil.com` as `//evil.com`, so it has to come out as the external URL it is,
    // never as an in-app path.
    expect(safeMarkdownUrl("/\\evil.example")).toBe("http://evil.example/");
    expect(safeMarkdownUrl("/t/12")).toBe("/t/12");
  });

  test("external links open in a new tab without an opener", () => {
    renderMarkdown("[site](https://fazer.ai)");
    const link = screen.getByRole("link", { name: "site" });
    expect(link).toHaveAttribute("href", "https://fazer.ai/");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  test("same-origin links stay in the app", () => {
    render(
      <MemoryRouter>
        <MarkdownView markdown="[task](/t/12)" />
      </MemoryRouter>,
    );
    const link = screen.getByRole("link", { name: "task" });
    expect(link).toHaveAttribute("href", "/t/12");
    expect(link).not.toHaveAttribute("target");
  });

  test("a bare fragment stays a bare fragment, even on a task panel's own route", () => {
    // NOTE: round 35 review, finding 3. `safeMarkdownUrl` used to resolve `#user-content-fn-1`
    // against the current page, turning it into `/t/12#user-content-fn-1` -- which `matchTaskPath`
    // then read as a link to a task (its `:id` segment has no character class of its own, so it
    // swallows the `#...` suffix), taking a footnote reference through the guarded router
    // navigation instead of a native same-document anchor scroll.
    happyDom().setURL("http://localhost:3000/t/12");
    try {
      expect(safeMarkdownUrl("#user-content-fn-1")).toBe("#user-content-fn-1");
    } finally {
      happyDom().setURL("http://localhost:3000/");
    }
  });

  // NOTE: Codex r9 on #392. `//#note` passes the sanitizer as a path but `URL` reads it as a
  // protocol-relative address with no host: the comment renders it as an ordinary link, no crash.
  test("a same-origin link whose path is `//` renders as an ordinary link instead of crashing", () => {
    render(
      <MemoryRouter initialEntries={["/t/12"]}>
        <MarkdownView markdown="[nota](http://localhost:3000//#note)" />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "nota" })).toBeInTheDocument();
  });

  test("a GFM footnote reference renders as a native same-document anchor, not a task navigation", () => {
    render(
      <MemoryRouter initialEntries={["/t/12"]}>
        <MarkdownView markdown={"Body text.[^1]\n\n[^1]: A note."} />
      </MemoryRouter>,
    );
    const ref = screen.getByRole("link", { name: "1" });
    expect(ref).toHaveAttribute("href", "#user-content-fn-1");
    // NOTE: `GuardedMarkdownLink` only forwards `href`/`className`/`children`, dropping every other
    // prop -- including the `id` remark-gfm generates for the backlink (`#user-content-fnref-1`) to
    // find its way back to. Reaching the plain `<a {...props}>` branch instead is what keeps it.
    expect(ref).toHaveAttribute("id", "user-content-fnref-1");
    const backref = screen.getByRole("link", { name: "Back to reference 1" });
    expect(backref).toHaveAttribute("href", "#user-content-fnref-1");
  });

  // NOTE: Codex r10 on #356. A task link with a query opens the task named by its path (the query
  // names nothing in a task), and `[top](#)` scrolls to the top without touching the address.
  test("a task link with a query opens that task at its place, and # alone scrolls to the top", () => {
    happyDom().setURL("http://localhost:3000/");
    const realScrollTo = window.scrollTo;
    const tops: unknown[] = [];
    window.scrollTo = ((options: unknown) => {
      tops.push(options);
    }) as typeof window.scrollTo;
    const seen: { where: { pathname: string; hash: string } | null } = {
      where: null,
    };
    function Where() {
      seen.where = useLocation();
      return null;
    }
    try {
      render(
        <MemoryRouter initialEntries={["/"]}>
          <MarkdownView
            markdown={"[t](/t/12?utm_source=newsletter#c-4) e [top](#)"}
          />
          <Where />
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByRole("link", { name: "top" }));
      expect(tops).toEqual([{ top: 0 }]);
      expect(seen.where?.pathname).toBe("/");
      fireEvent.click(screen.getByRole("link", { name: "t" }));
      expect(seen.where?.pathname).toBe("/t/12");
      expect(seen.where?.hash).toBe("#c-4");
    } finally {
      window.scrollTo = realScrollTo;
    }
  });

  // NOTE: Codex r8 on #356. A footnote link is taken by the app (no native fragment change), so it
  // does what the browser would: finds the footnote, accented label included (its id is
  // percent-encoded as written), and moves the focus there, and the backlink brings it back.
  test("a footnote link with an accented label reaches its note and moves the focus there, and back", () => {
    const real = Element.prototype.scrollIntoView;
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    } as typeof Element.prototype.scrollIntoView;
    try {
      render(
        <MemoryRouter initialEntries={["/t/12"]}>
          <MarkdownView markdown={"Texto.[^ação]\n\n[^ação]: A nota."} />
        </MemoryRouter>,
      );
      const ref = screen.getByRole("link", { name: "1" });
      fireEvent.click(ref);
      const note = document.activeElement as HTMLElement;
      expect(note.textContent).toContain("A nota.");
      expect(scrolled).toContain(note);
      fireEvent.click(
        screen.getByRole("link", { name: "Back to reference 1" }),
      );
      expect(document.activeElement).toBe(ref);
    } finally {
      Element.prototype.scrollIntoView = real;
    }
  });

  test("a same-origin link that is not a task's own address is left to the browser, not routed as an in-app navigation", () => {
    // NOTE: `href.startsWith("/")` alone matched every same-origin URL, including a static asset or
    // an API path, and routed it through react-router (whose catch-all then redirects to Today)
    // instead of letting the browser request it. Only `/t/:id` is a real in-app link a markdown
    // body renders (round 7 review). A plain click on a link react-router does not own does not
    // trigger the panel's discard guard, unlike an actual task link (see the dirty-panel test
    // below), which is what this asserts without depending on happy-dom's (unimplemented) real
    // navigation.
    const fake = installFakeHistory();
    try {
      function Panel() {
        const controller: ModalController<void> = {
          isOpen: true,
          payload: undefined,
          open: () => {},
          close: () => {},
        };
        return (
          <Modal modal={controller} title="Task" unsavedChanges>
            <MarkdownView markdown="[relatório](/api/docs) e [imagem](/assets/foo.png)" />
          </Modal>
        );
      }
      render(
        <MemoryRouter initialEntries={["/t/3"]}>
          <Panel />
        </MemoryRouter>,
      );
      const apiLink = screen.getByRole("link", { name: "relatório" });
      const assetLink = screen.getByRole("link", { name: "imagem" });
      expect(apiLink).toHaveAttribute("href", "/api/docs");
      expect(assetLink).toHaveAttribute("href", "/assets/foo.png");
      fireEvent.click(apiLink);
      fireEvent.click(assetLink);
      expect(screen.queryByText("Discard changes?")).toBeNull();
    } finally {
      fake.restore();
    }
  });

  // happy-dom does not implement `history.state` (stays null across pushState) and its `back()`
  // dispatches popstate SYNCHRONOUSLY, so the sentinel state machine this depends on is invisible to
  // it: this fake models the only two things that matter, state that survives a push and a `back()`
  // whose popstate lands LATER, on its own `window.history` rather than the real, process-wide one
  // (shared by every other test file in this run). Same technique as `unsavedGuard.test.ts`.
  function installFakeHistory() {
    const stack: unknown[] = [{ route: "previous" }, { route: "current" }];
    let index = 1;
    const fake = {
      get length() {
        return stack.length;
      },
      get state() {
        return stack[index];
      },
      pushState(state: unknown) {
        stack.length = index + 1;
        stack.push(state);
        index += 1;
      },
      replaceState(state: unknown) {
        stack[index] = state;
      },
      back() {
        setTimeout(() => {
          if (index > 0) index -= 1;
          window.dispatchEvent(new Event("popstate"));
        }, 0);
      },
    };
    const original = Object.getOwnPropertyDescriptor(window, "history");
    Object.defineProperty(window, "history", {
      value: fake,
      configurable: true,
      writable: true,
    });
    return {
      restore() {
        if (original) Object.defineProperty(window, "history", original);
      },
    };
  }

  test("an internal link inside a dirty panel asks before navigating away", async () => {
    // NOTE: react-router's own <Link> click handler never runs through the modal's discard guard,
    // so a description or comment rendered inside the panel could navigate straight past an unsaved
    // edit with no confirmation, even though every other exit already asks (round 3 review). The
    // panel's overlay does not help either: the link is INSIDE it, not behind it.
    const fake = installFakeHistory();
    try {
      let location = "";
      function Where() {
        location = useLocation().pathname;
        return null;
      }
      // NOTE: "dirty" tracks being on the ORIGINAL task, exactly like the real panel's own draft
      // state: once the guarded navigation actually lands somewhere else, there is nothing left here
      // to discard, and the guard must not re-arm itself forever over a route it already left.
      function Panel() {
        const dirty = useLocation().pathname === "/t/3";
        const controller: ModalController<void> = {
          isOpen: true,
          payload: undefined,
          open: () => {},
          close: () => {},
        };
        return (
          <Modal modal={controller} title="Task" unsavedChanges={dirty}>
            <MarkdownView markdown="veja a [tarefa relacionada](/t/9)" />
          </Modal>
        );
      }
      render(
        <MemoryRouter initialEntries={["/t/3"]}>
          <Panel />
          <Where />
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole("link", { name: "tarefa relacionada" }));
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
      expect(location).toBe("/t/3");

      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      // NOTE: The navigation waits for the guard's cleanup traversal: the fake's `back()` lands on a
      // timer and the navigation runs on another one after it. A fixed 10ms wait lost that race on a
      // loaded machine (fazer-ai/projects#96); waiting for the location itself does not.
      await waitFor(() => expect(location).toBe("/t/9"));
    } finally {
      fake.restore();
    }
  });

  // NOTE: fazer-ai/projects#574. A project's page, a person's page and a page with a fragment are
  // in-app pages too: a plain link reloaded the whole app past the panel's guard and lost the draft.
  // They go through the guard and PUSH an entry, so Back returns to the panel.
  for (const [label, href, landed] of [
    ["o projeto", "/p/36", "/p/36"],
    ["a Ana", "/pessoas/ana", "/pessoas/ana"],
    ["o comentário", "/p/36#c-4", "/p/36"],
  ] as const) {
    test(`a link to ${href} inside a dirty panel asks first, then pushes the page`, async () => {
      const fake = installFakeHistory();
      try {
        let location = "";
        let navigation = "";
        function Where() {
          location = useLocation().pathname;
          navigation = useNavigationType();
          return null;
        }
        function Panel() {
          const dirty = useLocation().pathname === "/t/3";
          const controller: ModalController<void> = {
            isOpen: true,
            payload: undefined,
            open: () => {},
            close: () => {},
          };
          return (
            <Modal modal={controller} title="Task" unsavedChanges={dirty}>
              <MarkdownView markdown={`veja [${label}](${href})`} />
            </Modal>
          );
        }
        render(
          <MemoryRouter initialEntries={["/t/3"]}>
            <Panel />
            <Where />
          </MemoryRouter>,
        );
        const link = screen.getByRole("link", { name: label });
        expect(link).toHaveAttribute("href", href);
        expect(link).not.toHaveAttribute("target");
        const click = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
        });
        act(() => {
          link.dispatchEvent(click);
        });
        expect(click.defaultPrevented).toBe(true);
        expect(screen.getByText("Discard changes?")).toBeInTheDocument();
        expect(location).toBe("/t/3");
        fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        await waitFor(() => expect(location).toBe(landed));
        expect(navigation).toBe("PUSH");
      } finally {
        fake.restore();
      }
    });
  }

  // NOTE: Codex r1 on #604. A dialog a provider keeps mounted across routes (a project's description
  // editor) closes when its page link leaves, clean or after Discard, instead of staying over the
  // page it went to.
  for (const dirty of [false, true]) {
    test(`a page link closes the ${dirty ? "dirty (after Discard)" : "clean"} dialog it is in`, async () => {
      const fake = installFakeHistory();
      try {
        let location = "";
        let closed = 0;
        function Where() {
          location = useLocation().pathname;
          return null;
        }
        function Editor() {
          const here = useLocation().pathname === "/p/1";
          const controller: ModalController<void> = {
            isOpen: true,
            payload: undefined,
            open: () => {},
            close: () => {
              closed += 1;
            },
          };
          return (
            <Modal
              modal={controller}
              title="Description"
              unsavedChanges={dirty && here}
            >
              <MarkdownView markdown="veja [o outro projeto](/p/2)" />
            </Modal>
          );
        }
        render(
          <MemoryRouter initialEntries={["/p/1"]}>
            <Editor />
            <Where />
          </MemoryRouter>,
        );
        fireEvent.click(screen.getByRole("link", { name: "o outro projeto" }));
        if (dirty) {
          expect(screen.getByText("Discard changes?")).toBeInTheDocument();
          expect(closed).toBe(0);
          fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        }
        await waitFor(() => expect(location).toBe("/p/2"));
        expect(closed).toBe(1);
      } finally {
        fake.restore();
      }
    });
  }

  // NOTE: Codex r2 on #604. A page link leaves what the shared gate guards too: a sibling sheet's
  // draft (a project's comments under the panel) is asked about, and a dirty panel that is the gate's
  // own guard asks once, not twice.
  function GateHarness({
    panelDirty,
    sheetGuard,
    children,
  }: {
    panelDirty: boolean;
    sheetGuard?: (action: () => unknown) => unknown;
    children: ReactNode;
  }) {
    const guardRef = useRef<(action: () => unknown) => unknown>((action) =>
      action(),
    );
    function PublishPanel() {
      const requestClose = useRequestClose();
      useEffect(() => {
        guardRef.current = (action) => requestClose(action);
      }, [requestClose]);
      return null;
    }
    function PublishSheet() {
      const gate = useTaskNavigation();
      useEffect(
        () => (sheetGuard && gate ? gate.publishGuard(sheetGuard) : undefined),
        [gate],
      );
      return null;
    }
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    return (
      <TaskNavigationProvider guardRef={guardRef}>
        <PublishSheet />
        <Modal
          modal={controller}
          title="Task"
          unsavedChanges={panelDirty}
          routed
        >
          <PublishPanel />
          {children}
        </Modal>
      </TaskNavigationProvider>
    );
  }

  for (const sheetAnswer of [false, true]) {
    test(`a page link asks a sibling sheet's guard first, and ${sheetAnswer ? "goes after it agrees" : "stays when it keeps editing"}`, async () => {
      const fake = installFakeHistory();
      try {
        let location = "";
        function Where() {
          location = useLocation().pathname;
          return null;
        }
        let asked = 0;
        const sheetGuard = (action: () => unknown) => {
          asked += 1;
          return sheetAnswer ? action() : false;
        };
        render(
          <MemoryRouter initialEntries={["/t/3"]}>
            <GateHarness panelDirty={false} sheetGuard={sheetGuard}>
              <MarkdownView markdown="veja [o projeto](/p/36)" />
            </GateHarness>
            <Where />
          </MemoryRouter>,
        );
        act(() => {
          fireEvent.click(screen.getByRole("link", { name: "o projeto" }));
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        expect(asked).toBe(1);
        expect(location).toBe(sheetAnswer ? "/p/36" : "/t/3");
      } finally {
        fake.restore();
      }
    });
  }

  test("a page link in a dirty panel that is the gate's own guard asks once, then goes", async () => {
    const fake = installFakeHistory();
    try {
      let location = "";
      function Where() {
        location = useLocation().pathname;
        return null;
      }
      render(
        <MemoryRouter initialEntries={["/t/3"]}>
          <GateHarness panelDirty>
            <MarkdownView markdown="veja [o projeto](/p/36)" />
          </GateHarness>
          <Where />
        </MemoryRouter>,
      );
      act(() => {
        fireEvent.click(screen.getByRole("link", { name: "o projeto" }));
      });
      expect(screen.getAllByText("Discard changes?")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(screen.queryAllByText("Discard changes?")).toHaveLength(0);
      expect(location).toBe("/p/36");
    } finally {
      fake.restore();
    }
  });

  test("a modified click on a page link is left to the browser, a new tab with nothing asked", () => {
    function Panel() {
      const controller: ModalController<void> = {
        isOpen: true,
        payload: undefined,
        open: () => {},
        close: () => {},
      };
      return (
        <Modal modal={controller} title="Task" unsavedChanges>
          <MarkdownView markdown="veja [o projeto](/p/36)" />
        </Modal>
      );
    }
    render(
      <MemoryRouter initialEntries={["/t/3"]}>
        <Panel />
      </MemoryRouter>,
    );
    const click = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      metaKey: true,
    });
    act(() => {
      screen.getByRole("link", { name: "o projeto" }).dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(false);
    expect(screen.queryByText("Discard changes?")).toBeNull();
  });

  test("an image renders as a link, never as <img>", () => {
    const { container } = renderMarkdown(
      "![diagram](https://example.com/a.png)",
    );
    expect(container.querySelector("img")).toBeNull();
    expect(
      screen.getByRole("link", { name: /^(Image|Imagem): diagram$/ }),
    ).toHaveAttribute("href", "https://example.com/a.png");
  });

  // NOTE: Gabriel's review of #299: the link read as any other link, as if the image had failed.
  test("an image kept as a link says it is an image: an icon before its name and a spoken prefix", () => {
    const { container } = renderMarkdown(
      "![diagram](https://example.com/a.png) and [site](https://example.com), see https://example.com/c.png\n\n![](https://example.com/b.png)",
    );
    const image = screen.getByRole("link", { name: /diagram/ });
    expect(image.querySelector("svg.lucide-image")).not.toBeNull();
    expect(image.querySelector("svg")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(image.textContent).toMatch(/^(Image|Imagem): diagram$/);
    // NOTE: the prefix is spoken, not shown: the icon is what the eye reads.
    expect(image.querySelector(".sr-only")?.textContent?.trim()).toMatch(
      /^(Image|Imagem):$/,
    );
    const site = screen.getByRole("link", { name: "site" });
    expect(site.querySelector("svg")).toBeNull();
    // NOTE: #298's bare addresses are links, not images, even one that names a picture.
    const bare = screen.getByRole("link", {
      name: "https://example.com/c.png",
    });
    expect(bare.querySelector("svg")).toBeNull();
    // NOTE: with no alt text, the address is its name.
    expect(
      screen.getByRole("link", {
        name: /^(Image|Imagem): https:\/\/example\.com\/b\.png$/,
      }),
    ).toBeInTheDocument();
    expect(container.querySelectorAll("svg.lucide-image").length).toBe(2);
  });

  test("highlights mentions, but not inside code or an e-mail address", () => {
    const { container } = renderMarkdown(
      "oi @lucas e @Gabriel, veja `@code` e ana@example.com",
    );
    const mentions = Array.from(container.querySelectorAll("[data-mention]"));
    expect(mentions.map((m) => m.textContent)).toEqual(["@lucas", "@Gabriel"]);
  });

  test("keeps a full stop after a mention out of the handle", () => {
    const { container } = renderMarkdown("fala com @lucas.");
    expect(container.querySelector("[data-mention]")?.textContent).toBe(
      "@lucas",
    );
    expect(container.textContent).toBe("fala com @lucas.");
  });

  test("a handle shorter than two characters once trimmed is not a mention", () => {
    const { container } = renderMarkdown("@a, @x. e @ab");
    const mentions = Array.from(container.querySelectorAll("[data-mention]"));
    expect(mentions.map((m) => m.textContent)).toEqual(["@ab"]);
    expect(container.textContent).toBe("@a, @x. e @ab");
  });

  test("with a known list, highlights only the handles that resolved", () => {
    const { container } = renderMarkdown("@lucas e @ninguem", ["lucas"]);
    const mentions = Array.from(container.querySelectorAll("[data-mention]"));
    expect(mentions.map((m) => m.textContent)).toEqual(["@lucas"]);
    expect(container.textContent).toBe("@lucas e @ninguem");
  });
});

// NOTE: fazer-ai/projects#307. `mdast-util-find-and-replace` 3.0.3 merges a replacement that is a
// `text` node into the text beside it; a mention drawn as `text` with `hName` lost its `data` there
// and showed as plain text. A mention is a node of its own, which no text merge can absorb.
describe("a mention survives the text merge of find-and-replace (#307)", () => {
  const paragraph = (value: string): Root => ({
    type: "root",
    children: [{ type: "paragraph", children: [{ type: "text", value }] }],
  });
  const childrenOf = (tree: Root): Array<Record<string, unknown>> =>
    (tree.children[0] as Paragraph).children.map((child) => {
      if (child.type !== "mention") {
        return { [child.type]: (child as { value?: string }).value };
      }
      const props = child.data?.hProperties as
        | { dataMention?: string }
        | undefined;
      return {
        mention: props?.dataMention,
        text: (child.children[0] as { value: string }).value,
      };
    });

  test("with text on both sides, the plugin leaves a mention node between two texts", () => {
    const tree = paragraph("antes @ana. depois");
    remarkMentions({})(tree);
    expect(childrenOf(tree)).toEqual([
      { text: "antes " },
      { mention: "ana", text: "@ana" },
      { text: ". depois" },
    ]);
  });

  // NOTE: find-and-replace walks the tree again for every pattern it is given, so the plugin must not
  // read a mention's own text as another mention (one nested in the other).
  test("run again over its own output, the plugin leaves each mention as it is", () => {
    const tree = paragraph("antes @ana depois");
    remarkMentions({})(tree);
    remarkMentions({})(tree);
    expect(childrenOf(tree)).toEqual([
      { text: "antes " },
      { mention: "ana", text: "@ana" },
      { text: " depois" },
    ]);
  });

  test("in sequence, at both ends and before punctuation, every mention is its own node", () => {
    const tree = paragraph("@ana @bruno,@carla");
    remarkMentions({})(tree);
    expect(childrenOf(tree)).toEqual([
      { mention: "ana", text: "@ana" },
      { text: " " },
      { mention: "bruno", text: "@bruno" },
      { text: "," },
      { mention: "carla", text: "@carla" },
    ]);
  });

  test("drawn, each one is a mention: on both sides of text, by punctuation, in sequence and at the ends", () => {
    const { container } = renderMarkdown(
      "@ana abre, fala com @bruno. depois (@carla) e @dani @edu!\n\nfim com @fabi",
    );
    const mentions = Array.from(container.querySelectorAll("[data-mention]"));
    expect(mentions.map((m) => m.getAttribute("data-mention"))).toEqual([
      "ana",
      "bruno",
      "carla",
      "dani",
      "edu",
      "fabi",
    ]);
    expect(mentions.map((m) => m.textContent)).toEqual([
      "@ana",
      "@bruno",
      "@carla",
      "@dani",
      "@edu",
      "@fabi",
    ]);
    expect(container.textContent).toBe(
      "@ana abre, fala com @bruno. depois (@carla) e @dani @edu!\nfim com @fabi",
    );
  });
});

// NOTE: fazer-ai/projects#289. A URL typed bare (`https://...`, `http://...`, `www....`) is a link,
// with GitHub's rules for where it ends, and never inside code or an existing link.
describe("MarkdownView: bare URLs", () => {
  beforeEach(() => happyDom().setURL("http://localhost:3000/"));
  afterAll(() => happyDom().setURL("about:blank"));
  afterEach(() => cleanup());

  const links = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("a")).map((a) => ({
      text: a.textContent,
      href: a.getAttribute("href"),
    }));

  test("an https, an http and a www address become external links that open in a new tab", () => {
    const { container } = renderMarkdown(
      "veja https://fazer.ai/docs?a=1#b, http://example.com e www.fazer.ai",
    );
    expect(links(container)).toEqual([
      {
        text: "https://fazer.ai/docs?a=1#b",
        href: "https://fazer.ai/docs?a=1#b",
      },
      { text: "http://example.com", href: "http://example.com/" },
      { text: "www.fazer.ai", href: "https://www.fazer.ai/" },
    ]);
    for (const link of Array.from(container.querySelectorAll("a"))) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    expect(container.textContent).toBe(
      "veja https://fazer.ai/docs?a=1#b, http://example.com e www.fazer.ai",
    );
  });

  test("trailing punctuation and quotes stay out of the link", () => {
    for (const mark of [".", ",", "?", "!", ":", ";", '"', "'"]) {
      const { container } = renderMarkdown(`fim https://fazer.ai/a${mark}`);
      expect(links(container)).toEqual([
        { text: "https://fazer.ai/a", href: "https://fazer.ai/a" },
      ]);
      expect(container.textContent).toBe(`fim https://fazer.ai/a${mark}`);
      cleanup();
    }
    const { container } = renderMarkdown('"https://fazer.ai/b"...');
    expect(links(container)).toEqual([
      { text: "https://fazer.ai/b", href: "https://fazer.ai/b" },
    ]);
  });

  test("a closing parenthesis is part of the link only when it is balanced", () => {
    const { container } = renderMarkdown(
      "(veja https://pt.wikipedia.org/wiki/Fortaleza_(Ceará)) e (www.fazer.ai)",
    );
    expect(links(container).map((l) => l.text)).toEqual([
      "https://pt.wikipedia.org/wiki/Fortaleza_(Ceará)",
      "www.fazer.ai",
    ]);
    expect(container.textContent).toBe(
      "(veja https://pt.wikipedia.org/wiki/Fortaleza_(Ceará)) e (www.fazer.ai)",
    );
  });

  test("nothing inside a code span or a code block becomes a link", () => {
    const { container } = renderMarkdown(
      "`https://fazer.ai` e\n\n```\nwww.fazer.ai http://example.com\n```",
    );
    expect(container.querySelector("a")).toBeNull();
  });

  test("a URL that already is a link, or an autolink, is not wrapped twice", () => {
    const { container } = renderMarkdown(
      "[https://fazer.ai](https://fazer.ai/x) e <https://example.com>",
    );
    expect(links(container)).toEqual([
      { text: "https://fazer.ai", href: "https://fazer.ai/x" },
      { text: "https://example.com", href: "https://example.com/" },
    ]);
    expect(container.querySelector("a a")).toBeNull();
  });

  test("a bare address of one of the app's tasks opens in the app, through the guarded navigation", () => {
    render(
      <MemoryRouter>
        <MarkdownView markdown="ver http://localhost:3000/t/12 agora" />
      </MemoryRouter>,
    );
    const link = screen.getByRole("link", {
      name: "http://localhost:3000/t/12",
    });
    expect(link).toHaveAttribute("href", "/t/12");
    expect(link).not.toHaveAttribute("target");
  });

  // NOTE: fazer-ai/projects#1406.
  test("the app's own address typed with no scheme opens in the app too", () => {
    happyDom().setURL("https://projects.example.com/");
    try {
      render(
        <MemoryRouter>
          <MarkdownView markdown="ver projects.example.com/t/12 agora" />
        </MemoryRouter>,
      );
      const link = screen.getByRole("link", {
        name: "projects.example.com/t/12",
      });
      expect(link).toHaveAttribute("href", "/t/12");
      expect(link).not.toHaveAttribute("target");
    } finally {
      happyDom().setURL("http://localhost:3000/");
    }
  });

  test("a mention next to a URL is still a mention, and an e-mail address is a mailto link, not a mention", () => {
    const { container } = renderMarkdown(
      "https://fazer.ai @lucas, (www.fazer.ai) @ana: e bia@example.com",
    );
    expect(links(container)).toEqual([
      { text: "https://fazer.ai", href: "https://fazer.ai/" },
      { text: "www.fazer.ai", href: "https://www.fazer.ai/" },
      { text: "bia@example.com", href: "mailto:bia@example.com" },
    ]);
    const mentions = Array.from(container.querySelectorAll("[data-mention]"));
    expect(mentions.map((m) => m.textContent)).toEqual(["@lucas", "@ana"]);
    expect(container.querySelector("a [data-mention]")).toBeNull();
    expect(container.textContent).toBe(
      "https://fazer.ai @lucas, (www.fazer.ai) @ana: e bia@example.com",
    );
  });

  // NOTE: an `@` inside an address's own path (`medium.com/@ana`) is part of the address for the
  // server's parse too, which notifies nobody of it, so it stays in the link and is not drawn as a
  // mention, whether or not that handle resolved somewhere else in the text.
  test("an @ inside an address stays in the link", () => {
    for (const known of [undefined, ["ana"]]) {
      const { container } = renderMarkdown(
        "https://medium.com/@ana/post e https://user@example.com/x, cc @ana",
        known,
      );
      expect(links(container).map((l) => l.text)).toEqual([
        "https://medium.com/@ana/post",
        "https://user@example.com/x",
      ]);
      const mentions = Array.from(container.querySelectorAll("[data-mention]"));
      expect(mentions.map((m) => m.textContent)).toEqual(["@ana"]);
      expect(container.querySelector("a [data-mention]")).toBeNull();
      cleanup();
    }
  });

  // NOTE: micromark's own GFM tokenizer, which this view ran until #289 (the tokens it built were
  // then dropped, taking the address with them), checks the trail from every character of a run of
  // punctuation inside an address: `https://fazer.ai/` and a run of dots before an `x` measured
  // 268ms at 6,250 dots and 1,035ms at 12,500, quadratic, on the way to a frozen tab at the
  // 50,000-character ceiling. The view now reads addresses with the linear constructs of
  // `src/shared/autolinkLiteral.ts`, which is what this measures: how the render grows (CPU time at
  // 6,250 and 200,000 dots, `growthRatio`), never a budget in milliseconds.
  test("a run of punctuation inside an address renders in linear time", () => {
    const input = (n: number) => `https://fazer.ai/${".".repeat(n)}x`;
    const { container } = renderMarkdown(input(50_000));
    expect(container.querySelector("a")?.textContent).toBe(input(50_000));
    cleanup();
    const ratio = growthRatio((n) => {
      renderMarkdown(input(n));
      cleanup();
    }, 6_250);
    expect(ratio).toBeGreaterThan(LINEAR_GROWTH.min);
    expect(ratio).toBeLessThan(LINEAR_GROWTH.max);
  });

  // NOTE: what is drawn as a mention is what the server reads as one (`extractMentionHandles`), next
  // to and inside bare addresses alike: a mention the server notifies is never inside a link here,
  // and an `@` the server's parse keeps inside an address is not drawn as a mention.
  test("next to and inside an address, the mentions drawn are the ones the server reads", () => {
    for (const markdown of [
      "veja https://fazer.ai/docs, @ana",
      "https://fazer.ai/@ana/post",
      "https://fazer.ai @ana",
      "https://fazer.ai,@ana",
      "www.fazer.ai/@ana e @bia",
      "(https://fazer.ai)@ana",
      "https://fazer.ai<@ana",
      "bia@example.com @ana",
      "https://user@example.com/x @lu",
      "`https://fazer.ai/@ana` @bia",
      "xhttps://fazer.ai/@ana",
      "1https://fazer.ai/@ana",
      "www.@ana",
      "www.fazer.ai.@ana @bia",
      "**https://fazer.ai/@ana** @bia",
      "(www.fazer.ai/(@ana)) @bia",
      "a+@ana.example e x +@bia.example",
      "a+@ana e @bia.",
      "a+@ana.c_",
      "a+@ana.c1",
      "a+@ana.c1x",
      "a+@ana-.example",
      "x.y+@ana.example",
      "/+@ana.example",
      "a+@ana.example.",
      "a+@ana..com",
      "a+@ana_.com",
      "a+@a.b-c",
      "(+@ana.b)",
      "[a+@ana.b",
    ]) {
      const { container } = renderMarkdown(markdown);
      const drawn = Array.from(container.querySelectorAll("[data-mention]"))
        .map((m) => m.getAttribute("data-mention")?.toLowerCase())
        .filter((handle, index, all) => all.indexOf(handle) === index);
      expect({ markdown, drawn }).toEqual({
        markdown,
        drawn: extractMentionHandles(markdown),
      });
      cleanup();
    }
  });

  // NOTE: the constructs' own linearity is counted in tests/shared/autolinkLiteral.test.ts; this proves
  // the view parses with them, a bounded number of steps per character and no more.
  test("the view reads every text through the scan, a bounded number of times per character", () => {
    for (const markdown of [
      ".".repeat(50_000),
      "www.".repeat(12_500),
      "http://".repeat(7_000),
      "a@".repeat(25_000),
      `https://fazer.ai/${"(".repeat(50_000)}`,
    ]) {
      const before = autolinkLiteralStats.steps;
      renderMarkdown(markdown);
      const reads = autolinkLiteralStats.steps - before;
      expect(reads).toBeGreaterThanOrEqual(markdown.length);
      expect(reads).toBeLessThanOrEqual(10 * markdown.length);
      cleanup();
    }
  });

  // NOTE: the issue's fourth pathological input. No construct starts at an `@` (an e-mail address
  // starts at its local part), so the constructs take no step at all here, and nothing is drawn as a
  // mention or a link.
  test("a run of 50,000 @ takes no step of the constructs and draws no mention and no link", () => {
    const markdown = "@".repeat(50_000);
    const before = autolinkLiteralStats.steps;
    const { container } = renderMarkdown(markdown);
    const steps = autolinkLiteralStats.steps - before;
    expect(steps).toBeLessThanOrEqual(10 * markdown.length);
    expect(steps).toBe(0);
    expect(container.querySelectorAll("[data-mention]")).toHaveLength(0);
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toBe(markdown);
  });

  // NOTE: on 1733ceb1 these rendered as "veja  teste" and as an empty paragraph: micromark's literal
  // autolink tokens had no handler, and the address went with them. An e-mail address is a `mailto:`
  // link, as on GitHub, and never a mention.
  test("an address and an e-mail address are never dropped from the text", () => {
    const { container } = renderMarkdown("veja https://fazer.ai/u/@ana teste");
    expect(container.textContent).toBe("veja https://fazer.ai/u/@ana teste");
    expect(links(container)).toEqual([
      { text: "https://fazer.ai/u/@ana", href: "https://fazer.ai/u/@ana" },
    ]);
    expect(container.querySelector("[data-mention]")).toBeNull();
    cleanup();
    for (const email of ["bia@example.com", "a+@ana.example"]) {
      const { container } = renderMarkdown(email);
      expect(container.textContent).toBe(email);
      expect(links(container)).toEqual([
        { text: email, href: `mailto:${email}` },
      ]);
      expect(container.querySelector("[data-mention]")).toBeNull();
      cleanup();
    }
  });

  // NOTE: Codex r1 on #298. An address is read on the source, before strikethrough and character
  // references: a scan of the parsed text saw `~b~` as strikethrough and `&amp;` as a bare `&`.
  test("an address is read on the source: strikethrough marks and a trailing character reference", () => {
    const { container } = renderMarkdown(
      "a https://example.com/a~b~c e https://example.com/x&amp; fim",
    );
    expect(links(container)).toEqual([
      { text: "https://example.com/a~b~c", href: "https://example.com/a~b~c" },
      { text: "https://example.com/x", href: "https://example.com/x" },
    ]);
    expect(container.querySelector("del")).toBeNull();
    expect(container.textContent).toBe(
      "a https://example.com/a~b~c e https://example.com/x& fim",
    );
  });

  // NOTE: Codex r2 on #298. A character outside the BMP right after `www.` was read as a bare high
  // surrogate, matched no class, and the address was drawn as text though the tokenizer took it.
  test("a www address whose domain starts outside the BMP is a link", () => {
    const { container } = renderMarkdown("veja www.𠮷.com e www.😀.com");
    expect(links(container).map((l) => l.text)).toEqual([
      "www.𠮷.com",
      "www.😀.com",
    ]);
  });

  // NOTE: fazer-ai/projects#1406.
  test("a domain typed with no scheme opens on https, and a file name stays text", () => {
    const { container } = renderMarkdown(
      "veja collab.fazer.ai/pagina, README.md e tipo.assim",
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["collab.fazer.ai/pagina", "https://collab.fazer.ai/pagina"],
    ]);
  });

  test("text that only looks like the start of an address is left alone", () => {
    const { container } = renderMarkdown(
      "http:// e https://. e www. e awww.fazer.assim e xhttp://fazer.ai e www._x.com",
    );
    expect(container.querySelector("a")).toBeNull();
  });
});

// NOTE: fazer-ai/projects#305. `resolveImage` (the attachment viewer's, for an attached markdown's
// relative images) is asked about an image's source only, and what it answers still goes through the
// URL rules, so a resolver that answered an unsafe address could not put it on the page.
describe("MarkdownView: resolveImage", () => {
  beforeEach(() => happyDom().setURL("http://localhost:3000/"));
  afterAll(() => happyDom().setURL("about:blank"));
  afterEach(() => cleanup());

  test("what the resolver answers still goes through the URL rules", () => {
    const { container } = render(
      <MarkdownView
        markdown={"![logo](logo.png)"}
        resolveImage={() => "javascript:alert(1)"}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[href^="javascript"]')).toBeNull();
    expect(container.textContent).toContain("logo");
  });

  test("a relative image the resolver does not know is drawn as written, with no link; any other source still goes through the URL rules", () => {
    happyDom().setURL("http://localhost:3000/t/1");
    const { container } = render(
      <MarkdownView
        markdown={[
          "![](inexistente.png)",
          "![](javascript:alert(1))",
          "![](https://example.com/a.png)",
          "![](/t/2)",
        ].join("\n\n")}
        resolveImage={() => undefined}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("inexistente.png");
    expect(container.textContent).not.toContain("/t/inexistente.png");
    expect(
      [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ).toEqual(["https://example.com/a.png", "/t/2"]);
  });

  test("a link is never resolved, only an image's source", () => {
    const asked: string[] = [];
    const { container } = render(
      <MarkdownView
        markdown={"[guia](logo.png) ![logo](logo.png)"}
        resolveImage={(src) => {
          asked.push(src);
          return "/api/v1/attachments/9/content";
        }}
      />,
    );
    expect(asked).toEqual(["logo.png"]);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/attachments/9/content",
    );
    // NOTE: a relative link is no link (#328); it used to resolve against the page, to `/logo.png`.
    expect(screen.queryByRole("link", { name: "guia" })).toBeNull();
    expect(screen.getByText("guia")).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#328. A description or a comment has nothing a relative path could be
// relative to: resolved against the page, `inexistente.png` on a task panel became `/t/inexistente.png`,
// shown and linked as a task's route, and `[doc](docs/a.md)` a link to `/t/docs/a.md`. Such a path is
// shown as the author wrote it and is no link; an absolute path, `//host`, a URL with a scheme, a
// fragment and an attachment's content route go through the URL rules as before.
describe("MarkdownView: relative paths (#328)", () => {
  beforeEach(() => happyDom().setURL("http://localhost:3000/t/1"));
  afterAll(() => happyDom().setURL("about:blank"));
  afterEach(() => cleanup());

  const hrefs = (container: HTMLElement) =>
    [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));

  test("a relative image is drawn as written, with no link and no image", () => {
    const { container } = renderMarkdown(
      ["![](inexistente.png)", "![logo](./img/logo.png)"].join("\n\n"),
    );
    expect(container.querySelector("img")).toBeNull();
    expect(hrefs(container)).toEqual([]);
    expect(container.textContent).toContain("inexistente.png");
    expect(container.textContent).not.toContain("/t/");
    expect(container.textContent).toContain("logo");
  });

  test("a relative link keeps its text and is no link", () => {
    const { container } = renderMarkdown(
      [
        "[doc](docs/a.md)",
        "[up](../x)",
        "[site](www.example.com)",
        "<a href='b.md'>raw</a>",
      ].join("\n\n"),
    );
    expect(hrefs(container)).toEqual([]);
    expect(container.textContent).toContain("doc");
    expect(container.textContent).toContain("up");
    expect(container.textContent).toContain("site");
  });

  test("absolute paths, other hosts, schemes, fragments and attachments are untouched", () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/t/1"]}>
        <MarkdownView
          markdown={[
            "[task](/t/2)",
            "[asset](/assets/a.png)",
            "[cdn](//cdn.example.com/a.md)",
            "[web](https://example.com/a.md)",
            "[mail](mailto:a@b.example)",
            "[^1]",
            "",
            "[^1]: note",
            "",
            "![remote](https://example.com/a.png)",
            "![file](/api/v1/attachments/9/content)",
            "[evil](javascript:alert(1))",
          ].join("\n")}
        />
      </MemoryRouter>,
    );
    const all = hrefs(container);
    expect(all).toContain("/t/2");
    expect(all).toContain("/assets/a.png");
    expect(all).toContain("http://cdn.example.com/a.md");
    expect(all).toContain("https://example.com/a.md");
    expect(all).toContain("mailto:a@b.example");
    expect(all).toContain("#user-content-fn-1");
    expect(all).toContain("https://example.com/a.png");
    expect(all.some((href) => href?.startsWith("javascript"))).toBe(false);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/attachments/9/content",
    );
  });
});
