/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MarkdownView } from "@/client/components/MarkdownView";
import { HIGHLIGHT_MAX_CHARS } from "@/client/lib/codeLanguage";
import { highlightStats } from "@/client/lib/highlight";
import {
  type HighlightRequest,
  type HighlightResponse,
  type HighlightWorkerLike,
  setHighlightRuntime,
} from "@/client/lib/highlightWorker";
import {
  restoreHighlightRuntime,
  startHighlightWorker,
  testHighlightRuntime,
} from "@/tests/utils/highlight-worker";

// NOTE: fazer-ai/projects#304. A fenced block with a language the set knows is highlighted once the
// highlighter's worker answers; one with no language or an unknown one stays plain. The code's text is the
// fence's to the byte, so copying it gives the source, and markup in it never becomes an element.

afterEach(() => {
  cleanup();
  restoreHighlightRuntime();
});

function fence(markdown: string) {
  const { container } = render(<MarkdownView markdown={markdown} />);
  const code = container.querySelector<HTMLElement>("pre > code");
  if (!code) throw new Error("no fenced block");
  return { container, code };
}

const settled = (code: HTMLElement, status: string) =>
  waitFor(() => {
    if (code.dataset.highlight !== status) {
      throw new Error(`still ${code.dataset.highlight}`);
    }
  });

