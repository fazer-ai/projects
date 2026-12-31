/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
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
import { useEffect, useRef } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { MarkdownView } from "@/client/components/MarkdownView";
import { Modal, useModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import { AttachmentViewerProvider } from "@/client/components/tasks/AttachmentViewer";
import { TaskAttachments } from "@/client/components/tasks/TaskAttachments";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import i18n from "@/client/lib/i18n";
import { LIVE_PACE } from "@/client/lib/livePacer";
import { installFakeApi, reply } from "../utils/fakeApi";
import { holdMidday } from "../utils/middayClock";
import { raiseWaitCeiling } from "../utils/waitCeiling";

holdMidday();

// NOTE: fazer-ai/projects#210, the task panel's attachments section: the limit said before anything
// is picked, a file over it refused on the spot (no request), the three steps of an upload with a
// file that fits, and the state of a server with no bucket.

const MB = 1_000_000;
const LIMITS = {
  configured: true,
  maxBytes: 25 * MB,
  inlineMaxBytes: 5 * MB,
  urlTtlSeconds: 300,
};

const RASTER = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function attachment(id: string, fileName: string, contentType: string) {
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
    preview: RASTER.includes(contentType),
    previewKind: RASTER.includes(contentType)
      ? "image"
      : contentType === "application/pdf"
        ? "pdf"
        : null,
    createdAt: "2026-10-08T12:00:00.000Z",
  };
}

// NOTE: the bucket's side of the upload, which goes straight to the presigned URL and not to the
// app: an XMLHttpRequest that reports progress and answers 200.
const sent: Array<{ url: string; headers: Record<string, string> }> = [];
class FakeXhr {
  status = 0;
  upload = { onprogress: null as ((e: ProgressEvent) => void) | null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private url = "";
  private headers: Record<string, string> = {};
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }
  send(body: Blob) {
    sent.push({ url: this.url, headers: this.headers });
    queueMicrotask(() => {
      this.upload.onprogress?.({
        lengthComputable: true,
        loaded: body.size / 2,
        total: body.size,
      } as ProgressEvent);
      this.status = 200;
      this.onload?.();
    });
  }
  abort() {}
}

// NOTE: a relative image URL needs a document URL to resolve against; on about:blank happy-dom
// fires `error` on every <img> of the app's content route.
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
beforeEach(() => happyDom().setURL("http://localhost:3000/"));
afterAll(() => happyDom().setURL("about:blank"));

raiseWaitCeiling();

let restore: (() => void) | null = null;
const realXhr = globalThis.XMLHttpRequest;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  globalThis.XMLHttpRequest = realXhr;
  sent.length = 0;
});

async function mount(routes: Parameters<typeof installFakeApi>[0]) {
  const api = installFakeApi(routes);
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
  return api;
}

