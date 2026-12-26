/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { MarkdownView } from "@/client/components/MarkdownView";
import { ToastProvider } from "@/client/components/Toast";
import { AttachmentViewerProvider } from "@/client/components/tasks/AttachmentViewer";
import { TaskAttachments } from "@/client/components/tasks/TaskAttachments";
import { deferred, installFakeApi, reply } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#294, the viewer's text and media stages: plain text and code as monospace
// lines with numbers and a wrap toggle, markdown through MarkdownView with its source a toggle away,
// CSV/TSV as a table, JSON as a tree, a cut text that says so, a text that is not UTF-8 on the
// no-preview panel, and audio and video playing from the bucket's origin.

const MB = 1_000_000;
const LIMITS = {
  configured: true,
  maxBytes: 25 * MB,
  inlineMaxBytes: 5 * MB,
  urlTtlSeconds: 300,
};

function attachment(
  id: string,
  fileName: string,
  contentType: string,
  previewKind: string | null,
) {
  return {
    id,
    taskId: "1",
    commentId: null,
    fileName,
    contentType,
    size: 1234,
    sha256: null,
    status: "READY",
    uploadedBy: { id: "1", handle: "gabriel", name: "Gabriel", kind: "HUMAN" },
    url: `/api/v1/attachments/${id}/content`,
    preview: previewKind === "image",
    previewKind,
    createdAt: "2026-10-08T12:00:00.000Z",
  };
}

// NOTE: the text route's answer: the decoded text as text/plain, with the file's whole size and the
// bytes shown in headers.
function textReply(
  text: string,
  {
    size,
    truncated = false,
    shownBytes,
  }: { size?: number; truncated?: boolean; shownBytes?: number } = {},
) {
  const shown = shownBytes ?? new TextEncoder().encode(text).byteLength;
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-attachment-size": String(size ?? shown),
      "x-attachment-shown": String(shown),
      "x-attachment-truncated": truncated ? "1" : "0",
    },
  });
}

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
beforeEach(() => happyDom().setURL("http://localhost:3000/"));
afterAll(() => happyDom().setURL("about:blank"));

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

async function openFile(
  files: ReturnType<typeof attachment>[],
  routes: Parameters<typeof installFakeApi>[0],
) {
  const api = installFakeApi({
    "GET /api/v1/attachments/limits": () => LIMITS,
    "GET /api/v1/tasks/:id/attachments": () => ({ data: files }),
    ...routes,
  });
  restore = api.restore;
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <AttachmentViewerProvider>
            <TaskAttachments taskId="1" />
          </AttachmentViewerProvider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
  const first = files[0]?.fileName ?? "";
  fireEvent.click(
    await screen.findByRole("button", {
      name: new RegExp(`(Open|Abrir) ${first.replace(/\./g, "\\.")}`),
    }),
  );
  const dialog = await screen.findByRole("dialog");
  return { api, dialog };
}

async function stage(dialog: HTMLElement, kind: string) {
  return waitFor(() => {
    const found = dialog.querySelector<HTMLElement>(`[data-preview="${kind}"]`);
    if (!found) throw new Error(`no ${kind} stage yet`);
    return found;
  });
}

const downloads = (dialog: HTMLElement) =>
  within(dialog).queryAllByRole("link", { name: /Download|Baixar/ });