describe("MarkdownView, fenced code (#304)", () => {
  test("a fence with a language is highlighted, and its text is still the fence's", async () => {
    const source = 'const answer = 42; // the answer\nconsole.log("hi");\n';
    const { code } = fence(`Texto.\n\n\`\`\`ts\n${source}\`\`\`\n`);
    await settled(code, "done");
    expect(code.textContent).toBe(source);
    const tones = [...code.querySelectorAll<HTMLElement>("[data-tone]")];
    const toneOf = (text: string) =>
      tones.find((span) => span.textContent === text)?.dataset.tone;
    expect(toneOf("const")).toBe("keyword");
    expect(toneOf("42")).toBe("number");
    expect(toneOf('"hi"')).toBe("string");
    expect(toneOf("// the answer")).toBe("comment");
    expect(code.className).toContain("language-ts");
  });

  test("a fence with no language and one with a language the set does not know stay plain", async () => {
    for (const info of ["", "brainfuck", "text"]) {
      const { code } = fence(`\`\`\`${info}\nconst a = 1;\n\`\`\`\n`);
      expect(code.dataset.highlight).toBe("plain");
      expect(code.querySelector("[data-tone]")).toBeNull();
      expect(code.textContent).toBe("const a = 1;\n");
      cleanup();
    }
  });

  test("inline code is not a fence and stays as it was", () => {
    const { container } = render(<MarkdownView markdown="Use `const` here." />);
    const code = container.querySelector("code");
    expect(code?.closest("pre")).toBeNull();
    expect(code?.hasAttribute("data-highlight")).toBe(false);
  });

  // NOTE: Codex r2 on #324. Blank lines are free for every bound (no characters to speak of, no colored
  // segment), so a fence of thousands of them must not become a node per line: what has no color is
  // drawn as one string, and the block holds about two nodes per colored segment, which the segment
  // budget bounds.
  test("lines with no color are one string, not a node per line", async () => {
    const source = `const a = 1;${"\n".repeat(5000)}`;
    const { code } = fence(`\`\`\`js\n${source}\`\`\`\n`);
    await settled(code, "done");
    expect(code.textContent).toBe(source);
    const colored = code.querySelectorAll("[data-tone]").length;
    expect(colored).toBeGreaterThan(0);
    expect(code.childNodes.length).toBeLessThanOrEqual(2 * colored + 1);
  });

  test("markup inside a highlighted fence is text, never an element", async () => {
    const source =
      '<img src=x onerror="window.__x=1"><script>window.__x = 2</script>\n';
    const { container, code } = fence(`\`\`\`html\n${source}\`\`\`\n`);
    await settled(code, "done");
    expect(container.querySelector("img, script")).toBeNull();
    expect(code.textContent).toBe(source);
    expect((window as { __x?: number }).__x).toBeUndefined();
  });

  test("a fence past the size bound stays plain and says so", async () => {
    const big = "const a = 1;\n".repeat(
      Math.ceil(HIGHLIGHT_MAX_CHARS / 13) + 1,
    );
    const { code } = fence(`\`\`\`js\n${big}\`\`\`\n`);
    expect(code.dataset.highlight).toBe("tooLarge");
    expect(code.querySelector("[data-tone]")).toBeNull();
    expect(
      screen.getByText(/too large to highlight|grande demais para destacar/i),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r1 on #324. Some grammars take seconds over text that passes every count: C# over 24
  // lines of 900 one-letter words took about 20 s until highlight.js 11.13, and INI over the same lines
  // with a dot after each letter still takes about 5 s. On the page's thread that froze the tab, idle
  // callback or not. Here the real worker gets the text and the page's thread never runs a grammar. The
  // worker's answer is held back, so the deadline (fired by the test) always comes first, as it does for
  // a grammar still running: the test no longer depends on how fast a given grammar is (fazer-ai/projects#1322).
  test("a grammar still running at the deadline never runs on the page's thread, and past the deadline it is plain with the note", async () => {
    let expire: (() => void) | null = null;
    const started: HighlightWorkerLike[] = [];
    const terminated: HighlightWorkerLike[] = [];
    setHighlightRuntime(
      testHighlightRuntime({
        createWorker: () => {
          const real = startHighlightWorker();
          const worker: HighlightWorkerLike = {
            postMessage: (request) => real.postMessage(request),
            terminate: () => {
              terminated.push(worker);
              real.terminate();
            },
            onmessage: null,
            onerror: null,
          };
          real.onmessage = (event) => {
            if ("ready" in event.data) worker.onmessage?.(event);
          };
          real.onerror = (event) => worker.onerror?.(event);
          started.push(worker);
          return worker;
        },
        afterDeadline: (fire) => {
          expire = fire;
          return () => {};
        },
      }),
    );
    highlightStats.segments = 0;
    const source = `${"a ".repeat(900)}\n`.repeat(24);
    const { code } = fence(`\`\`\`cs\n${source}\`\`\`\n`);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(highlightStats.segments).toBe(0);
    expect(code.dataset.highlight).toBe("pending");
    expect(started).toHaveLength(1);
    // NOTE: the deadline starts at the worker's ready (Codex r12 on #324).
    await waitFor(() => expect(expire).not.toBeNull());
    act(() => expire?.());
    await settled(code, "tooLarge");
    expect(terminated).toEqual(started);
    expect(code.textContent).toBe(source);
    expect(code.querySelector("[data-tone]")).toBeNull();
    expect(
      screen.getByText(/too large to highlight|grande demais para destacar/i),
    ).toBeInTheDocument();
  });

  test("a worker that cannot start leaves the block plain, without the note", async () => {
    let attempts = 0;
    setHighlightRuntime(
      testHighlightRuntime({
        createWorker: () => {
          attempts += 1;
          throw new Error("blocked");
        },
      }),
    );
    const { code } = fence("```ts\nconst a = 1;\n```\n");
    await waitFor(() => expect(attempts).toBe(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(code.dataset.highlight).toBe("pending");
    expect(code.querySelector("[data-tone]")).toBeNull();
    expect(
      screen.queryByText(/too large to highlight|grande demais para destacar/i),
    ).toBeNull();
  });

  test("a block that leaves before its turn is never sent to the worker", async () => {
    const posted: string[] = [];
    let answer = () => {};
    setHighlightRuntime(
      testHighlightRuntime({
        createWorker: () => {
          const worker = {
            onmessage: null as
              | ((event: { data: HighlightResponse }) => void)
              | null,
            onerror: null,
            terminate: () => {},
            postMessage: (request: HighlightRequest) => {
              posted.push(request.text);
              answer = () =>
                worker.onmessage?.({ data: { id: request.id, lines: [] } });
            },
          };
          return worker;
        },
      }),
    );
    fence("```ts\nconst first = 1;\n```\n");
    const second = render(
      <MarkdownView markdown={"```ts\nconst second = 2;\n```\n"} />,
    );
    second.unmount();
    act(() => answer());
    expect(posted).toEqual(["const first = 1;\n"]);
  });

  // NOTE: the holdout verifier on #324. A block of thousands of colored lines drew every span in one
  // commit, a task of seconds on a slow phone during which Esc did nothing. The colors now arrive a
  // bounded slice at a time, and the text is whole from the first commit to the last.
  test("a long block takes its colors a slice at a time, its text whole throughout", async () => {
    const source = Array.from(
      { length: 1200 },
      (_, index) => `const a${index} = ${index}; // n`,
    ).join("\n");
    const { code } = fence(`\`\`\`ts\n${source}\n\`\`\`\n`);
    const first = new Promise<number>((resolve) => {
      const observer = new MutationObserver(() => {
        if (code.dataset.highlight !== "done") return;
        observer.disconnect();
        expect(code.textContent).toBe(`${source}\n`);
        resolve(code.querySelectorAll("[data-tone]").length);
      });
      observer.observe(code, { attributes: true });
    });
    expect(await first).toBeLessThanOrEqual(1000);
    await waitFor(
      () => {
        expect(code.querySelectorAll("[data-tone]").length).toBe(3600);
      },
      { timeout: 10_000 },
    );
    expect(code.textContent).toBe(`${source}\n`);
  });

  // NOTE: Codex r8 on #324. Colors arrive by replacing the text nodes, which collapses or cuts a
  // selection inside them, so a block a person is selecting waits for the selection to leave.
  test("colors wait while a selection is inside the block, and arrive once it leaves", async () => {
    const source = 'const answer = 42;\nconsole.log("hi");\n';
    const { code } = fence(`\`\`\`ts\n${source}\`\`\`\n`);
    const selection = document.getSelection();
    if (!selection) throw new Error("no selection");
    const range = document.createRange();
    range.selectNodeContents(code);
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await settled(code, "done");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(code.querySelector("[data-tone]")).toBeNull();
    expect(selection.toString()).toBe(source);
    selection.removeAllRanges();
    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    await waitFor(() => {
      expect(code.querySelector("[data-tone]")).not.toBeNull();
    });
    expect(code.textContent).toBe(source);
  });

  // NOTE: Codex r9 on #324. Selecting a block already colored paused the slices and took the colors
  // back down, replacing the very nodes the selection was in.
  test("selecting a block already colored keeps its colors and the selection", async () => {
    const source = 'const answer = 42;\nconsole.log("hi");\n';
    const { code } = fence(`\`\`\`ts\n${source}\`\`\`\n`);
    await settled(code, "done");
    const span = await waitFor(() => {
      const found = code.querySelector("[data-tone]");
      if (!found) throw new Error("no colors yet");
      return found;
    });
    const selection = document.getSelection();
    if (!selection) throw new Error("no selection");
    const range = document.createRange();
    range.selectNodeContents(code);
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(code.querySelector("[data-tone]")).toBe(span);
    expect(selection.toString()).toBe(source);
    selection.removeAllRanges();
  });
});