function fileOf(name: string, size: number, type: string): File {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

describe("TaskAttachments", () => {
  test("without a bucket the section says attachments are not configured and offers nothing to pick", async () => {
    const api = await mount({
      "GET /api/v1/attachments/limits": () => ({
        ...LIMITS,
        configured: false,
      }),
    });
    expect(
      await screen.findByText(/not configured|não (estão|está) configurad/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Attach|Anexar/ }),
    ).not.toBeInTheDocument();
    expect(
      api.calls.some((c) => c.path === "/api/v1/tasks/1/attachments"),
    ).toBe(false);
  });

  // NOTE: fazer-ai/projects#1659.
  test("a task with no file is its title and its button, with nothing under them", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
    });
    const pick = await screen.findByRole("button", { name: "Attach files" });
    const section = pick.closest("section") as HTMLElement;
    await waitFor(() =>
      expect(within(section).queryByRole("status")).toBeNull(),
    );
    expect(section.querySelector("ul")).toBeNull();
    // NOTE: the limit is still said to a screen reader, and shows on the button's tooltip.
    for (const text of section.querySelectorAll("p"))
      expect(text.className).toBe("sr-only");
  });

  test("the limit is stated up front; every file opens in the app, and every row keeps its own Download", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment("7", "manual.pdf", "application/pdf"),
          attachment("8", "foto.png", "image/png"),
          attachment("9", "notas.txt", "text/plain"),
        ],
      }),
    });
    expect(await screen.findByText(/25 MB/)).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: /(Open|Abrir) manual\.pdf/ }),
    ).toBeInTheDocument();
    // NOTE: an image previews through the same app URL, never a bucket URL, inside the button that
    // opens it (whose name it is).
    const opener = screen.getByRole("button", {
      name: /(Open|Abrir) foto\.png/,
    });
    expect(
      opener.closest("li")?.querySelector("img")?.getAttribute("src"),
    ).toBe("/api/v1/attachments/8/content");
    // NOTE: a file with no preview opens too (in the viewer's no-preview panel), so no row is the
    // odd one out that cannot be clicked.
    expect(
      screen.getByRole("button", { name: /(Open|Abrir) notas\.txt/ }),
    ).toBeInTheDocument();
    const link = screen.getByRole("link", {
      name: /(Download|Baixar) notas\.txt/,
    });
    expect(link.getAttribute("href")).toBe(
      "/api/v1/attachments/9/content?download=1",
    );
  });

  test("a file without preview is a deliberate row: kind icon, extension badge, name with the extension kept apart, size, uploader, date, download and remove", async () => {
    const files = [
      [
        "1",
        "proposta-comercial-cliente-x-versao-final.pdf",
        "application/pdf",
        "pdf",
        "PDF",
      ],
      [
        "2",
        "briefing.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "document",
        "DOCX",
      ],
      [
        "3",
        "planilha.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "spreadsheet",
        "XLSX",
      ],
      ["4", "referencias.zip", "application/zip", "archive", "ZIP"],
      ["5", "audio-reuniao.mp3", "audio/mpeg", "audio", "MP3"],
      ["6", "dados-exportados.qzx", "application/octet-stream", "other", "QZX"],
      ["7", "logo-vetor.svg", "image/svg+xml", "image", "SVG"],
      ["8", "pagina.html", "text/html", "code", "HTML"],
    ] as const;
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: files.map(([id, name, type]) => attachment(id, name, type)),
      }),
    });
    const list = await screen.findByRole("list", {
      name: /Attachments|Anexos/,
    });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(files.length);
    rows.forEach((row, index) => {
      const [id, name, , kind, badge] = files[index] ?? [];
      const dot = (name ?? "").lastIndexOf(".");
      expect(row.querySelector(`[data-kind="${kind}"]`)).not.toBeNull();
      expect(within(row).getByText(badge ?? "")).toBeInTheDocument();
      // NOTE: the extension is its own element, outside the part that truncates.
      expect(
        within(row).getByText((name ?? "").slice(dot)),
      ).toBeInTheDocument();
      expect(
        within(row).getByText((name ?? "").slice(0, dot)),
      ).toBeInTheDocument();
      expect(within(row).getByText("1 KB")).toBeInTheDocument();
      expect(within(row).getByText(/Gabriel/)).toBeInTheDocument();
      expect(row.querySelector("time")?.getAttribute("datetime")).toBe(
        "2026-10-08T12:00:00.000Z",
      );
      const download = within(row).getByRole("link", {
        name: /^(Download|Baixar)/,
      });
      expect(download.getAttribute("href")).toBe(
        `/api/v1/attachments/${id}/content?download=1`,
      );
      expect(download.hasAttribute("download")).toBe(true);
      expect(
        within(row).getByRole("button", { name: /^(Remove|Remover)/ }),
      ).toBeInTheDocument();
    });
    // NOTE: every row opens the viewer; nothing renders in the list itself.
    expect(
      screen.getAllByRole("button", { name: /^(Open|Abrir)/ }),
    ).toHaveLength(files.length);
    expect(document.querySelector("iframe")).toBeNull();
  });

  test("the viewer's arrows move through every file of the task in list order, whatever its type, and stop at the ends; Escape closes", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment("1", "tela-1.png", "image/png"),
          attachment("2", "contrato.pdf", "application/pdf"),
          attachment("3", "briefing.docx", "application/octet-stream"),
          attachment("4", "anim.gif", "image/gif"),
        ],
      }),
      "GET /api/v1/attachments/:id/preview": () => ({
        url: "https://bucket.example/k?X-Amz-Signature=s",
        expiresAt: "2999-01-01T00:00:00.000Z",
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /(Open|Abrir) tela-1\.png/ }),
    );
    const dialog = await screen.findByRole("dialog");
    const download = () =>
      within(dialog)
        .getAllByRole("link", { name: /Download|Baixar/ })[0]
        ?.getAttribute("href");
    const at = (n: number) =>
      within(dialog).getByText(`${n} / 4`) && download();
    expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
      "/api/v1/attachments/1/content",
    );
    expect(at(1)).toBe("/api/v1/attachments/1/content?download=1");

    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    await waitFor(() => expect(dialog.querySelector("iframe")).not.toBeNull());
    expect(at(2)).toBe("/api/v1/attachments/2/content?download=1");

    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(
      await within(dialog).findByText(/no preview|não tem pré-visualização/i),
    ).toBeInTheDocument();
    expect(dialog.querySelector("iframe")).toBeNull();
    expect(at(3)).toBe("/api/v1/attachments/3/content?download=1");

    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    await waitFor(() =>
      expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
        "/api/v1/attachments/4/content",
      ),
    );
    // NOTE: the last file stays put on another ArrowRight.
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(at(4)).toBe("/api/v1/attachments/4/content?download=1");
    expect(
      within(dialog).getByRole("button", { name: /Next|Próxima/ }),
    ).toBeDisabled();

    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    await waitFor(() =>
      expect(at(3)).toBe("/api/v1/attachments/3/content?download=1"),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Previous|Anterior/ }),
    );
    await waitFor(() =>
      expect(at(2)).toBe("/api/v1/attachments/2/content?download=1"),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Previous|Anterior/ }),
    );
    await waitFor(() =>
      expect(at(1)).toBe("/api/v1/attachments/1/content?download=1"),
    );
    expect(
      within(dialog).getByRole("button", { name: /Previous|Anterior/ }),
    ).toBeDisabled();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("a file without preview opens the viewer's no-preview panel: big kind icon, name and extension, badge, size, uploader card, date and a prominent Download", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment(
            "5",
            "briefing-do-cliente.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          ),
        ],
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: /(Open|Abrir) briefing-do-cliente\.docx/,
      }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "briefing-do-cliente.docx",
    });
    const panel = await within(dialog).findByRole("region", {
      name: /no preview|não tem pré-visualização/i,
    });
    expect(panel.querySelector('[data-kind="document"]')).not.toBeNull();
    expect(within(panel).getByText("briefing-do-cliente")).toBeInTheDocument();
    expect(within(panel).getByText(".docx")).toBeInTheDocument();
    expect(within(panel).getByText("DOCX")).toBeInTheDocument();
    expect(within(panel).getByText("1 KB")).toBeInTheDocument();
    expect(
      within(panel).getByRole("button", {
        name: /Gabriel: (open card|abrir cartão)/i,
      }),
    ).toBeInTheDocument();
    expect(panel.querySelector("time")?.getAttribute("datetime")).toBe(
      "2026-10-08T12:00:00.000Z",
    );
    const download = within(panel).getByRole("link", {
      name: /Download|Baixar/,
    });
    expect(download.getAttribute("href")).toBe(
      "/api/v1/attachments/5/content?download=1",
    );
    expect(download.getAttribute("download")).toBe("briefing-do-cliente.docx");
    expect(dialog.querySelector("img, iframe, object, embed")).toBeNull();
  });

  test("SVG and HTML open the no-preview panel and are never rendered nor sent to the preview route", async () => {
    const api = await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment("7", "logo.svg", "image/svg+xml"),
          attachment("8", "pagina.html", "text/html"),
        ],
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /(Open|Abrir) logo\.svg/ }),
    );
    const dialog = await screen.findByRole("dialog");
    for (const n of [1, 2]) {
      expect(
        await within(dialog).findByRole("region", {
          name: /no preview|não tem pré-visualização/i,
        }),
      ).toBeInTheDocument();
      expect(dialog.querySelector("img, iframe, object, embed")).toBeNull();
      expect(within(dialog).getByText(`${n} / 2`)).toBeInTheDocument();
      fireEvent.keyDown(dialog, { key: "ArrowRight" });
    }
    expect(api.calls.some((c) => c.path.endsWith("/preview"))).toBe(false);
  });

  test("a file chip in a description opens the viewer on a plain click, keeps its real link for a modified or middle click, and stays a link for a file the task does not list", async () => {
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment("1", "tela.png", "image/png"),
          attachment("2", "planilha.xlsx", "application/octet-stream"),
        ],
      }),
    });
    restore = api.restore;
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <AttachmentViewerProvider>
              <MarkdownView
                markdown={
                  "[planilha.xlsx](/api/v1/attachments/2/content) e [antigo.zip](/api/v1/attachments/99/content)"
                }
              />
              <TaskAttachments taskId="1" />
            </AttachmentViewerProvider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: /(Open|Abrir) tela\.png/ });
    const chip = screen.getByRole("link", { name: "planilha.xlsx" });
    expect(chip.getAttribute("href")).toBe("/api/v1/attachments/2/content");
    const press = (target: Element, init: MouseEventInit) => {
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ...init,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    // NOTE: Cmd, Ctrl, Shift, Alt and the middle button are the browser's (a new tab, a download).
    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
    ]) {
      expect(press(chip, init)).toBe(false);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    // NOTE: a chip for a file this task does not list (removed, or of another task) has nothing the
    // viewer could show, so it stays the link it was.
    expect(press(screen.getByRole("link", { name: "antigo.zip" }), {})).toBe(
      false,
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    expect(press(chip, {})).toBe(true);
    const dialog = await screen.findByRole("dialog", { name: "planilha.xlsx" });
    expect(within(dialog).getByText("2 / 2")).toBeInTheDocument();
    expect(
      within(dialog).getByRole("region", {
        name: /no preview|não tem pré-visualização/i,
      }),
    ).toBeInTheDocument();
  });

  test("an image clicked in the description opens among the task's files, at its own place", async () => {
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment("1", "tela-1.png", "image/png"),
          attachment("2", "tela-2.png", "image/png"),
        ],
      }),
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <AttachmentViewerProvider>
            <MarkdownView markdown="![tela-2.png](/api/v1/attachments/2/content)" />
            <TaskAttachments taskId="1" />
          </AttachmentViewerProvider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    await screen.findByRole("button", { name: /(Open|Abrir) tela-1\.png/ });
    const inline = screen
      .getAllByRole("button", { name: /(Open|Abrir) tela-2\.png/ })
      .find((button) => button.closest("li") === null);
    if (!inline) throw new Error("no inline image");
    fireEvent.click(inline);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
      "/api/v1/attachments/2/content",
    );
    expect(within(dialog).getByText("2 / 2")).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    await waitFor(() =>
      expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
        "/api/v1/attachments/1/content",
      ),
    );
  });

  // NOTE: fazer-ai/projects#1380. The gestures and the limits are in ImageStage.test.tsx.
  test("an image in the viewer zooms by button and key, and the next file opens fitted, with the focus still on the button", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment("1", "tela-1.png", "image/png"),
          attachment("2", "tela-2.png", "image/png"),
        ],
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /(Open|Abrir) tela-1\.png/ }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.load(within(dialog).getByRole("img"));
    // NOTE: not on the first control, a zoom button, whose tooltip would open by itself.
    expect(
      within(dialog).getByRole("button", { name: /Close|Fechar/ }),
    ).toHaveFocus();
    const zoomIn = within(dialog).getByRole("button", {
      name: /Zoom in|Ampliar/,
    });
    zoomIn.focus();
    fireEvent.click(zoomIn);
    fireEvent.keyDown(dialog, { key: "+" });
    expect(within(dialog).getByRole("img").style.transform).toEndWith(
      "scale(2.25)",
    );

    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    const next = within(dialog).getByRole("img");
    expect(next).toHaveAttribute("src", "/api/v1/attachments/2/content");
    fireEvent.load(next);
    expect(next.style.transform).toBe("");
    expect(zoomIn).toBeInTheDocument();
    expect(zoomIn).toHaveFocus();
  });

  test("a PDF opens in the viewer framed from the link the preview route gives, on the bucket's origin, never the app's URL", async () => {
    const api = await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [attachment("7", "contrato.pdf", "application/pdf")],
      }),
      "GET /api/v1/attachments/:id/preview": () => ({
        url: "https://bucket.example/attachments/k?X-Amz-Signature=s",
        expiresAt: "2026-10-08T12:05:00.000Z",
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /(Open|Abrir) contrato\.pdf/ }),
    );
    const dialog = await screen.findByRole("dialog");
    const frame = await waitFor(() => {
      const found = dialog.querySelector("iframe");
      if (!found) throw new Error("no frame yet");
      return found;
    });
    expect(frame.getAttribute("src")).toBe(
      "https://bucket.example/attachments/k?X-Amz-Signature=s",
    );
    expect(frame.getAttribute("title")).toBe("contrato.pdf");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(
      api.calls.some((c) => c.path === "/api/v1/attachments/7/preview"),
    ).toBe(true);
    expect(
      within(dialog)
        .getByRole("link", { name: /Download|Baixar/ })
        .getAttribute("href"),
    ).toBe("/api/v1/attachments/7/content?download=1");
    // NOTE: the task's only file: no arrows.
    expect(
      within(dialog).queryByRole("button", { name: /Next|Próxima/ }),
    ).toBeNull();
  });

  test("Open in a new tab gets a fresh link when the one the frame loaded has expired, in a tab opened inside the click", async () => {
    let served = 0;
    const api = await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [attachment("7", "contrato.pdf", "application/pdf")],
      }),
      "GET /api/v1/attachments/:id/preview": () => {
        served += 1;
        return served === 1
          ? {
              url: "https://bucket.example/k?X-Amz-Signature=old",
              expiresAt: "2000-01-01T00:00:00.000Z",
            }
          : {
              url: "https://bucket.example/k?X-Amz-Signature=new",
              expiresAt: "2999-01-01T00:00:00.000Z",
            };
      },
    });
    const tab = {
      opener: {} as unknown,
      location: { href: "" },
      close: () => {},
    };
    const opened: unknown[][] = [];
    const realOpen = window.open;
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return tab;
    }) as typeof window.open;
    try {
      fireEvent.click(
        await screen.findByRole("button", {
          name: /(Open|Abrir) contrato\.pdf/,
        }),
      );
      const dialog = await screen.findByRole("dialog");
      const link = await within(dialog).findByRole("link", {
        name: /new tab|outra aba/,
      });
      fireEvent.click(link);
      // NOTE: the tab is opened in the click itself (a popup blocker allows that), before any request.
      expect(opened).toHaveLength(1);
      expect(tab.opener).toBeNull();
      await waitFor(() =>
        expect(tab.location.href).toBe(
          "https://bucket.example/k?X-Amz-Signature=new",
        ),
      );
      expect(
        api.calls.filter((c) => c.path === "/api/v1/attachments/7/preview"),
      ).toHaveLength(2);
      // NOTE: the frame keeps what it loaded; only the tab needed a live link.
      expect(dialog.querySelector("iframe")?.getAttribute("src")).toBe(
        "https://bucket.example/k?X-Amz-Signature=old",
      );
    } finally {
      window.open = realOpen;
    }
  });

  test("Open in a new tab with a live link is a plain link, opened by the browser", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [attachment("7", "contrato.pdf", "application/pdf")],
      }),
      "GET /api/v1/attachments/:id/preview": () => ({
        url: "https://bucket.example/k?X-Amz-Signature=live",
        expiresAt: "2999-01-01T00:00:00.000Z",
      }),
    });
    const opened: unknown[] = [];
    const realOpen = window.open;
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return null;
    }) as typeof window.open;
    try {
      fireEvent.click(
        await screen.findByRole("button", {
          name: /(Open|Abrir) contrato\.pdf/,
        }),
      );
      const dialog = await screen.findByRole("dialog");
      const link = await within(dialog).findByRole("link", {
        name: /new tab|outra aba/,
      });
      expect(link.getAttribute("href")).toBe(
        "https://bucket.example/k?X-Amz-Signature=live",
      );
      expect(link.getAttribute("rel")).toContain("noopener");
      const click = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(false);
      expect(opened).toHaveLength(0);
    } finally {
      window.open = realOpen;
    }
  });

  test("the uploader's View tasks inside the viewer asks the dirty task panel below first; Keep editing stays put with the draft (Codex r4 on #291)", async () => {
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [attachment("5", "briefing.docx", "application/octet-stream")],
      }),
      "GET /api/v1/people/:handle": () => ({
        id: "1",
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
        avatarUrl: null,
        timezone: "America/Sao_Paulo",
        owner: null,
        deactivatedAt: null,
      }),
    });
    restore = api.restore;
    let path = "";
    function Where() {
      path = useLocation().pathname;
      return null;
    }
    // NOTE: the task panel with an unsaved draft, as `<Modal routed unsavedChanges>` holds it.
    function DirtyPanel() {
      const panel = useModalController();
      const opened = useRef(false);
      useEffect(() => {
        if (opened.current) return;
        opened.current = true;
        panel.open();
      }, [panel]);
      return (
        <Modal modal={panel} title="Task" variant="side" routed unsavedChanges>
          <AttachmentViewerProvider>
            <TaskAttachments taskId="1" />
          </AttachmentViewerProvider>
        </Modal>
      );
    }
    render(
      <MemoryRouter initialEntries={["/t/1"]}>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <Where />
            <DirtyPanel />
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    const rows = await screen.findAllByRole("button", {
      name: /(Open|Abrir) briefing\.docx/,
    });
    fireEvent.click(rows[0] as HTMLElement);
    const viewer = await screen.findByRole("dialog", { name: "briefing.docx" });
    fireEvent.click(
      within(viewer).getByRole("button", {
        name: /Gabriel: (open card|abrir cartão)/i,
      }),
    );
    fireEvent.click(
      await screen.findByRole("link", { name: /View tasks|Ver tarefas/ }),
    );
    const discard = await screen.findByRole("dialog", {
      name: /Discard changes|Descartar alterações/,
    });
    expect(path).toBe("/t/1");
    fireEvent.click(
      within(discard).getByRole("button", {
        name: /Keep editing|Continuar editando/,
      }),
    );
    await act(async () => {});
    expect(path).toBe("/t/1");
    expect(screen.getByRole("dialog", { name: "briefing.docx" })).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#314. The viewer is opened by code (`useModalController().open()`), with
  // no Radix Trigger to return to, so Escape used to leave focus on <body> under the open panel.
  test("closing the viewer opened from a row inside the task panel returns focus to that row", async () => {
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [attachment("5", "briefing.docx", "application/octet-stream")],
      }),
    });
    restore = api.restore;
    function Panel() {
      const panel = useModalController();
      const opened = useRef(false);
      useEffect(() => {
        if (opened.current) return;
        opened.current = true;
        panel.open();
      }, [panel]);
      return (
        <Modal modal={panel} title="Task" variant="side">
          <AttachmentViewerProvider>
            <TaskAttachments taskId="1" />
          </AttachmentViewerProvider>
        </Modal>
      );
    }
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <Panel />
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    const row = (
      await screen.findAllByRole("button", {
        name: /(Open|Abrir) briefing\.docx/,
      })
    )[0] as HTMLElement;
    row.focus();
    fireEvent.click(row);
    const viewer = await screen.findByRole("dialog", { name: "briefing.docx" });
    fireEvent.keyDown(viewer, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "briefing.docx" }),
      ).toBeNull(),
    );
    await act(async () => new Promise((r) => setTimeout(r, 5)));
    expect(screen.getByRole("dialog", { name: "Task" })).toBeTruthy();
    expect(document.activeElement).toBe(row);
  });

  test("an uploader whose name is blank is shown by handle, never as blank text (Codex r2 on #291)", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          {
            ...attachment("2", "briefing.docx", "application/octet-stream"),
            uploadedBy: {
              id: "1",
              handle: "gabriel",
              name: "   ",
              kind: "HUMAN",
            },
          },
        ],
      }),
    });
    const list = await screen.findByRole("list", {
      name: /Attachments|Anexos/,
    });
    const card = within(list).getByRole("button", {
      name: /^@gabriel: (open card|abrir cartão)$/i,
    });
    expect(card.textContent?.trim()).toBe("@gabriel");
  });

  test("a file picked with no name has one while it uploads and when it fails (Codex r2 on #291)", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
    });
    const input = (await screen.findByTestId(
      "attachments-input",
    )) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [fileOf("  ", 30 * MB, "application/zip")] },
    });
    expect(
      await screen.findByRole("button", {
        name: /^(Dismiss|Dispensar) (Unnamed file|Arquivo sem nome)$/,
      }),
    ).toBeInTheDocument();
  });

  test("the uploader opens the person card, outside the control that opens the file, on rows with and without preview", async () => {
    await mount({
      "GET /api/v1/people/:handle": () => ({
        id: "1",
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
        avatarUrl: null,
        timezone: "America/Sao_Paulo",
        owner: null,
        deactivatedAt: null,
      }),
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [
          attachment("1", "tela.png", "image/png"),
          attachment("2", "briefing.docx", "application/octet-stream"),
        ],
      }),
    });
    const list = await screen.findByRole("list", {
      name: /Attachments|Anexos/,
    });
    const rows = within(list).getAllByRole("listitem");
    for (const row of rows) {
      const card = within(row).getByRole("button", {
        name: /Gabriel: (open card|abrir cartão)/i,
      });
      expect(card.getAttribute("data-person-card")).toBe("gabriel");
      expect(card.parentElement?.closest("button")).toBeNull();
      const opener = row.querySelector(
        "button[aria-label^='Open'], button[aria-label^='Abrir']",
      );
      if (opener) expect(opener.contains(card)).toBe(false);
    }
    // NOTE: pressing the uploader opens the card, not the viewer.
    const trigger = within(rows[0] as HTMLElement).getByRole("button", {
      name: /Gabriel: (open card|abrir cartão)/i,
    });
    fireEvent.click(trigger);
    await waitFor(() =>
      expect(trigger.getAttribute("data-state")).toBe("open"),
    );
    expect(
      screen
        .queryAllByRole("dialog")
        .some((d) =>
          d.querySelector("img[src='/api/v1/attachments/1/content']"),
        ),
    ).toBe(false);
  });

  test("a PDF the reader can no longer see says so in the viewer, with nothing framed", async () => {
    await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({
        data: [attachment("7", "contrato.pdf", "application/pdf")],
      }),
      "GET /api/v1/attachments/:id/preview": () =>
        reply(404, { error: "Attachment not found" }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /(Open|Abrir) contrato\.pdf/ }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    expect(dialog.querySelector("iframe")).toBeNull();
  });

  test("a file over the limit is refused on the spot with its own error, and nothing is sent", async () => {
    const api = await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
    });
    const input = (await screen.findByTestId(
      "attachments-input",
    )) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [fileOf("enorme.zip", 30 * MB, "application/zip")] },
    });
    expect(await screen.findByText(/enorme\.zip/)).toBeInTheDocument();
    expect(
      await screen.findByText(/over the 25 MB limit|acima do limite de 25 MB/i),
    ).toBeInTheDocument();
    expect(api.writes()).toHaveLength(0);
  });

  // NOTE: fazer-ai/projects#318: the limit, its refusal and a row's size in the reader's language,
  // and a size just under a MiB in MB, not "1024 KB".
  test("sizes follow the reader's language: the limit, its refusal, a refused file, the rows and the viewer", async () => {
    const original = i18n.language;
    await i18n.changeLanguage("pt-BR");
    try {
      await mount({
        "GET /api/v1/attachments/limits": () => ({
          ...LIMITS,
          maxBytes: 1.5 * MB,
        }),
        "GET /api/v1/tasks/:id/attachments": () => ({
          data: [
            {
              ...attachment("7", "quase.zip", "application/zip"),
              size: MB - 1,
            },
          ],
        }),
      });
      expect(await screen.findByText(/Até 1,5 MB/)).toBeInTheDocument();
      const list = await screen.findByRole("list", { name: /Anexos/ });
      const [row] = within(list).getAllByRole("listitem");
      if (!row) throw new Error("no row for quase.zip");
      expect(within(row).getByText("1,0 MB")).toBeInTheDocument();
      expect(within(row).queryByText(/1024 KB/)).toBeNull();
      fireEvent.change(screen.getByTestId("attachments-input"), {
        target: {
          files: [fileOf("enorme.zip", 2.5 * MB, "application/zip")],
        },
      });
      expect(
        await screen.findByText(/acima do limite de 1,5 MB/i),
      ).toBeInTheDocument();
      expect(screen.getByText("2,5 MB")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Abrir quase\.zip/ }));
      const dialog = await screen.findByRole("dialog", { name: "quase.zip" });
      const panel = await within(dialog).findByRole("region", {
        name: /não tem pré-visualização/i,
      });
      expect(within(panel).getByText("1,0 MB")).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage(original);
    }
  });

  test("a file that fits is declared, sent straight to the bucket with the signed headers, completed and listed", async () => {
    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    let listed: unknown[] = [];
    const api = await mount({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({ data: listed }),
      "POST /api/v1/tasks/:id/attachments": () =>
        reply(201, {
          attachment: {
            ...attachment("9", "nota.txt", "text/plain"),
            status: "PENDING",
          },
          upload: {
            method: "PUT",
            url: "https://bucket.example/attachments/k?X-Amz-Signature=s",
            headers: { "content-type": "text/plain" },
            expiresAt: "2026-10-08T12:05:00.000Z",
          },
        }),
      "POST /api/v1/attachments/:id/complete": () => {
        listed = [attachment("9", "nota.txt", "text/plain")];
        return { attachment: listed[0] };
      },
    });
    const input = (await screen.findByTestId(
      "attachments-input",
    )) as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [new File(["abc"], "nota.txt", { type: "text/plain" })],
      },
    });
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.path === "/api/v1/attachments/9/complete"),
      ).toBe(true),
    );
    const begin = api.calls.find(
      (c) => c.method === "POST" && c.path === "/api/v1/tasks/1/attachments",
    );
    expect(begin?.body).toMatchObject({
      fileName: "nota.txt",
      contentType: "text/plain",
      size: 3,
    });
    expect(
      begin?.headers["Idempotency-Key"] ?? begin?.headers["idempotency-key"],
    ).toBeTruthy();
    expect(sent).toEqual([
      {
        url: "https://bucket.example/attachments/k?X-Amz-Signature=s",
        headers: expect.objectContaining({ "content-type": "text/plain" }),
      },
    ]);
    expect(
      await screen.findByRole("link", { name: /(Download|Baixar) nota\.txt/ }),
    ).toBeInTheDocument();
  });

  test("limits that could not be read are an error with Retry, never 'not configured', and Retry loads the section", async () => {
    let answer: () => unknown = () => reply(500, { error: "boom" });
    await mount({
      "GET /api/v1/attachments/limits": () => answer(),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
    });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(
      screen.queryByText(/not configured|não (estão|está) configurad/i),
    ).not.toBeInTheDocument();
    answer = () => LIMITS;
    fireEvent.click(screen.getByRole("button", { name: /Retry|Tentar/ }));
    expect(
      await screen.findByRole("button", { name: /Attach|Anexar/ }),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#288. Each upload of a batch used to end in a reread of every view of the
  // tab (the counters, the lists, the tree): about a dozen requests a file. It rereads the task's
  // files and activity, which is all an attachment changes.
  test("a batch of uploads rereads the task's files, never every view", async () => {
    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    const listed: unknown[] = [];
    let next = 20;
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({ data: listed }),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "POST /api/v1/tasks/:id/attachments": (call) => {
        const id = String(next++);
        const name = (call.body as { fileName: string }).fileName;
        return reply(201, {
          attachment: {
            ...attachment(id, name, "text/plain"),
            status: "PENDING",
          },
          upload: {
            method: "PUT",
            url: `https://bucket.example/uploads/${id}?X-Amz-Signature=s`,
            headers: { "content-type": "text/plain" },
            expiresAt: "2026-10-08T12:05:00.000Z",
          },
        });
      },
      "POST /api/v1/attachments/:id/complete": (call) => {
        const id = call.path.split("/")[4] ?? "";
        const done = attachment(id, `nota-${id}.txt`, "text/plain");
        listed.push(done);
        return { attachment: done };
      },
    });
    restore = api.restore;
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <TasksLiveProvider enabled socket={null}>
              <AttachmentViewerProvider>
                <TaskAttachments taskId="1" />
              </AttachmentViewerProvider>
            </TasksLiveProvider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    const input = (await screen.findByTestId(
      "attachments-input",
    )) as HTMLInputElement;
    const reads = (path: string) =>
      api.calls.filter((c) => c.method === "GET" && c.path === path).length;
    await waitFor(() => expect(reads("/api/v1/views/counts")).toBe(1));
    fireEvent.change(input, {
      target: {
        files: [0, 1, 2, 3, 4].map(
          (i) => new File(["abc"], `nota-${i}.txt`, { type: "text/plain" }),
        ),
      },
    });
    await waitFor(() =>
      expect(api.calls.filter((c) => c.path.endsWith("/complete")).length).toBe(
        5,
      ),
    );
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    expect(await screen.findAllByRole("link", { name: /nota-/ })).toHaveLength(
      5,
    );
    expect(reads("/api/v1/views/counts")).toBe(1);
    expect(reads("/api/v1/tasks/1/attachments")).toBeGreaterThan(1);
  });

  // NOTE: the 429 holds every live reread until the limiter's window resets (fazer-ai/projects#288),
  // here a debounce long; the refresh that comes in it reads the limits once the hold is over.
  test("limits that could not be read are read again on a live refresh", async () => {
    let answer: () => unknown = () => reply(429, { error: "slow down" });
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => answer(),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <TasksLiveProvider
            enabled
            socket={null}
            pace={{ ...LIVE_PACE, rateLimitedMs: LIVE_DEBOUNCE_MS }}
          >
            <AttachmentViewerProvider>
              <TaskAttachments taskId="1" />
            </AttachmentViewerProvider>
          </TasksLiveProvider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    answer = () => LIMITS;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(
      await screen.findByRole("button", { name: /Attach|Anexar/ }),
    ).toBeInTheDocument();
  });
  // NOTE: fazer-ai/projects#601. Remove asks first, in the shared confirmation; the Undo toast is
  // still there after a confirmed removal.
  function removalRoutes(options: { failDelete?: boolean } = {}) {
    let listed = [attachment("9", "notas.txt", "text/plain")];
    return {
      "GET /api/v1/attachments/limits": () => LIMITS,
      "GET /api/v1/tasks/:id/attachments": () => ({ data: listed }),
      "DELETE /api/v1/attachments/:id": () => {
        if (options.failDelete) {
          return reply(422, { error: "The file is still uploading" });
        }
        listed = [];
        return { ok: true };
      },
      "POST /api/v1/attachments/:id/restore": () => {
        listed = [attachment("9", "notas.txt", "text/plain")];
        return { ok: true };
      },
    };
  }

  const removeButton = () =>
    screen.findByRole("button", { name: /^(Remove|Remover) notas\.txt/ });

  test("Remove asks first: Cancel, Escape and the X keep the file and send nothing", async () => {
    const api = await mount(removalRoutes());
    for (const dismiss of ["cancel", "escape", "close"] as const) {
      fireEvent.click(await removeButton());
      const dialog = await screen.findByRole("dialog");
      expect(
        within(dialog).getByText(/(Remove|Remover) notas\.txt\?/),
      ).toBeInTheDocument();
      expect(within(dialog).getByText(/7/)).toBeInTheDocument();
      expect(api.writes()).toHaveLength(0);
      if (dismiss === "cancel") {
        fireEvent.click(
          within(dialog).getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
        );
      } else if (dismiss === "escape") {
        fireEvent.keyDown(dialog, { key: "Escape" });
      } else {
        fireEvent.click(
          within(dialog).getByRole("button", { name: /^(Close|Fechar)$/ }),
        );
      }
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
    }
    expect(api.writes()).toHaveLength(0);
    expect(await removeButton()).toBeInTheDocument();
  });

  test("confirming removes the file and offers Undo, which brings it back", async () => {
    const api = await mount(removalRoutes());
    fireEvent.click(await removeButton());
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /^(Remove|Remover)$/ }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /^(Remove|Remover) notas\.txt/ }),
      ).not.toBeInTheDocument(),
    );
    expect(api.writes().map((call) => `${call.method} ${call.path}`)).toEqual([
      "DELETE /api/v1/attachments/9",
    ]);
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Undo|Desfazer)$/ }),
    );
    expect(await removeButton()).toBeInTheDocument();
    expect(api.writes().map((call) => call.method)).toEqual(["DELETE", "POST"]);
  });

  test("a removal that fails keeps the confirmation open, says so, and the file stays", async () => {
    await mount(removalRoutes({ failDelete: true }));
    fireEvent.click(await removeButton());
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /^(Remove|Remover)$/ }),
    );
    expect(
      (await screen.findAllByText("The file is still uploading")).length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: /^(Remove|Remover)$/,
      }),
    ).toBeEnabled();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: /^(Cancel|Cancelar)$/,
      }),
    );
    expect(await removeButton()).toBeInTheDocument();
  });
});