describe("AttachmentViewer, text and media (#294)", () => {
  test("every preview area is a named region the keyboard can reach, so it can be scrolled from the keyboard", async () => {
    const { dialog } = await openFile(
      [attachment("28", "notas.txt", "text/plain", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply("a\nb\n") },
    );
    const view = await stage(dialog, "text");
    expect(view.getAttribute("tabindex")).toBe("0");
    expect(
      within(dialog).getByRole("region", {
        name: /File contents|Conteúdo do arquivo/,
      }),
    ).toBe(view);
  });

  test("a .txt shows its lines as text, numbered, from the text route, with the header's Download; markup in it stays text", async () => {
    const body = "primeira linha\n<script>window.__x = 1</script>\nterceira ✓";
    const { api, dialog } = await openFile(
      [attachment("3", "notas.txt", "text/plain", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "text");
    const lines = view.querySelectorAll("[data-line]");
    expect(lines.length).toBe(3);
    expect(lines[0]?.textContent).toContain("1");
    expect(view.textContent).toContain("<script>window.__x = 1</script>");
    expect(dialog.querySelector("script")).toBeNull();
    expect(
      view.className + (view.querySelector("pre, code")?.className ?? ""),
    ).toMatch(/font-mono/);
    expect(api.calls.some((c) => c.path === "/api/v1/attachments/3/text")).toBe(
      true,
    );
    expect(api.calls.some((c) => c.path.endsWith("/preview"))).toBe(false);
    expect(downloads(dialog).map((a) => a.getAttribute("href"))).toEqual([
      "/api/v1/attachments/3/content?download=1",
    ]);
  });

  // NOTE: the holdout verifier on #324 (copying code from the viewer). A blank line drew a space, which
  // a copy gave back as " ", and then nothing, which Chromium left out of the copy with its break; it
  // now holds its own line break (measured in Chromium: the copy is the file's, the row one line tall).
  test("a blank line holds its own line break, so a copy gives the file's own empty line", async () => {
    const { dialog } = await openFile(
      [attachment("29", "notas.txt", "text/plain", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply("a\n\n\tb  \n") },
    );
    const view = await stage(dialog, "text");
    const code = [...view.querySelectorAll("[data-line]")].map(
      (line) => line.lastElementChild?.textContent,
    );
    expect(code).toEqual(["a", "\n", "\tb  "]);
  });

  // NOTE: the holdout verifier on #324. A long code file drew every colored span in one commit, a
  // task of seconds on a slow phone; the colors now arrive a bounded slice at a time.
  test("a long code file takes its colors a slice at a time", async () => {
    const source = Array.from(
      { length: 1200 },
      (_, index) => `const a${index} = ${index}; // n`,
    ).join("\n");
    const { dialog } = await openFile(
      [attachment("30", "longo.ts", "video/mp2t", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply(source) },
    );
    const view = await stage(dialog, "text");
    const lines = view.querySelector<HTMLElement>("[data-highlight]");
    if (!lines) throw new Error("no lines");
    const first = new Promise<number>((resolve) => {
      const observer = new MutationObserver(() => {
        if (lines.dataset.highlight !== "done") return;
        observer.disconnect();
        resolve(lines.querySelectorAll("[data-tone]").length);
      });
      observer.observe(lines, { attributes: true });
    });
    expect(await first).toBeLessThanOrEqual(1000);
    await waitFor(
      () => {
        expect(lines.querySelectorAll("[data-tone]").length).toBe(3600);
      },
      { timeout: 10_000 },
    );
    expect(lines.querySelectorAll("[data-line]").length).toBe(1200);
  });

  test("code keeps its long lines on one line until Wrap lines is pressed", async () => {
    const { dialog } = await openFile(
      [attachment("4", "index.ts", "video/mp2t", "text")],
      {
        "GET /api/v1/attachments/:id/text": () =>
          textReply(`export const x = "${"a".repeat(400)}";\n`),
      },
    );
    const view = await stage(dialog, "text");
    const wrap = within(dialog).getByRole("button", {
      name: /Wrap lines|Quebrar linhas/,
    });
    expect(wrap.getAttribute("aria-pressed")).toBe("false");
    expect(view.querySelector(".whitespace-pre-wrap")).toBeNull();
    fireEvent.click(wrap);
    expect(wrap.getAttribute("aria-pressed")).toBe("true");
    expect(view.querySelector(".whitespace-pre-wrap")).not.toBeNull();
  });

  // NOTE: Gabriel's review of #299: on and off looked the same, because the ghost Button's own fill
  // won over the pressed class. The toggle is the board's toggle chip, and its icon is a check mark
  // when on, so the state shows in shape too (computed colors in both themes: logs/shots-wrap-*.log).
  test("Wrap lines shows whether it is on: the accent chip with a check mark, or a plain chip with the wrap icon", async () => {
    const { dialog } = await openFile(
      [attachment("4", "index.ts", "video/mp2t", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply("const x = 1;\n") },
    );
    await stage(dialog, "text");
    const wrap = within(dialog).getByRole("button", {
      name: /Wrap lines|Quebrar linhas/,
    });
    const icon = () => wrap.querySelector("svg")?.getAttribute("class") ?? "";
    expect(wrap.getAttribute("aria-pressed")).toBe("false");
    expect(wrap.className).toContain("border-border");
    expect(wrap.className).not.toContain("bg-accent-soft");
    expect(icon()).toContain("lucide-wrap-text");
    expect(icon()).not.toContain("lucide-check");
    fireEvent.click(wrap);
    expect(wrap.getAttribute("aria-pressed")).toBe("true");
    expect(wrap.className).toContain("border-accent");
    expect(wrap.className).toContain("bg-accent-soft");
    // NOTE: none of the off chip's classes stay on, or the two borders and colors fight in the CSS.
    expect(wrap.className).not.toContain("border-border");
    expect(wrap.className).not.toContain("text-text-secondary");
    expect(icon()).toContain("lucide-check");
    fireEvent.click(wrap);
    expect(wrap.getAttribute("aria-pressed")).toBe("false");
    expect(wrap.className).not.toContain("bg-accent-soft");
    expect(icon()).toContain("lucide-wrap-text");
  });

  // NOTE: Gabriel's review of #299: inside a viewed .md, an image at an attachment's own URL renders
  // through AttachmentImage, as in a description; any other image is a link marked as an image.
  test("a viewed markdown draws an attachment's image as an image, and any other image as a link marked as one", async () => {
    const body =
      "# Fases\n\n![Diagrama](/api/v1/attachments/41/content)\n\n![Logo](https://example.com/logo.png)\n";
    const { dialog } = await openFile(
      [attachment("40", "LEIA.md", "text/markdown", "markdown")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "markdown");
    const images = [...view.querySelectorAll("img")];
    expect(images.map((img) => img.getAttribute("src"))).toEqual([
      "/api/v1/attachments/41/content",
    ]);
    expect(images[0]?.getAttribute("alt")).toBe("Diagrama");
    expect(
      within(view).getByRole("button", { name: /^(Open|Abrir) Diagrama$/ }),
    ).toBeInTheDocument();
    const logo = within(view).getByRole("link", {
      name: /^(Image|Imagem): Logo$/,
    });
    expect(logo.getAttribute("href")).toBe("https://example.com/logo.png");
    expect(logo.querySelector("svg.lucide-image")).not.toBeNull();
  });

  test("markdown renders through the app's MarkdownView with any script inert, and Source shows the file as it is", async () => {
    const body =
      "# Título\n\nTexto **forte**.\n\n<script>window.__x = 1</script>\n";
    const { dialog } = await openFile(
      [attachment("5", "LEIA.md", "text/markdown", "markdown")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "markdown");
    expect(
      within(view).getByRole("heading", { name: "Título" }),
    ).toBeInTheDocument();
    expect(view.querySelector("strong")?.textContent).toBe("forte");
    expect(dialog.querySelector("script")).toBeNull();
    fireEvent.click(
      within(dialog).getByRole("radio", { name: /Source|Código/ }),
    );
    const source = await stage(dialog, "text");
    expect(source.textContent).toContain("# Título");
    expect(source.textContent).toContain("<script>window.__x = 1</script>");
    expect(dialog.querySelector("script")).toBeNull();
  });

  test("a CSV is a table with its first row as a sticky header, quoted commas and line breaks kept in their cell", async () => {
    const body =
      'nome,cidade,nota\n"Silva, Ana",São Paulo,10\nBruno,"Rio\nde Janeiro",9\n';
    const { dialog } = await openFile(
      [attachment("6", "notas.csv", "text/csv", "csv")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "csv");
    const table = within(view).getByRole("table");
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map((h) => h.textContent)).toEqual([
      "nome",
      "cidade",
      "nota",
    ]);
    expect(headers[0]?.className).toMatch(/sticky/);
    const rows = within(table).getAllByRole("row");
    expect(rows.length).toBe(3);
    expect(
      within(rows[1] as HTMLElement).getAllByRole("cell")[0]?.textContent,
    ).toBe("Silva, Ana");
    expect(
      within(rows[2] as HTMLElement).getAllByRole("cell")[1]?.textContent,
    ).toBe("Rio\nde Janeiro");
    expect(view.className).toMatch(/overflow-auto/);
  });

  test("a TSV splits on tabs, and a long table shows its first 500 rows and says how many there are", async () => {
    const body = `a\tb\n${Array.from({ length: 600 }, (_, i) => `${i}\tx`).join("\n")}\n`;
    const { dialog } = await openFile(
      [attachment("7", "dados.tsv", "text/tab-separated-values", "tsv")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "tsv");
    const rows = within(view).getAllByRole("row");
    expect(rows.length).toBe(501);
    expect(
      within(rows[1] as HTMLElement)
        .getAllByRole("cell")
        .map((c) => c.textContent),
    ).toEqual(["0", "x"]);
    expect(within(dialog).getByText(/500.*600/)).toBeInTheDocument();
  });

  test("JSON is pretty-printed as a tree whose objects and arrays fold, and Raw shows the file as it is", async () => {
    const body =
      '{"nome":"Ana","tags":["a","b"],"meta":{"ativo":true,"n":null}}';
    const { dialog } = await openFile(
      [attachment("8", "dados.json", "application/json", "json")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "json");
    expect(view.textContent).toContain('"nome"');
    expect(view.textContent).toContain('"Ana"');
    const toggles = within(view).getAllByRole("button", { expanded: true });
    expect(toggles.length).toBe(3);
    const tags = toggles.find((b) => b.textContent?.includes("tags"));
    expect(tags).toBeDefined();
    fireEvent.click(tags as HTMLElement);
    expect(tags?.getAttribute("aria-expanded")).toBe("false");
    expect(view.textContent).not.toContain('"b"');
    fireEvent.click(within(dialog).getByRole("radio", { name: /Raw|Bruto/ }));
    expect((await stage(dialog, "text")).textContent).toContain(body);
  });

  test("invalid JSON falls back to plain text", async () => {
    const body = '{"nome": "Ana",, }';
    const { dialog } = await openFile(
      [attachment("9", "quebrado.json", "application/json", "json")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "text");
    expect(view.textContent).toContain(body);
    expect(dialog.querySelector('[data-preview="json"]')).toBeNull();
  });

  // NOTE: Codex r7 on #299: JSON.parse rounds a big id, turns 1e400 into Infinity (drawn as null),
  // drops the sign of -0 and rewrites 1.0 or 1E2; the tree shows each number as the file writes it.
  test("the tree shows every number exactly as the file writes it", async () => {
    const literals = [
      "9007199254740993",
      "1e400",
      "-0",
      "0.30000000000000004",
      "0.1000000000000000055511151231257827",
      "1.0",
      "1E2",
      "-12.50e-3",
    ];
    const body = `{"n":[${literals.join(",")}]}`;
    const { dialog } = await openFile(
      [attachment("30", "numeros.json", "application/json", "json")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "json");
    const leaves = [...view.querySelectorAll("[data-json-leaf]")].map((leaf) =>
      leaf.textContent?.replace(/,$/, ""),
    );
    expect(leaves).toEqual(literals);
  });

  test("a key the file repeats shows every one of its values, in order", async () => {
    const body = '{"a":1,"b":"x","a":2,"a":{"c":3}}';
    const { dialog } = await openFile(
      [attachment("31", "repetida.json", "application/json", "json")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "json");
    const leaves = [...view.querySelectorAll("[data-json-leaf]")].map(
      (leaf) => leaf.textContent,
    );
    expect(leaves).toEqual(['"a": 1,', '"b": "x",', '"a": 2,', '"c": 3']);
    expect(view.textContent).toContain('"a": {');
  });

  // NOTE: a child keyed by its name would collide on a repeated key, and React would warn and could
  // drop or reuse the wrong row when the object folds and opens again.
  test("a repeated key draws no React key collision, and survives folding and opening", async () => {
    const errors = spyOn(console, "error");
    try {
      const body = '{"o":{"a":1,"a":2,"a":3}}';
      const { dialog } = await openFile(
        [attachment("32", "dobra.json", "application/json", "json")],
        { "GET /api/v1/attachments/:id/text": () => textReply(body) },
      );
      const view = await stage(dialog, "json");
      const inner = within(view)
        .getAllByRole("button", { expanded: true })
        .find((b) => b.textContent?.startsWith('"o"'));
      fireEvent.click(inner as HTMLElement);
      fireEvent.click(inner as HTMLElement);
      expect(
        [...view.querySelectorAll("[data-json-leaf]")].map(
          (l) => l.textContent,
        ),
      ).toEqual(['"a": 1,', '"a": 2,', '"a": 3']);
      expect(
        errors.mock.calls.some((call) => /same key/i.test(String(call[0]))),
      ).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  test("a text cut at the cap says it shows the first part of the whole, and Download still gets the whole file", async () => {
    const { dialog } = await openFile(
      [attachment("10", "grande.log", "text/plain", "text")],
      {
        "GET /api/v1/attachments/:id/text": () =>
          textReply("linha\n".repeat(10), { size: 1.5 * MB, truncated: true }),
      },
    );
    await stage(dialog, "text");
    expect(within(dialog).getByText(/1\.5 MB|1,5 MB/)).toBeInTheDocument();
    expect(downloads(dialog).map((a) => a.getAttribute("href"))).toContain(
      "/api/v1/attachments/10/content?download=1",
    );
  });

  // NOTE: fazer-ai/projects#303. Near the cap the two sizes rounded into the same number ("Showing
  // the first 1024 KB of 1.0 MB", "1 MB of 1.0 MB"): the note writes both in one unit, with as many
  // decimals as it takes to tell them apart, and as byte counts when even two do not. In powers of
  // 1000 since #800.
  for (const [shownBytes, size, expected] of [
    [999_999, 1_020_000, /1\.00 MB of 1\.02 MB|1,00 MB de 1,02 MB/],
    [1_000_000, 1_500_000, /1\.0 MB of 1\.5 MB|1,0 MB de 1,5 MB/],
    [
      1_000_000,
      1_000_004,
      /1,000,000 B of 1,000,004 B|1\.000\.000 B de 1\.000\.004 B/,
    ],
  ] as const) {
    test(`the truncation note tells ${shownBytes} bytes from ${size}`, async () => {
      const { dialog } = await openFile(
        [attachment("10", "grande.log", "text/plain", "text")],
        {
          "GET /api/v1/attachments/:id/text": () =>
            textReply("linha\n".repeat(10), {
              size,
              shownBytes,
              truncated: true,
            }),
        },
      );
      await stage(dialog, "text");
      expect(within(dialog).getByText(expected)).toBeInTheDocument();
    });
  }

  test("a text that is not UTF-8 opens the no-preview panel, with one Download and nothing rendered", async () => {
    const { dialog } = await openFile(
      [attachment("11", "antigo.txt", "text/plain", "text")],
      {
        "GET /api/v1/attachments/:id/text": () =>
          reply(422, { error: "This file is not UTF-8 text" }),
      },
    );
    expect(
      await within(dialog).findByRole("region", {
        name: /preview|pré-visualiza|text|texto/i,
      }),
    ).toBeInTheDocument();
    expect(dialog.querySelector("[data-preview]")).toBeNull();
    expect(downloads(dialog).length).toBe(1);
    expect(dialog.textContent).not.toContain("�");
  });

  test("an .mp3 plays in native controls from the link signed on the bucket's origin, never the app's URL", async () => {
    const { api, dialog } = await openFile(
      [attachment("12", "reuniao.mp3", "audio/mpeg", "audio")],
      {
        "GET /api/v1/attachments/:id/preview": () => ({
          url: "https://bucket.example/attachments/a?X-Amz-Signature=1",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      },
    );
    const audio = await waitFor(() => {
      const found = dialog.querySelector("audio");
      if (!found) throw new Error("no audio yet");
      return found;
    });
    expect(audio.hasAttribute("controls")).toBe(true);
    expect(audio.getAttribute("src")).toBe(
      "https://bucket.example/attachments/a?X-Amz-Signature=1",
    );
    expect(
      api.calls.some((c) => c.path === "/api/v1/attachments/12/text"),
    ).toBe(false);
    expect(downloads(dialog).length).toBe(1);
  });

  test("an .mp4 plays inline in native controls; when its link dies it asks for a fresh one and resumes where it was", async () => {
    let n = 0;
    const { api, dialog } = await openFile(
      [attachment("13", "demo.mp4", "video/mp4", "video")],
      {
        "GET /api/v1/attachments/:id/preview": () => {
          n += 1;
          return {
            url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        },
      },
    );
    const video = await waitFor(() => {
      const found = dialog.querySelector("video");
      if (!found) throw new Error("no video yet");
      return found;
    });
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("src")).toContain("X-Amz-Signature=1");
    Object.defineProperty(video, "currentTime", {
      value: 42,
      writable: true,
      configurable: true,
    });
    fireEvent.error(video);
    await waitFor(() =>
      expect(dialog.querySelector("video")?.getAttribute("src")).toContain(
        "X-Amz-Signature=2",
      ),
    );
    expect(
      api.calls.filter((c) => c.path === "/api/v1/attachments/13/preview")
        .length,
    ).toBe(2);
  });

  // NOTE: Codex r2 on #299: the media lifecycle (loading, playing, renewing, renewal-failed, cannot-play).
  async function videoOf(dialog: HTMLElement, previous?: Element | null) {
    return waitFor(() => {
      const found = dialog.querySelector("video");
      if (!found || found === previous) throw new Error("no new video yet");
      return found;
    });
  }
  function failWith(element: HTMLMediaElement, code: number) {
    Object.defineProperty(element, "error", {
      value: { code },
      configurable: true,
    });
    fireEvent.error(element);
  }
  const cannotPlay = /cannot play this file|não consegue reproduzir/i;
  const MEDIA_ERR_NETWORK = 2;
  const MEDIA_ERR_DECODE = 3;
  const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

  test("a renewed link equal to the dead one still reloads the player, and a second failure says it cannot play", async () => {
    const { api, dialog } = await openFile(
      [attachment("30", "demo.mp4", "video/mp4", "video")],
      {
        "GET /api/v1/attachments/:id/preview": () => ({
          url: "https://bucket.example/attachments/v?X-Amz-Signature=same",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      },
    );
    const first = await videoOf(dialog);
    failWith(first, MEDIA_ERR_NETWORK);
    // NOTE: same URL, so only a new element (or an explicit load) makes the browser try again.
    const second = await videoOf(dialog, first);
    expect(
      api.calls.filter((c) => c.path === "/api/v1/attachments/30/preview")
        .length,
    ).toBe(2);
    failWith(second, MEDIA_ERR_SRC_NOT_SUPPORTED);
    expect(await within(dialog).findByText(cannotPlay)).toBeInTheDocument();
  });

  test("metadata that loads does not reset the retry: a file that fails again after it says it cannot play, and a decode error says so at once", async () => {
    let n = 0;
    const { api, dialog } = await openFile(
      [
        attachment("31", "quebrado.mp4", "video/mp4", "video"),
        attachment("32", "corrompido.mp4", "video/mp4", "video"),
      ],
      {
        "GET /api/v1/attachments/:id/preview": () => {
          n += 1;
          return {
            url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        },
      },
    );
    const first = await videoOf(dialog);
    failWith(first, MEDIA_ERR_SRC_NOT_SUPPORTED);
    const second = await videoOf(dialog, first);
    fireEvent.loadedMetadata(second);
    failWith(second, MEDIA_ERR_SRC_NOT_SUPPORTED);
    expect(await within(dialog).findByText(cannotPlay)).toBeInTheDocument();
    expect(
      api.calls.filter((c) => c.path === "/api/v1/attachments/31/preview")
        .length,
    ).toBe(2);
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    const corrupt = await videoOf(dialog);
    fireEvent.loadedMetadata(corrupt);
    failWith(corrupt, MEDIA_ERR_DECODE);
    expect(await within(dialog).findByText(cannotPlay)).toBeInTheDocument();
    expect(
      api.calls.filter((c) => c.path === "/api/v1/attachments/32/preview")
        .length,
    ).toBe(1);
  });

  test("playback that actually ran resets the retry: a link that dies later is renewed again", async () => {
    let n = 0;
    const { api, dialog } = await openFile(
      [attachment("33", "longo.mp4", "video/mp4", "video")],
      {
        "GET /api/v1/attachments/:id/preview": () => {
          n += 1;
          return {
            url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        },
      },
    );
    const first = await videoOf(dialog);
    failWith(first, MEDIA_ERR_NETWORK);
    const second = await videoOf(dialog, first);
    fireEvent.playing(second);
    failWith(second, MEDIA_ERR_NETWORK);
    await videoOf(dialog, second);
    expect(within(dialog).queryByText(cannotPlay)).toBeNull();
    expect(
      api.calls.filter((c) => c.path === "/api/v1/attachments/33/preview")
        .length,
    ).toBe(3);
  });

  test("a renewal the server refuses for now (503) is retryable from the viewer, never 'cannot play'", async () => {
    let n = 0;
    const { dialog } = await openFile(
      [attachment("34", "demo.mp4", "video/mp4", "video")],
      {
        "GET /api/v1/attachments/:id/preview": () => {
          n += 1;
          if (n === 2) return reply(503, { error: "Service unavailable" });
          return {
            url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        },
      },
    );
    const first = await videoOf(dialog);
    failWith(first, MEDIA_ERR_NETWORK);
    const retry = await within(dialog).findByRole("button", {
      name: /Retry|Tentar novamente/,
    });
    expect(within(dialog).queryByText(cannotPlay)).toBeNull();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(dialog.querySelector("video")?.getAttribute("src")).toContain(
        "X-Amz-Signature=3",
      ),
    );
    expect(within(dialog).queryByText(cannotPlay)).toBeNull();
  });

  // NOTE: Codex r3 on #299.
  test("line endings are normalized where the text arrives: CR-only markdown counts its breaks against the budget, and CR-only text and CSV split into lines and rows", async () => {
    const { dialog } = await openFile(
      [
        attachment("40", "cr.md", "text/markdown", "markdown"),
        attachment("41", "cr.txt", "text/plain", "text"),
        attachment("42", "cr.csv", "text/csv", "csv"),
      ],
      {
        "GET /api/v1/attachments/:id/text": (call) =>
          call.path.endsWith("/40/text")
            ? textReply("a\r\r".repeat(12_000))
            : call.path.endsWith("/41/text")
              ? textReply("um\rdois\r\ntrês\r")
              : textReply("a,b\r1,2\r3,4\r"),
      },
    );
    const source = await stage(dialog, "text");
    expect(dialog.querySelectorAll("p, li").length).toBeLessThan(5);
    expect(
      within(dialog).getByText(
        /too large to format|grande demais para formatar/i,
      ),
    ).toBeInTheDocument();
    expect(source.querySelectorAll("[data-line]").length).toBeLessThanOrEqual(
      BUDGET,
    );
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    await waitFor(() =>
      expect(
        dialog.querySelector('[data-preview="text"]')?.textContent,
      ).toContain("dois"),
    );
    const lines = [...(dialog.querySelectorAll("[data-line]") ?? [])].map(
      (line) => line.lastElementChild?.textContent,
    );
    expect(lines).toEqual(["um", "dois", "três"]);
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    const table = await stage(dialog, "csv");
    expect(table.querySelectorAll("tbody tr").length).toBe(2);
  }, 30_000);

  test("a renewed link keeps the player's mute, volume and speed, not only its position", async () => {
    let n = 0;
    const { dialog } = await openFile(
      [attachment("43", "aula.mp4", "video/mp4", "video")],
      {
        "GET /api/v1/attachments/:id/preview": () => {
          n += 1;
          return {
            url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        },
      },
    );
    const first = await videoOf(dialog);
    first.muted = true;
    first.volume = 0.3;
    first.playbackRate = 1.5;
    failWith(first, MEDIA_ERR_NETWORK);
    const second = await videoOf(dialog, first);
    fireEvent.loadedMetadata(second);
    expect(second.muted).toBe(true);
    expect(second.volume).toBe(0.3);
    expect(second.playbackRate).toBe(1.5);
  });

  test("a text request nobody answered says to check the connection, and a 429 raises the app's rate-limit notice", async () => {
    const limited: string[] = [];
    const onLimited = () => limited.push("429");
    window.addEventListener("api:rate-limited", onLimited);
    try {
      let n = 0;
      const { dialog } = await openFile(
        [attachment("44", "notas.txt", "text/plain", "text")],
        {
          "GET /api/v1/attachments/:id/text": () => {
            n += 1;
            if (n === 1) throw new TypeError("Failed to fetch");
            return reply(429, { error: "Too many requests" });
          },
        },
      );
      expect(
        await within(dialog).findByText(
          /Check your connection|Confira sua conexão/i,
        ),
      ).toBeInTheDocument();
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Retry|Tentar de novo/ }),
      );
      await waitFor(() => expect(limited).toEqual(["429"]));
    } finally {
      window.removeEventListener("api:rate-limited", onLimited);
    }
  });

  // NOTE: Codex r4 on #299, its two repros. The state carried to a new player is read from the live
  // element when the new link arrives, and spent only by that link's player.
  test("Retry after a failed renewal mounts nothing until the fresh link arrives, and the new player resumes where the old one was", async () => {
    let n = 0;
    const late = deferred<{ url: string; expiresAt: string }>();
    const { dialog } = await openFile(
      [attachment("50", "aula.mp4", "video/mp4", "video")],
      {
        "GET /api/v1/attachments/:id/preview": () => {
          n += 1;
          if (n === 2) return reply(503, { error: "Service unavailable" });
          if (n === 3) return late.promise;
          return {
            url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          };
        },
      },
    );
    const first = await videoOf(dialog);
    first.currentTime = 42;
    first.muted = true;
    first.playbackRate = 1.5;
    failWith(first, MEDIA_ERR_NETWORK);
    fireEvent.click(
      await within(dialog).findByRole("button", {
        name: /Retry|Tentar de novo/,
      }),
    );
    // NOTE: the old, dead URL must not be mounted again while the fresh one is on its way; if a player
    // is there, its metadata loads first, as in the repro.
    const temporary = dialog.querySelector("video");
    if (temporary) fireEvent.loadedMetadata(temporary);
    expect(temporary).toBeNull();
    late.resolve({
      url: "https://bucket.example/attachments/v?X-Amz-Signature=late",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const renewed = await waitFor(() => {
      const found = dialog.querySelector("video");
      if (!found?.getAttribute("src")?.includes("late")) {
        throw new Error("no renewed player yet");
      }
      return found;
    });
    fireEvent.loadedMetadata(renewed);
    expect(renewed.currentTime).toBe(42);
    expect(renewed.muted).toBe(true);
    expect(renewed.playbackRate).toBe(1.5);
  });

  test("what the person does while a paused player's link is being renewed survives the swap: playing from 20 s stays playing from 20 s", async () => {
    let n = 0;
    const late = deferred<{ url: string; expiresAt: string }>();
    const played: number[] = [];
    const realPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      played.push(this.currentTime);
      return Promise.resolve();
    };
    try {
      const { dialog } = await openFile(
        [attachment("51", "aula.mp4", "video/mp4", "video")],
        {
          "GET /api/v1/attachments/:id/preview": () => {
            n += 1;
            if (n === 2) return late.promise;
            return {
              // NOTE: expiring now, so the paused player renews at once (after the 1 s floor).
              url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
              expiresAt: new Date(Date.now() + 10_500).toISOString(),
            };
          },
        },
      );
      const first = await videoOf(dialog);
      first.currentTime = 10;
      await waitFor(() => expect(n).toBe(2), { timeout: 3000 });
      // NOTE: the renewal is pending; the person seeks to 20 s and presses play.
      first.currentTime = 20;
      Object.defineProperty(first, "paused", {
        value: false,
        configurable: true,
      });
      late.resolve({
        url: "https://bucket.example/attachments/v?X-Amz-Signature=late",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      const renewed = await videoOf(dialog, first);
      fireEvent.loadedMetadata(renewed);
      expect(renewed.currentTime).toBe(20);
      expect(played).toEqual([20]);
    } finally {
      HTMLMediaElement.prototype.play = realPlay;
    }
  });

  // NOTE: mutation round on c3af5dd7.
  test("a proactive renewal that fails, then Retry, still brings the paused player back at its place and settings", async () => {
    let n = 0;
    const { dialog } = await openFile(
      [attachment("52", "aula.mp4", "video/mp4", "video")],
      {
        "GET /api/v1/attachments/:id/preview": () => {
          n += 1;
          if (n === 2) return reply(503, { error: "Service unavailable" });
          return {
            url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
            expiresAt:
              n === 1
                ? new Date(Date.now() + 10_500).toISOString()
                : "2099-01-01T00:00:00.000Z",
          };
        },
      },
    );
    const first = await videoOf(dialog);
    first.currentTime = 10;
    first.muted = true;
    const retry = await within(dialog).findByRole(
      "button",
      { name: /Retry|Tentar de novo/ },
      { timeout: 3000 },
    );
    fireEvent.click(retry);
    const renewed = await videoOf(dialog, first);
    fireEvent.loadedMetadata(renewed);
    expect(renewed.currentTime).toBe(10);
    expect(renewed.muted).toBe(true);
  });

  test("the old player's own metadata, while its link is renewed, restores and plays nothing; the new player restores once", async () => {
    let n = 0;
    const late = deferred<{ url: string; expiresAt: string }>();
    const played: number[] = [];
    const realPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      played.push(this.currentTime);
      return Promise.resolve();
    };
    try {
      const { dialog } = await openFile(
        [attachment("53", "aula.mp4", "video/mp4", "video")],
        {
          "GET /api/v1/attachments/:id/preview": () => {
            n += 1;
            if (n === 2) return late.promise;
            return {
              url: `https://bucket.example/attachments/v?X-Amz-Signature=${n}`,
              expiresAt: "2099-01-01T00:00:00.000Z",
            };
          },
        },
      );
      const first = await videoOf(dialog);
      first.currentTime = 42;
      Object.defineProperty(first, "paused", {
        value: false,
        configurable: true,
      });
      failWith(first, MEDIA_ERR_NETWORK);
      await waitFor(() => expect(n).toBe(2));
      fireEvent.loadedMetadata(first);
      expect(played).toEqual([]);
      late.resolve({
        url: "https://bucket.example/attachments/v?X-Amz-Signature=late",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      const renewed = await videoOf(dialog, first);
      fireEvent.loadedMetadata(renewed);
      expect(renewed.currentTime).toBe(42);
      expect(played).toEqual([42]);
      // NOTE: spent: the same player loading its metadata again does not jump back.
      renewed.currentTime = 50;
      fireEvent.loadedMetadata(renewed);
      expect(renewed.currentTime).toBe(50);
      expect(played).toEqual([42]);
    } finally {
      HTMLMediaElement.prototype.play = realPlay;
    }
  });

  // NOTE: Codex r5 on #299, its repro: GFM pads every row to the header's width, so 1,200 bytes draw
  // 40,200 cells. The budget counts what MarkdownView would render, not the marks in the source.
  test("a markdown table padded past the budget (200 columns by 200 one-cell rows) is shown as its source", async () => {
    const body = `${"|a".repeat(200)}|\n${"|-".repeat(200)}|\n${"|x\n".repeat(200)}`;
    expect(body.length).toBeLessThan(2000);
    const { dialog } = await openFile(
      [attachment("54", "tabela.md", "text/markdown", "markdown")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    await stage(dialog, "text");
    expect(dialog.querySelectorAll("td, th").length).toBe(0);
    expect(
      within(dialog).getByText(
        /too large to format|grande demais para formatar/i,
      ),
    ).toBeInTheDocument();
  }, 30_000);

  test("a markdown table that fits is rendered as a table", async () => {
    const body = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 |\n";
    const { dialog } = await openFile(
      [attachment("55", "pequena.md", "text/markdown", "markdown")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "markdown");
    // NOTE: the short row is padded too: 2 + 2 + 2 cells.
    expect(view.querySelectorAll("td, th").length).toBe(6);
  });

  // NOTE: Codex r6 on #299: the budget check parses, so it never runs in the render that puts the text
  // on screen; the stage shows loading until it answers.
  test("a markdown's budget check runs after the text arrives, not in that render: loading first, then the markdown", async () => {
    const { requestIdleCallback, cancelIdleCallback } = window;
    // NOTE: the idle moment is held here, since a timer can fire before the assertion on a loaded machine.
    const idle = new Map<number, IdleRequestCallback>();
    let handles = 0;
    window.requestIdleCallback = (run) => {
      handles += 1;
      idle.set(handles, run);
      return handles;
    };
    window.cancelIdleCallback = (handle) => void idle.delete(handle);
    try {
      const late = deferred<Response>();
      const { dialog } = await openFile(
        [attachment("56", "notas.md", "text/markdown", "markdown")],
        { "GET /api/v1/attachments/:id/text": () => late.promise },
      );
      expect(idle.size).toBe(0);
      late.resolve(textReply("# Título\n\nTexto.\n"));
      await waitFor(() => expect(idle.size).toBe(1));
      expect(dialog.querySelector("[data-preview]")).toBeNull();
      expect(within(dialog).getByRole("status")).toBeInTheDocument();
      act(() => {
        for (const run of idle.values())
          run({ didTimeout: false, timeRemaining: () => 50 });
      });
      const view = await stage(dialog, "markdown");
      expect(
        within(view).getByRole("heading", { name: "Título" }),
      ).toBeInTheDocument();
    } finally {
      cleanup();
      window.requestIdleCallback = requestIdleCallback;
      window.cancelIdleCallback = cancelIdleCallback;
    }
  });

  test("SVG and HTML still never reach the text route nor the preview route", async () => {
    const { api, dialog } = await openFile(
      [
        attachment("14", "logo.svg", "image/svg+xml", null),
        attachment("15", "pagina.html", "text/html", null),
      ],
      {},
    );
    for (const _ of [1, 2]) {
      await within(dialog).findByRole("region", {
        name: /no preview|não tem pré-visualização/i,
      });
      fireEvent.keyDown(dialog, { key: "ArrowRight" });
    }
    expect(api.calls.some((c) => /\/(text|preview)$/.test(c.path))).toBe(false);
    expect(
      dialog.querySelector("[data-preview], audio, video, iframe, img"),
    ).toBeNull();
  });

  // NOTE: Codex r1 on #299. One budget of 10,000 rendered items for every preview: a small file can
  // describe a huge page (a header of 10,000 commas, a JSON of many small arrays, a list of 1-character
  // items), and none of them may mount more than that before the reader can do anything.
  const BUDGET = 10_000;

  test("a CSV whose header has thousands of columns draws a bounded number of cells and says what it left out", async () => {
    const body = `${",".repeat(3000)}\n${"x\n".repeat(30)}`;
    const { dialog } = await openFile(
      [attachment("20", "largo.csv", "text/csv", "csv")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "csv");
    expect(view.querySelectorAll("th, td").length).toBeLessThanOrEqual(BUDGET);
    expect(within(dialog).getByText(/3[.,]?001/)).toBeInTheDocument();
    // NOTE: big fixtures by design; a loaded machine renders them slowly.
  }, 30_000);

  test("a table wide and long at once draws only the rows the budget holds at its width, and says how many there are", async () => {
    const header = Array.from({ length: 50 }, (_, i) => `c${i}`).join(",");
    const row = Array.from({ length: 50 }, () => "1").join(",");
    const body = `${header}\n${`${row}\n`.repeat(400)}`;
    const { dialog } = await openFile(
      [attachment("27", "grade.csv", "text/csv", "csv")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "csv");
    expect(view.querySelectorAll("th, td").length).toBeLessThanOrEqual(BUDGET);
    const rows = view.querySelectorAll("tbody tr").length;
    expect(rows).toBe(Math.floor(BUDGET / 50) - 1);
    expect(
      within(dialog).getByText(new RegExp(`${rows}.*400`)),
    ).toBeInTheDocument();
    // NOTE: big fixtures by design; a loaded machine renders them slowly.
  }, 30_000);

  test("a JSON of many arrays opens with a bounded number of nodes, folding what does not fit, and says so", async () => {
    const body = JSON.stringify(
      Array.from({ length: 30 }, () => Array.from({ length: 500 }, () => 0)),
    );
    const { dialog } = await openFile(
      [attachment("21", "matriz.json", "application/json", "json")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "json");
    // NOTE: every drawn value is one 0.
    const zeros = view.textContent?.match(/\b0\b/g)?.length ?? 0;
    expect(zeros).toBeGreaterThan(0);
    expect(zeros).toBeLessThanOrEqual(BUDGET);
    expect(
      view.querySelectorAll('button[aria-expanded="false"]').length,
    ).toBeGreaterThan(0);
    expect(within(dialog).getByText(/folded|recolhid/i)).toBeInTheDocument();
    // NOTE: big fixtures by design; a loaded machine renders them slowly.
  }, 30_000);

  test("a markdown with more items than the budget is shown as its source, numbered and capped, with a note", async () => {
    const body = "- a\n".repeat(12_000);
    const { dialog } = await openFile(
      [attachment("22", "lista.md", "text/markdown", "markdown")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "text");
    expect(dialog.querySelectorAll("li").length).toBe(0);
    // NOTE: no Rendered to switch to: it would draw what the budget refused.
    expect(
      within(dialog).queryByRole("radio", { name: /Rendered|Formatado/ }),
    ).toBeNull();
    expect(view.querySelectorAll("[data-line]").length).toBeLessThanOrEqual(
      BUDGET,
    );
    expect(
      within(dialog).getByText(
        /too large to format|grande demais para formatar/i,
      ),
    ).toBeInTheDocument();
    // NOTE: big fixtures by design; a loaded machine renders them slowly.
  }, 30_000);

  test("a text of a million one-character lines draws at most the budget, and says how many there are", async () => {
    const body = "a\n".repeat(20_000);
    const { dialog } = await openFile(
      [attachment("23", "linhas.txt", "text/plain", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "text");
    expect(view.querySelectorAll("[data-line]").length).toBeLessThanOrEqual(
      BUDGET,
    );
    expect(within(dialog).getByText(/20[.,]?000/)).toBeInTheDocument();
    // NOTE: big fixtures by design; a loaded machine renders them slowly.
  }, 30_000);

  test("the arrows stay with a focused Rendered/Source radio or the video; on anything else they move to the next file (Codex r1 on #299)", async () => {
    const { dialog } = await openFile(
      [
        attachment("24", "LEIA.md", "text/markdown", "markdown"),
        attachment("25", "demo.mp4", "video/mp4", "video"),
        attachment("26", "fim.txt", "text/plain", "text"),
      ],
      {
        "GET /api/v1/attachments/:id/text": () => textReply("# Título\n"),
        "GET /api/v1/attachments/:id/preview": () => ({
          url: "https://bucket.example/attachments/v?X-Amz-Signature=1",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      },
    );
    await stage(dialog, "markdown");
    const rendered = within(dialog).getByRole("radio", {
      name: /Rendered|Formatado/,
    });
    rendered.focus();
    fireEvent.keyDown(rendered, { key: "ArrowRight" });
    expect(within(dialog).getByText("1 / 3")).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(within(dialog).getByText("2 / 3")).toBeInTheDocument();
    const video = await waitFor(() => {
      const found = dialog.querySelector("video");
      if (!found) throw new Error("no video yet");
      return found;
    });
    fireEvent.keyDown(video, { key: "ArrowRight" });
    expect(within(dialog).getByText("2 / 3")).toBeInTheDocument();
    fireEvent.keyDown(
      within(dialog).getByRole("button", { name: /Next|Próxima/ }),
      { key: "ArrowRight" },
    );
    expect(within(dialog).getByText("3 / 3")).toBeInTheDocument();
  });

  // NOTE: the verifier on aa9881d7 saw Escape leave the viewer open from the wrap toggle once. Escape
  // closes the viewer from every control inside it that has no popup of its own.
  const escapeCases: [
    string,
    string,
    string,
    (dialog: HTMLElement) => Promise<HTMLElement>,
  ][] = [
    [
      "the wrap toggle",
      "notas.txt",
      "text",
      async (dialog) =>
        within(dialog).getByRole("button", {
          name: /Wrap lines|Quebrar linhas/,
        }),
    ],
    [
      "the Rendered radio",
      "LEIA.md",
      "markdown",
      async (dialog) =>
        within(dialog).getByRole("radio", { name: /Rendered|Formatado/ }),
    ],
    [
      "the Source radio, chosen",
      "LEIA.md",
      "markdown",
      async (dialog) => {
        const source = within(dialog).getByRole("radio", {
          name: /Source|Código/,
        });
        fireEvent.click(source);
        return source;
      },
    ],
    [
      "the Raw radio, chosen",
      "dados.json",
      "json",
      async (dialog) => {
        const raw = within(dialog).getByRole("radio", { name: /Raw|Bruto/ });
        fireEvent.click(raw);
        return raw;
      },
    ],
    [
      "the Tree radio",
      "dados.json",
      "json",
      async (dialog) =>
        within(dialog).getByRole("radio", { name: /Tree|Árvore/ }),
    ],
    [
      "the scrollable text region",
      "notas.txt",
      "text",
      async (dialog) => stage(dialog, "text"),
    ],
    [
      "a JSON fold toggle",
      "dados.json",
      "json",
      async (dialog) =>
        within(dialog).getAllByRole("button", {
          expanded: true,
        })[0] as HTMLElement,
    ],
    [
      "the video",
      "demo.mp4",
      "video",
      async (dialog) =>
        waitFor(() => {
          const found = dialog.querySelector("video");
          if (!found) throw new Error("no video yet");
          return found;
        }),
    ],
  ];
  for (const [control, fileName, kind, find] of escapeCases) {
    test(`Escape closes the viewer from ${control}`, async () => {
      const types: Record<string, [string, string]> = {
        text: ["text/plain", "text"],
        markdown: ["text/markdown", "markdown"],
        json: ["application/json", "json"],
        video: ["video/mp4", "video"],
      };
      const [contentType, previewKind] = types[kind] as [string, string];
      const { dialog } = await openFile(
        [attachment("40", fileName, contentType, previewKind)],
        {
          "GET /api/v1/attachments/:id/text": () =>
            textReply(kind === "json" ? '{"a":{"b":1}}' : "# Título\nlinha\n"),
          "GET /api/v1/attachments/:id/preview": () => ({
            url: "https://bucket.example/attachments/v?X-Amz-Signature=1",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        },
      );
      if (kind !== "video") await stage(dialog, kind);
      const target = await find(dialog);
      target.focus();
      expect(dialog.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
  }
});

// NOTE: fazer-ai/projects#305. An attached markdown's relative image (`./logo.png`, `assets/logo.png`)
// resolves to the task's own attachment of that name, the path's last segment URL-decoded and compared
// without case; only exactly one READY match whose preview kind is a raster image becomes an image, and
// everything else stays the link it was.
describe("AttachmentViewer, a markdown's relative images (#305)", () => {
  const images = (view: HTMLElement) =>
    [...view.querySelectorAll("img")].map((img) => img.getAttribute("src"));
  const imageLinks = (view: HTMLElement) =>
    within(view).queryAllByRole("link", { name: /^(Image|Imagem): / });
  // NOTE: every image drawn as its name (a link or not): the text after the screen reader's "Image:".
  const shownImages = (view: HTMLElement) =>
    within(view)
      .queryAllByText(/^(Image|Imagem):$/)
      .map((label) =>
        label.parentElement?.textContent
          ?.replace(/^(Image|Imagem):/, "")
          .trim(),
      );

  test("a relative path resolves to the task's attachment of that name, through the content route", async () => {
    const body = [
      "![a](./logo.png)",
      "![b](../assets/LOGO.PNG)",
      "![c](img/Tela%20Inicial.png)",
      "![d](<docs/tela inicial.PNG>)",
      "![e](shot.jpg?raw=1#top)",
      "![f](capa.webp)",
    ].join("\n\n");
    const { dialog } = await openFile(
      [
        attachment("40", "LEIA.md", "text/markdown", "markdown"),
        attachment("41", "logo.png", "image/png", "image"),
        attachment("42", "Tela Inicial.png", "image/png", "image"),
        attachment("43", "shot.jpg", "image/jpeg", "image"),
        attachment("44", "capa.webp", "image/webp", "image"),
      ],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "markdown");
    expect(images(view)).toEqual([
      "/api/v1/attachments/41/content",
      "/api/v1/attachments/41/content",
      "/api/v1/attachments/42/content",
      "/api/v1/attachments/42/content",
      "/api/v1/attachments/43/content",
      "/api/v1/attachments/44/content",
    ]);
    expect(imageLinks(view)).toEqual([]);
    fireEvent.click(
      within(view).getByRole("button", { name: /^(Open|Abrir) c$/ }),
    );
    await waitFor(() =>
      expect(
        dialog.querySelector('img[src="/api/v1/attachments/42/content"]'),
      ).not.toBeNull(),
    );
    expect(within(dialog).getByText("3 / 5")).toBeInTheDocument();
  });

  test("no match, two matches or a match that is not a raster image stay an inert image; an absolute or external URL stays a link", async () => {
    const body = [
      "![none](falta.png)",
      "![two](a/dup.png)",
      "![case](b/Caso.png)",
      "![svg](icone.svg)",
      "![pdf](guia.pdf)",
      "![md](LEIA.md)",
      "![root](/logo.png)",
      "![site](https://example.com/logo.png)",
      "![proto](//example.com/logo.png)",
      "![dir](logo.png/)",
      "![bad](%E0%A4%A.png)",
      "![other](de-outra-tarefa.png)",
    ].join("\n\n");
    const { dialog } = await openFile(
      [
        attachment("40", "LEIA.md", "text/markdown", "markdown"),
        attachment("41", "logo.png", "image/png", "image"),
        attachment("45", "dup.png", "image/png", "image"),
        attachment("46", "dup.png", "image/png", "image"),
        attachment("47", "caso.png", "image/png", "image"),
        attachment("48", "CASO.png", "image/png", "image"),
        attachment("49", "icone.svg", "image/svg+xml", null),
        attachment("50", "guia.pdf", "application/pdf", "pdf"),
      ],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "markdown");
    expect(images(view)).toEqual([]);
    expect(shownImages(view)).toEqual([
      "none",
      "two",
      "case",
      "svg",
      "pdf",
      "md",
      "root",
      "site",
      "proto",
      "dir",
      "bad",
      "other",
    ]);
    expect(
      imageLinks(view).map((link) => [
        link.textContent?.replace(/^(Image|Imagem):/, "").trim(),
        link.getAttribute("href"),
      ]),
    ).toEqual([
      ["root", "/logo.png"],
      ["site", "https://example.com/logo.png"],
      ["proto", "http://example.com/logo.png"],
    ]);
  });

  test("a relative image that resolves to nothing shows the path the author wrote and points nowhere, not at an app route", async () => {
    // NOTE: where the viewer opens, over a task panel; a path resolved against it read `/t/inexistente.png`.
    happyDom().setURL("http://localhost:3000/t/1");
    const body = [
      "# Guia",
      "![](inexistente.png)",
      "![](./assets/Tela%20Inicial.png)",
      "![logo](falta.png)",
      "Depois da imagem.",
    ].join("\n\n");
    const { dialog } = await openFile(
      [
        attachment("40", "LEIA.md", "text/markdown", "markdown"),
        attachment("41", "logo.png", "image/png", "image"),
      ],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "markdown");
    expect(images(view)).toEqual([]);
    expect(shownImages(view)).toEqual([
      "inexistente.png",
      "./assets/Tela%20Inicial.png",
      "logo",
    ]);
    expect(imageLinks(view)).toEqual([]);
    expect(view.querySelector('[href*="/t/"]')).toBeNull();
    expect(view.textContent).not.toContain("/t/");
    expect(
      within(view).getByRole("heading", { name: "Guia" }),
    ).toBeInTheDocument();
    expect(within(view).getByText("Depois da imagem.")).toBeInTheDocument();
  });

  // NOTE: #328 made such an image inert, as written, instead of a link resolved against the page; it
  // still never becomes the task's file outside the viewer.
  test("a task's description or comment never resolves a relative image to the task's file, even with the task's files loaded", async () => {
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [attachment("41", "logo.png", "image/png", "image")],
      }),
    });
    restore = api.restore;
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <AttachmentViewerProvider>
              <TaskAttachments taskId="1" />
              <div data-testid="description">
                <MarkdownView markdown={"![o logo](./logo.png)"} />
              </div>
            </AttachmentViewerProvider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: /(Open|Abrir) logo\.png/ });
    const description = screen.getByTestId("description");
    expect(images(description)).toEqual([]);
    expect(description.querySelector("a")).toBeNull();
    expect(description.textContent).toContain("o logo");
  });
});

// NOTE: fazer-ai/projects#304. Code is highlighted by its extension once the lazy highlighter answers,
// over the same text: plain first, colored spans after, the text of each line unchanged.
describe("AttachmentViewer, syntax highlighting (#304)", () => {
  const highlighted = (view: HTMLElement) =>
    waitFor(() => {
      const box = view.querySelector<HTMLElement>("[data-highlight]");
      if (box?.dataset.highlight !== "done") throw new Error("not yet");
      return box;
    });

  test("a .ts is highlighted by its extension, and each line's text is the source's", async () => {
    const body = 'import { x } from "y";\n// note\nexport const answer = 42;\n';
    const { dialog } = await openFile(
      [attachment("60", "index.ts", "video/mp2t", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "text");
    await highlighted(view);
    const tones = [...view.querySelectorAll<HTMLElement>("[data-tone]")];
    const toneOf = (text: string) =>
      tones.find((span) => span.textContent === text)?.dataset.tone;
    expect(toneOf("import")).toBe("keyword");
    expect(toneOf('"y"')).toBe("string");
    expect(toneOf("// note")).toBe("comment");
    expect(toneOf("42")).toBe("number");
    expect(
      tones.find((span) => span.textContent === "42")?.className,
    ).toContain("text-warning");
    // NOTE: the number column is aria-hidden and unselectable; the code beside it is the line.
    const code = [...view.querySelectorAll("[data-line]")].map(
      (line) => line.lastElementChild?.textContent,
    );
    expect(code).toEqual([
      'import { x } from "y";',
      "// note",
      "export const answer = 42;",
    ]);
  });

  test("a .py, a .go and a .sql get their own grammars", async () => {
    for (const [id, name, body, keyword] of [
      ["61", "main.py", "def main():\n    pass\n", "def"],
      ["62", "server.go", "package main\n\nfunc main() {}\n", "func"],
      ["63", "schema.sql", "SELECT id FROM tasks;\n", "SELECT"],
    ] as const) {
      const { dialog } = await openFile(
        [attachment(id, name, "text/plain", "text")],
        { "GET /api/v1/attachments/:id/text": () => textReply(body) },
      );
      const view = await stage(dialog, "text");
      await highlighted(view);
      const span = [...view.querySelectorAll<HTMLElement>("[data-tone]")].find(
        (s) => s.textContent === keyword,
      );
      expect(span?.dataset.tone).toBe("keyword");
      cleanup();
      restore?.();
      restore = null;
    }
  });

  test("a .txt and a file the set has no grammar for stay plain, with no colored span", async () => {
    for (const [id, name] of [
      ["64", "notas.txt"],
      ["65", "schema.prisma"],
    ] as const) {
      const { dialog } = await openFile(
        [attachment(id, name, "text/plain", "text")],
        {
          "GET /api/v1/attachments/:id/text": () =>
            textReply("model Task {\n  id Int @id\n}\n"),
        },
      );
      const view = await stage(dialog, "text");
      expect(
        view.querySelector<HTMLElement>("[data-highlight]")?.dataset.highlight,
      ).toBe("plain");
      expect(view.querySelector("[data-tone]")).toBeNull();
      cleanup();
      restore?.();
      restore = null;
    }
  });

  test("markup in a code file is text inside the spans, never an element", async () => {
    const body =
      'const html = "<img src=x onerror=alert(1)><script>window.__x = 1</script>";\n';
    const { dialog } = await openFile(
      [attachment("66", "evil.js", "text/javascript", "text")],
      { "GET /api/v1/attachments/:id/text": () => textReply(body) },
    );
    const view = await stage(dialog, "text");
    await highlighted(view);
    expect(view.querySelector("img, script")).toBeNull();
    expect(view.textContent).toContain(
      "<img src=x onerror=alert(1)><script>window.__x = 1</script>",
    );
  });

  test("a code file past the size bound is shown plain with a note, and one with a minified line too", async () => {
    for (const [id, body] of [
      // NOTE: under the render budget's lines and the line bound, so the bound that stops it is the
      // length: 80 lines of 1,681 characters, past 128 Ki in all. Few lines, so the stage draws fast.
      ["67", `${"const answer = 1234; ".repeat(80)}\n`.repeat(80)],
      ["68", `var a=${"1+".repeat(1500)}1;\n`],
    ] as const) {
      const { dialog } = await openFile(
        [attachment(id, "big.js", "text/javascript", "text")],
        { "GET /api/v1/attachments/:id/text": () => textReply(body) },
      );
      const view = await stage(dialog, "text");
      expect(
        view.querySelector<HTMLElement>("[data-highlight]")?.dataset.highlight,
      ).toBe("tooLarge");
      expect(view.querySelector("[data-tone]")).toBeNull();
      expect(
        within(dialog).getByText(
          /too large to highlight|grande demais para destacar/i,
        ),
      ).toBeInTheDocument();
      cleanup();
      restore?.();
      restore = null;
    }
  });

  test("Wrap lines still wraps a highlighted line", async () => {
    const { dialog } = await openFile(
      [attachment("69", "index.ts", "video/mp2t", "text")],
      {
        "GET /api/v1/attachments/:id/text": () =>
          textReply(`export const x = "${"a".repeat(400)}";\n`),
      },
    );
    const view = await stage(dialog, "text");
    await highlighted(view);
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Wrap lines|Quebrar linhas/ }),
    );
    const line = view.querySelector("[data-line]")?.lastElementChild;
    expect(line?.className).toContain("whitespace-pre-wrap");
    expect(line?.querySelector("[data-tone]")).not.toBeNull();
  });

  test("JSON's Raw is highlighted as JSON", async () => {
    const { dialog } = await openFile(
      [attachment("70", "dados.json", "application/json", "json")],
      { "GET /api/v1/attachments/:id/text": () => textReply('{"a": 1}\n') },
    );
    await stage(dialog, "json");
    fireEvent.click(within(dialog).getByRole("radio", { name: /Raw|Bruto/ }));
    const view = await stage(dialog, "text");
    await highlighted(view);
    const span = [...view.querySelectorAll<HTMLElement>("[data-tone]")].find(
      (s) => s.textContent === "1",
    );
    expect(span?.dataset.tone).toBe("number");
  });
});
